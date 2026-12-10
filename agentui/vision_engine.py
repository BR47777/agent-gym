"""Vision / Vision-Language engine.

Two interchangeable backends:

* **Nebius Token Factory VLM** — OpenAI-compatible chat completions with an
  ``image_url`` content part (Qwen2-VL / Qwen2.5-VL / MiniCPM-V / Nemotron-VL …).
  Used for image understanding, captioning and open-vocabulary detection when the
  model emits boxes.
* **Ultralytics Platform VLM-2B** — ``POST https://api.ultralytics.com/v1/predict``
  with ``model=vlm-2b`` and a multipart image; returns structured detections.

Shared helpers parse detections, compute class/confidence analytics and export
YOLO labels / CSV so both backends feed the same workspace.
"""
from __future__ import annotations

import base64
import csv
import io
import json
from typing import Any

ULTRALYTICS_API_URL = "https://api.ultralytics.com/v1/predict"
ULTRALYTICS_MODEL = "vlm-2b"

# Default open-vocabulary class list (health & safety inspection set).
DEFAULT_CLASSES = [
    "person", "safety helmet", "high visibility safety vest", "safety gloves",
    "safety glasses", "face", "ear", "hand", "tool",
]

VISION_PROMPT = (
    "You are a vision-language inspector. Describe the image, then list every "
    "object you can see with its class name, a bounding box, and a confidence "
    "between 0 and 1."
)


def data_url(image_bytes: bytes, mime: str = "image/jpeg") -> str:
    """Encode image bytes as a base64 data URL for an OpenAI-style content part."""
    return f"data:{mime or 'image/jpeg'};base64,{base64.b64encode(image_bytes).decode('ascii')}"


def _dig(obj: Any, *keys: str) -> Any:
    if isinstance(obj, dict):
        for key in keys:
            if key in obj and obj[key] is not None:
                return obj[key]
        for value in obj.values():
            found = _dig(value, *keys) if isinstance(value, (dict, list)) else None
            if found is not None:
                return found
    elif isinstance(obj, list):
        for value in obj:
            found = _dig(value, *keys) if isinstance(value, (dict, list)) else None
            if found is not None:
                return found
    return None


def analyze_nebius(client, model: str, image_data_url: str,
                   prompt: str = "", max_tokens: int = 700) -> dict:
    """Ask a Nebius vision-language model about an image."""
    text = (prompt or "").strip() or VISION_PROMPT
    resp = client.chat.completions.create(
        model=model,
        messages=[{
            "role": "user",
            "content": [
                {"type": "text", "text": text},
                {"type": "image_url", "image_url": {"url": image_data_url}},
            ],
        }],
        max_tokens=max_tokens,
    )
    choice = resp.choices[0] if resp.choices else None
    content = choice.message.content if choice and choice.message else ""
    usage = getattr(resp, "usage", None)
    return {"status": "ok", "model": model, "text": content or "",
            "usage": usage.model_dump() if hasattr(usage, "model_dump") else None}


def predict_ultralytics(api_key: str, image_bytes: bytes, filename: str = "image.jpg",
                        classes: list[str] | None = None, model_id: str = ULTRALYTICS_MODEL,
                        api_url: str = ULTRALYTICS_API_URL, timeout: float = 120.0) -> dict:
    """Call the Ultralytics Platform VLM-2B detection endpoint."""
    import httpx

    key = (api_key or "").strip()
    if not key:
        raise ValueError("Ultralytics API key is required")
    data: dict[str, Any] = {"model": model_id}
    cls = classes or DEFAULT_CLASSES
    r = httpx.post(
        (api_url or ULTRALYTICS_API_URL).strip(),
        headers={"Authorization": f"Bearer {key}"},
        data=data,
        files=[("classes", (None, c)) for c in cls] + [("file", (filename, image_bytes))],
        timeout=timeout,
    )
    r.raise_for_status()
    return r.json()


def extract_detections(payload: dict) -> list[dict]:
    """Normalize an Ultralytics-style payload into a flat list of detections."""
    out: list[dict] = []
    images = payload.get("images") if isinstance(payload, dict) else None
    if not isinstance(images, list):
        images = [payload] if isinstance(payload, dict) else []
    for img in images:
        results = _dig(img, "results", "detections", "objects")
        if not isinstance(results, list):
            continue
        for i, det in enumerate(results):
            if not isinstance(det, dict):
                continue
            box = _dig(det, "box", "bbox", "bounds")
            if not isinstance(box, dict):
                box = det if isinstance(det, dict) else {}
            x1 = _num(_dig(box, "x1", "left"))
            y1 = _num(_dig(box, "y1", "top"))
            x2 = _num(_dig(box, "x2", "right"))
            y2 = _num(_dig(box, "y2", "bottom"))
            out.append({
                "index": i,
                "class_index": _dig(det, "class"),
                "name": _dig(det, "name", "label", "class_name") or "object",
                "confidence": _num(_dig(det, "confidence", "score", "conf"), 0.0),
                "box": {"x1": x1, "y1": y1, "x2": x2, "y2": y2},
            })
    return out


def _num(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def analytics(detections: list[dict], classes: list[str] | None = None) -> dict:
    """Class counts + a 10-bin confidence histogram for the detections."""
    class_counts: dict[str, int] = {}
    confidences: list[float] = []
    for det in detections:
        name = str(det.get("name") or "object")
        class_counts[name] = class_counts.get(name, 0) + 1
        confidences.append(_num(det.get("confidence"), 0.0))
    for name in (classes or []):
        class_counts.setdefault(name, 0)

    bins = [0] * 10
    for c in confidences:
        idx = min(9, max(0, int(c * 10)))
        bins[idx] += 1
    histogram = [{"bin": f"{i / 10:.1f}-{(i + 1) / 10:.1f}", "count": n}
                 for i, n in enumerate(bins)]
    return {
        "total": len(detections),
        "class_counts": dict(sorted(class_counts.items(), key=lambda kv: (-kv[1], kv[0]))),
        "confidence": {
            "min": min(confidences) if confidences else None,
            "max": max(confidences) if confidences else None,
            "mean": (sum(confidences) / len(confidences)) if confidences else None,
        },
        "histogram": histogram,
    }


def export_yolo_labels(detections: list[dict], classes: list[str],
                       image_size: tuple[int, int]) -> str:
    """Render YOLO labels: one `class xc cy w h` line per detection (normalized)."""
    width, height = (float(image_size[0]) or 1.0, float(image_size[1]) or 1.0)
    index_of = {name: i for i, name in enumerate(classes)}
    lines: list[str] = []
    for det in detections:
        name = str(det.get("name") or "object")
        cls = index_of.get(name, int(det.get("class_index") or 0))
        box = det.get("box") or {}
        x1, y1 = _num(box.get("x1")), _num(box.get("y1"))
        x2, y2 = _num(box.get("x2")), _num(box.get("y2"))
        xc = ((x1 + x2) / 2) / width
        yc = ((y1 + y2) / 2) / height
        w = abs(x2 - x1) / width
        h = abs(y2 - y1) / height
        lines.append(f"{cls} {xc:.6f} {yc:.6f} {w:.6f} {h:.6f}")
    return "\n".join(lines) + ("\n" if lines else "")


def detections_to_csv(detections: list[dict]) -> str:
    """Render detections as CSV suitable for a spreadsheet or label review."""
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["index", "name", "confidence", "x1", "y1", "x2", "y2"])
    for det in detections:
        box = det.get("box") or {}
        writer.writerow([det.get("index"), det.get("name"),
                         f"{_num(det.get('confidence')):.4f}",
                         f"{_num(box.get('x1')):.2f}", f"{_num(box.get('y1')):.2f}",
                         f"{_num(box.get('x2')):.2f}", f"{_num(box.get('y2')):.2f}"])
    return buf.getvalue()


def detections_to_json(payload: dict, detections: list[dict], classes: list[str]) -> str:
    """Bundle the raw payload + parsed detections as pretty JSON."""
    return json.dumps({"classes": classes, "detections": detections,
                       "analytics": analytics(detections, classes),
                       "raw": payload}, indent=2)
