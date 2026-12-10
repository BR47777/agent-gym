"""Tests for the Vision / Vision-Language engine (`agentui/vision_engine.py`).

Covers the base64 data-URL encoder, the tolerant Ultralytics detection parser,
class/confidence analytics with a 10-bin histogram, YOLO/CSV/JSON exporters and
the Nebius VLM call shape (via a fake OpenAI-style client). No network needed.
"""
import base64
import json
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import vision_engine as ve  # noqa: E402


# --------------------------------------------------------------------------- #
# Data URL + Nebius VLM call                                                   #
# --------------------------------------------------------------------------- #
def test_data_url_encodes_base64():
    url = ve.data_url(b"hello", "image/png")
    assert url.startswith("data:image/png;base64,")
    assert url.split(",", 1)[1] == base64.b64encode(b"hello").decode("ascii")


class _Msg:
    def __init__(self, content):
        self.content = content


class _Choice:
    def __init__(self, content):
        self.message = _Msg(content)


class _Resp:
    def __init__(self, content):
        self.choices = [_Choice(content)]
        self.usage = None


class _FakeChat:
    def __init__(self):
        self.calls = []
        self.completions = self

    def create(self, **kwargs):
        self.calls.append(kwargs)
        return _Resp("a person wearing a helmet")


class _FakeClient:
    def __init__(self):
        self.chat = _FakeChat()


def test_analyze_nebius_builds_image_content_part():
    client = _FakeClient()
    out = ve.analyze_nebius(client, "Qwen/Qwen2.5-VL-72B-Instruct", "data:image/jpeg;base64,AAAA")
    assert out["status"] == "ok"
    assert out["text"] == "a person wearing a helmet"
    call = client.chat.calls[0]
    parts = call["messages"][0]["content"]
    assert parts[0]["type"] == "text"
    assert parts[1]["type"] == "image_url"
    assert parts[1]["image_url"]["url"].startswith("data:image/jpeg;base64,")


# --------------------------------------------------------------------------- #
# Ultralytics parsing                                                          #
# --------------------------------------------------------------------------- #
ULTRALYTICS_PAYLOAD = {
    "images": [{
        "results": [
            {"name": "person", "confidence": 0.91,
             "box": {"x1": 10, "y1": 20, "x2": 110, "y2": 220}},
            {"class": 2, "confidence": 0.4, "x1": 5, "y1": 5, "x2": 50, "y2": 60},
            {"label": "tool", "score": 0.7, "bbox": {"left": 0, "top": 0, "right": 10, "bottom": 10}},
        ]
    }]
}


def test_extract_detections_normalizes_variants():
    dets = ve.extract_detections(ULTRALYTICS_PAYLOAD)
    assert len(dets) == 3
    assert dets[0]["name"] == "person"
    assert dets[0]["box"] == {"x1": 10.0, "y1": 20.0, "x2": 110.0, "y2": 220.0}
    # second detection: box given inline on the detection itself
    assert dets[1]["box"]["x2"] == 50.0
    # third detection: bbox key + label/score
    assert dets[2]["name"] == "tool"
    assert dets[2]["box"]["x1"] == 0.0


def test_extract_detections_empty_payload():
    assert ve.extract_detections({}) == []
    assert ve.extract_detections({"images": []}) == []


# --------------------------------------------------------------------------- #
# Analytics                                                                    #
# --------------------------------------------------------------------------- #
def test_analytics_counts_and_histogram():
    dets = ve.extract_detections(ULTRALYTICS_PAYLOAD)
    a = ve.analytics(dets, classes=["person", "tool", "helmet"])
    assert a["total"] == 3
    assert a["class_counts"]["person"] == 1
    assert a["class_counts"]["helmet"] == 0           # requested but absent
    assert a["confidence"]["max"] == 0.91
    assert sum(b["count"] for b in a["histogram"]) == 3


def test_analytics_empty():
    a = ve.analytics([], classes=["person"])
    assert a["total"] == 0
    assert a["confidence"]["mean"] is None
    assert a["class_counts"] == {"person": 0}


# --------------------------------------------------------------------------- #
# Exporters                                                                    #
# --------------------------------------------------------------------------- #
def test_export_yolo_labels_normalized():
    dets = [{"name": "person", "confidence": 0.9,
             "box": {"x1": 0, "y1": 0, "x2": 100, "y2": 200}}]
    out = ve.export_yolo_labels(dets, ["person", "tool"], (200, 400))
    fields = out.strip().split()
    assert fields[0] == "0"                       # class index of "person"
    assert fields[1] == "0.250000"                # xc = (0+100)/2 / 200
    assert fields[2] == "0.250000"                # yc = (0+200)/2 / 400
    assert fields[3] == "0.500000"                # w = 100/200
    assert fields[4] == "0.500000"                # h = 200/400


def test_export_yolo_labels_empty():
    assert ve.export_yolo_labels([], ["person"], (10, 10)) == ""


def test_detections_to_csv_has_header_and_rows():
    dets = ve.extract_detections(ULTRALYTICS_PAYLOAD)
    csv_text = ve.detections_to_csv(dets)
    lines = csv_text.strip().splitlines()
    assert lines[0] == "index,name,confidence,x1,y1,x2,y2"
    assert len(lines) == 4


def test_detections_to_json_bundles_everything():
    dets = ve.extract_detections(ULTRALYTICS_PAYLOAD)
    text = ve.detections_to_json(ULTRALYTICS_PAYLOAD, dets, ["person"])
    data = json.loads(text)
    assert data["classes"] == ["person"]
    assert len(data["detections"]) == 3
    assert data["analytics"]["total"] == 3
    assert "images" in data["raw"]
