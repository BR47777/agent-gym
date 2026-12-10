"""Tests for the PaddleOCR engine (`agentui/ocr_engine.py`).

Covers the backend-agnostic normalisation (text lines, boxes, page text), the
dispatch through `run_ocr`, the RAG integration points (`extract_file` routing
images to OCR and falling back to OCR for scanned PDFs), and `backend_info`.
The HTTP `service` backend is exercised against a stubbed `httpx.Client` so no
network or PaddleX server is required.
"""
import sys
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import ocr_engine  # noqa: E402
import rag_engine  # noqa: E402


# --------------------------------------------------------------------------- #
# Helpers + normalisation                                                      #
# --------------------------------------------------------------------------- #
def test_ext_of_handles_paths_and_queries():
    assert ocr_engine.ext_of("scan.PNG") == ".png"
    assert ocr_engine.ext_of("a/b/c/report.pdf") == ".pdf"
    assert ocr_engine.ext_of("noext") == ""
    assert ocr_engine.ext_of("") == ""


def test_file_type_pdf_is_zero_image_is_one():
    assert ocr_engine.file_type("invoice.pdf") == 0
    assert ocr_engine.file_type("scan.jpg") == 1
    # Anything that is not a PDF is treated as an image by PaddleX serving.
    assert ocr_engine.file_type("photo") == 1


def test_box_from_four_point_polygon_and_flat_box():
    poly = [[10, 20], [110, 20], [110, 60], [10, 60]]
    assert ocr_engine._box_from(poly) == [10.0, 20.0, 110.0, 60.0]
    # A flat [x1, y1, x2, y2] box is accepted too.
    assert ocr_engine._box_from([1, 2, 4, 8]) == [1.0, 2.0, 4.0, 8.0]
    assert ocr_engine._box_from(None) is None


def test_lines_from_result_plain_ppocr_payload():
    result = {
        "rec_texts": ["Hello world", "  ", "Second line"],
        "rec_scores": [0.99, 0.5, 0.87],
        "rec_polys": [[[0, 0], [10, 0], [10, 5], [0, 5]], [[0, 0]], [[0, 6], [9, 6], [9, 9], [0, 9]]],
    }
    lines = ocr_engine.lines_from_result(result)
    # The blank line is dropped.
    assert [l["text"] for l in lines] == ["Hello world", "Second line"]
    assert lines[0]["score"] == pytest.approx(0.99)
    assert lines[0]["box"] == [0.0, 0.0, 10.0, 5.0]


def test_lines_from_result_dt_polys_fallback():
    result = {
        "rec_texts": ["Fallback"],
        "rec_scores": [0.7],
        "dt_polys": [[[1, 1], [5, 1], [5, 4], [1, 4]]],
    }
    lines = ocr_engine.lines_from_result(result)
    assert lines[0]["box"] == [1.0, 1.0, 5.0, 4.0]


def test_page_text_prefers_lines_then_markdown():
    lines = [{"text": "Alpha", "score": 1.0, "box": None},
             {"text": "Beta", "score": 1.0, "box": None}]
    assert ocr_engine.page_text({}, lines) == "Alpha\nBeta"
    assert ocr_engine.page_text({"markdown": "# Title"}, []) == "# Title"
    assert ocr_engine.page_text({"parsing_res_list": [{"content": "block"}]}, []) == "block"
    assert ocr_engine.page_text({}, []) == ""


def test_normalize_payload_single_shape():
    raw = [
        {"rec_texts": ["Page one"], "rec_scores": [1.0], "rec_polys": [[[0, 0], [1, 0], [1, 1], [0, 1]]]},
        {"markdown": "Page two body"},
    ]
    out = ocr_engine.normalize_payload(raw, backend="local", engine="PP-StructureV3")
    assert out["backend"] == "local"
    assert out["engine"] == "PP-StructureV3"
    assert out["pages"] == 2
    assert out["page_texts"] == ["Page one", "Page two body"]
    assert "Page one" in out["text"] and "Page two body" in out["text"]


# --------------------------------------------------------------------------- #
# Dispatch                                                                     #
# --------------------------------------------------------------------------- #
def test_run_ocr_unknown_backend_raises():
    with pytest.raises(ocr_engine.OcrError):
        ocr_engine.run_ocr(b"data", "scan.png", backend="bogus")


def test_local_available_is_boolean():
    assert isinstance(ocr_engine.local_available(), bool)


def test_backend_info_reports_both_backends():
    info = ocr_engine.backend_info()
    assert info["service"] is True
    assert info["default_service_url"] == ocr_engine.DEFAULT_SERVICE_URL
    assert ".png" in info["image_exts"]
    assert isinstance(info["local"], bool)


# --------------------------------------------------------------------------- #
# HTTP service backend (stubbed httpx)                                         #
# --------------------------------------------------------------------------- #
def _fake_httpx_client(payload):
    import contextlib

    class _Resp:
        def __init__(self):
            self._payload = payload

        def raise_for_status(self):
            return None

        def json(self):
            return self._payload

    @contextlib.contextmanager
    def _factory(*args, **kwargs):  # noqa: ANN002, ANN003
        yield _Client()

    class _Client:
        def post(self, url, json=None, headers=None):  # noqa: ANN001, A002
            return _Resp()

    return _factory


def test_ocr_service_parses_paddlex_payload(monkeypatch):
    import httpx
    payload = {
        "errorCode": 0,
        "result": {
            "ocrResults": [
                {"prunedResult": {
                    "rec_texts": ["Total: 42"],
                    "rec_scores": [0.98],
                    "rec_polys": [[[0, 0], [8, 0], [8, 3], [0, 3]]],
                }},
            ],
        },
    }
    monkeypatch.setattr(httpx, "Client", _fake_httpx_client(payload))
    result = ocr_engine.ocr_service(b"raw-bytes", "scan.png", service_url="http://x/ocr")
    assert result["backend"] == "service"
    assert result["engine"] == "PaddleX-serving"
    assert result["text"] == "Total: 42"
    assert result["lines"][0]["score"] == pytest.approx(0.98)


def test_ocr_service_raises_on_error_code(monkeypatch):
    import httpx
    payload = {"errorCode": 7, "errorMsg": "bad request"}
    monkeypatch.setattr(httpx, "Client", _fake_httpx_client(payload))
    with pytest.raises(ocr_engine.OcrError):
        ocr_engine.ocr_service(b"raw-bytes", "scan.png")


# --------------------------------------------------------------------------- #
# RAG integration                                                              #
# --------------------------------------------------------------------------- #
def test_elements_from_ocr_maps_pages():
    result = {"backend": "service", "engine": "PaddleX-serving",
              "text": "x", "pages": 2, "page_texts": ["one", "two"], "lines": []}
    elements = ocr_engine.elements_from_ocr("dir/scan.png", result)
    assert [e["source"] for e in elements] == ["scan.png", "scan.png"]
    assert [e["page"] for e in elements] == [1, 2]
    assert all(e["element_type"] == "ocr" for e in elements)


def test_extract_file_image_requires_ocr():
    with pytest.raises(ValueError):
        rag_engine.extract_file("scan.png", b"not-really-an-image")


def test_extract_file_image_uses_ocr_callable():
    def fake_ocr(data, filename):
        assert filename == "scan.png"
        return {"text": "recognised text", "page_texts": ["recognised text"]}

    elements = rag_engine.extract_file("scan.png", b"bytes", ocr=fake_ocr)
    assert len(elements) == 1
    assert elements[0]["element_type"] == "ocr"
    assert elements[0]["text"] == "recognised text"


def test_extract_image_without_text_returns_empty():
    def empty_ocr(data, filename):
        return {"text": "", "page_texts": []}

    assert rag_engine.extract_file("scan.jpg", b"bytes", ocr=empty_ocr) == []


def test_scanned_pdf_falls_back_to_ocr():
    """A PDF with no text layer is re-read through the OCR callable."""
    fitz = pytest.importorskip("fitz")

    doc = fitz.open()
    doc.new_page()
    pdf_bytes = doc.tobytes()
    doc.close()

    calls = {"n": 0}

    def fake_ocr(data, filename):
        calls["n"] += 1
        return {"text": "scanned page", "page_texts": ["scanned page"]}

    elements = rag_engine.extract_file("scan.pdf", pdf_bytes, ocr=fake_ocr)
    assert calls["n"] == 1
    assert elements[0]["element_type"] == "ocr"
    assert elements[0]["text"] == "scanned page"


def test_text_pdf_does_not_invoke_ocr():
    """A PDF with a real text layer is not sent through OCR."""
    fitz = pytest.importorskip("fitz")

    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((72, 72), "This page has a real text layer for extraction.")
    pdf_bytes = doc.tobytes()
    doc.close()

    calls = {"n": 0}

    def fake_ocr(data, filename):
        calls["n"] += 1
        return {"text": "should not be used"}

    elements = rag_engine.extract_file("text.pdf", pdf_bytes, ocr=fake_ocr)
    assert calls["n"] == 0
    assert elements[0]["element_type"] != "ocr"
