"""PaddleOCR document-OCR engine for the Bazai Paradise Knowledge Hub.

Upgrades RAG document processing so **scanned PDFs and images** — which carry
no extractable text layer — still become searchable knowledge. Two
interchangeable backends:

* ``service`` — a self-hosted PaddleOCR / PaddleX HTTP serving endpoint
  (``POST {base}/ocr`` with ``{"file": "<base64>", "fileType": 0|1}``), reachable
  from **both** runtimes.
* ``local`` — the ``paddleocr`` Python package (``PaddleOCR`` for images,
  ``PP-StructureV3`` for PDFs); Python runtime only.

Both backends normalise to one result shape so the RAG engine stays
backend-agnostic::

    {"backend", "engine", "text", "pages", "page_texts": [...], "lines": [...]}

Text recognition is PaddleOCR's PP-OCR / PP-StructureV3 line, so the recognised
text flows into the same extract -> chunk -> embed -> retrieve path as native
PDF/DOCX text.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

# PaddleX high-stability serving exposes the OCR pipeline at POST /ocr.
DEFAULT_SERVICE_URL = "http://127.0.0.1:8080/ocr"

# Raster formats routed to OCR (PP-OCR text-line recognition).
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp", ".gif"}

# PP-OCR language short code (e.g. ch, en, japan, korean, ...). "ch" covers
# Chinese + English, PaddleOCR's default multilingual model.
DEFAULT_LANG = "ch"


class OcrError(Exception):
    """Raised when an OCR backend is unavailable or returns an unusable payload."""


# --------------------------------------------------------------------------- #
# Small helpers                                                                #
# --------------------------------------------------------------------------- #
def ext_of(filename: str) -> str:
    name = (filename or "").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    return ("." + name.rsplit(".", 1)[-1].lower()) if "." in name else ""


def file_type(filename: str) -> int:
    """PaddleX serving fileType: 0 = PDF, 1 = image."""
    return 0 if ext_of(filename) == ".pdf" else 1


def _get(obj: Any, key: str, default: Any = None) -> Any:
    """Read ``key`` from a dict or a dict-like PaddleOCR result object."""
    if obj is None:
        return default
    try:
        if key in obj:  # type: ignore[operator]
            return obj[key]
    except Exception:  # noqa: BLE001 - exotic mapping types
        pass
    getter = getattr(obj, "get", None)
    if callable(getter):
        try:
            value = getter(key, default)
            if value is not None:
                return value
        except Exception:  # noqa: BLE001
            pass
    return getattr(obj, key, default)


def _as_list(value: Any) -> List[Any]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return list(value)
    # numpy arrays expose tolist(); everything else becomes a single item.
    tolist = getattr(value, "tolist", None)
    if callable(tolist):
        try:
            out = tolist()
            return list(out) if isinstance(out, (list, tuple)) else [out]
        except Exception:  # noqa: BLE001
            pass
    return [value]


def _box_from(poly: Any) -> Optional[List[float]]:
    """Turn a 4-point polygon (or a flat [x1,y1,x2,y2] box) into an xyxy box."""
    pts = _as_list(poly)
    if not pts:
        return None
    coords: List[float] = []
    for p in pts:
        pair = _as_list(p)
        if len(pair) >= 2:
            try:
                coords.extend([float(pair[0]), float(pair[1])])
            except (TypeError, ValueError):
                return None
        else:
            try:
                coords.append(float(p))
            except (TypeError, ValueError):
                return None
    if len(coords) < 2:
        return None
    xs, ys = coords[0::2], coords[1::2]
    return [min(xs), min(ys), max(xs), max(ys)]


# --------------------------------------------------------------------------- #
# Normalisation of the PaddleOCR / PaddleX payloads                            #
# --------------------------------------------------------------------------- #
def lines_from_result(result: Any) -> List[Dict[str, Any]]:
    """Extract recognised text lines (text + score + box) from one result.

    Tolerant of the plain PP-OCR payload (``rec_texts`` / ``rec_scores`` /
    ``rec_polys``) and of the PP-StructureV3 ``parsing_res_list`` block form.
    """
    texts = _as_list(_get(result, "rec_texts"))
    scores = _as_list(_get(result, "rec_scores"))
    polys = (_as_list(_get(result, "rec_polys"))
             or _as_list(_get(result, "dt_polys"))
             or _as_list(_get(result, "rec_boxes"))
             or _as_list(_get(result, "text_boxes")))
    lines: List[Dict[str, Any]] = []
    for i, raw in enumerate(texts):
        text = str(raw).strip()
        if not text:
            continue
        try:
            score = float(scores[i]) if i < len(scores) else None
        except (TypeError, ValueError):
            score = None
        lines.append({
            "text": text,
            "score": score,
            "box": _box_from(polys[i]) if i < len(polys) else None,
        })
    return lines


def page_text(result: Any, lines: List[Dict[str, Any]]) -> str:
    """The page's plain text: recognised lines, or a Markdown / block fallback."""
    if lines:
        return "\n".join(line["text"] for line in lines)
    markdown = _get(result, "markdown")
    if isinstance(markdown, str) and markdown.strip():
        return markdown.strip()
    for block in _as_list(_get(result, "parsing_res_list")):
        content = str(_get(block, "content", "") or "").strip()
        if content:
            return content
    return ""


def normalize_payload(raw: Any, *, backend: str, engine: str) -> Dict[str, Any]:
    """Normalise a raw OCR payload (list of results, or a result dict) to one shape."""
    results = raw if isinstance(raw, list) else [raw]
    page_texts: List[str] = []
    all_lines: List[Dict[str, Any]] = []
    for res in results:
        lines = lines_from_result(res)
        text = page_text(res, lines)
        page_texts.append(text)
        all_lines.extend(lines)
    return {
        "backend": backend,
        "engine": engine,
        "text": "\n".join(t for t in page_texts if t).strip(),
        "pages": len(page_texts),
        "page_texts": page_texts,
        "lines": all_lines,
    }


# --------------------------------------------------------------------------- #
# Backend: PaddleOCR / PaddleX HTTP serving                                    #
# --------------------------------------------------------------------------- #
def ocr_service(data: bytes, filename: str, service_url: str = "",
                api_key: str = "", timeout: float = 180.0) -> Dict[str, Any]:
    """Run OCR against a PaddleX-style ``POST /ocr`` serving endpoint."""
    import base64

    import httpx

    url = (service_url or "").strip() or DEFAULT_SERVICE_URL
    payload = {"file": base64.b64encode(data).decode("ascii"),
               "fileType": file_type(filename)}
    headers = {"Content-Type": "application/json"}
    if (api_key or "").strip():
        headers["Authorization"] = f"Bearer {api_key.strip()}"

    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.post(url, json=payload, headers=headers)
        resp.raise_for_status()
        body = resp.json()
    except httpx.HTTPError as e:  # noqa: BLE001
        raise OcrError(f"OCR service unreachable at {url}: {str(e)[:200]}") from e
    except ValueError as e:
        raise OcrError(f"OCR service returned a non-JSON response: {str(e)[:200]}") from e

    error_code = body.get("errorCode")
    if error_code not in (None, 0):
        raise OcrError(f"OCR service error {error_code}: {body.get('errorMsg')}")

    result = body.get("result") or {}
    ocr_results = result.get("ocrResults") or []
    parsed = [item.get("prunedResult", item) if isinstance(item, dict) else item
              for item in ocr_results]
    if not parsed:
        parsed = [result]
    return normalize_payload(parsed, backend="service", engine="PaddleX-serving")


# --------------------------------------------------------------------------- #
# Backend: local ``paddleocr`` package (Python runtime only)                   #
# --------------------------------------------------------------------------- #
def local_available() -> bool:
    """True when the ``paddleocr`` package can be imported."""
    import importlib.util
    return importlib.util.find_spec("paddleocr") is not None


def ocr_local(data: bytes, filename: str, lang: str = "",
              structure: bool = True) -> Dict[str, Any]:
    """Run OCR with the local ``paddleocr`` package (images + PDFs)."""
    import os
    import tempfile

    try:
        from paddleocr import PaddleOCR, PPStructureV3  # noqa: F401
    except Exception as e:  # noqa: BLE001
        raise OcrError(
            "Local PaddleOCR is not installed. Install it with "
            "`pip install paddlepaddle paddleocr`, or use the OCR service backend."
        ) from e

    ext = ext_of(filename) or ".png"
    tmp = tempfile.NamedTemporaryFile(suffix=ext, delete=False)
    tmp.write(data)
    tmp.close()
    try:
        if ext == ".pdf" and structure:
            pipeline = PPStructureV3()
            raw = list(pipeline.predict(tmp.name))
            return normalize_payload(raw, backend="local", engine="PP-StructureV3")
        ocr = PaddleOCR(lang=(lang or "").strip() or DEFAULT_LANG,
                        use_doc_orientation_classify=False,
                        use_doc_unwarping=False,
                        use_textline_orientation=False)
        raw = list(ocr.predict(tmp.name))
        return normalize_payload(raw, backend="local", engine="PaddleOCR")
    except OcrError:
        raise
    except Exception as e:  # noqa: BLE001
        raise OcrError(f"Local PaddleOCR failed: {type(e).__name__}: {str(e)[:200]}") from e
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


# --------------------------------------------------------------------------- #
# Dispatch + RAG helpers                                                       #
# --------------------------------------------------------------------------- #
def run_ocr(data: bytes, filename: str, *, backend: str = "service",
            service_url: str = "", api_key: str = "", lang: str = "",
            timeout: float = 180.0) -> Dict[str, Any]:
    """Run OCR with the requested backend and return the normalised result."""
    choice = (backend or "service").strip().lower()
    if choice in ("local", "paddleocr", "python"):
        return ocr_local(data, filename, lang=lang)
    if choice in ("service", "http", "paddlex", "serving"):
        return ocr_service(data, filename, service_url=service_url,
                           api_key=api_key, timeout=timeout)
    raise OcrError(f"Unknown OCR backend: {backend!r} (use 'service' or 'local')")


def elements_from_ocr(filename: str, result: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Turn a normalised OCR result into RAG extraction elements (one per page)."""
    source = (filename or "document").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    out: List[Dict[str, Any]] = []
    for i, text in enumerate(result.get("page_texts") or []):
        if (text or "").strip():
            out.append({"source": source, "page": i + 1, "element_type": "ocr",
                        "section": None, "text": text.strip(), "sequence": None})
    if out:
        return out
    text = (result.get("text") or "").strip()
    if text:
        return [{"source": source, "page": 1, "element_type": "ocr",
                 "section": None, "text": text, "sequence": None}]
    return []


def backend_info() -> Dict[str, Any]:
    """Report which OCR backends this runtime can use."""
    return {
        "local": local_available(),
        "service": True,
        "default_service_url": DEFAULT_SERVICE_URL,
        "image_exts": sorted(IMAGE_EXTS),
    }
