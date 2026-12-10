"""Tests for the RAG Engine (`agentui/rag_engine.py`) and provider resolution.

These are pure-function checks over the document-intelligence pipeline:
whitespace normalisation, ordered chunking with overlap, the cosine vector
index, grounded context building, the no-evidence answer path, OKF bundle
export, and the OpenAI/Nebius provider switch used by `POST /api/run`.
"""
import io
import os
import sys
import zipfile
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import rag_engine  # noqa: E402


def _elements(text, source="doc.txt", page=1, section=None):
    return [{"source": source, "page": page, "section": section, "text": text}]


def _chunk(text, chunk_id="c", source="doc.txt", page=1, section=None):
    return {"chunk_id": chunk_id, "source": source, "page": page,
            "section": section, "text": text, "chars": len(text)}


# --------------------------------------------------------------------------- #
# Normalisation + extraction                                                   #
# --------------------------------------------------------------------------- #
def test_normalize_text_collapses_whitespace():
    out = rag_engine.normalize_text("  hello\t\tworld  \n\n\n\n next  ")
    assert out == "hello world \n\n next"
    assert "\n\n\n" not in out
    assert "  " not in out


def test_extract_text_and_quality_report():
    elements = rag_engine.extract_text("notes.txt", b"hello world")
    assert elements[0]["source"] == "notes.txt"
    assert elements[0]["element_type"] == "text"

    rows = rag_engine.quality_report(elements)
    assert len(rows) == 1
    assert rows[0]["source"] == "notes.txt"
    assert rows[0]["words"] == 2
    # Fewer than 100 characters flags the source for review.
    assert rows[0]["needs_review"] is True


def test_extract_file_rejects_unsupported_type():
    with pytest.raises(ValueError):
        rag_engine.extract_file("payload.exe", b"MZ")


# --------------------------------------------------------------------------- #
# Chunking                                                                     #
# --------------------------------------------------------------------------- #
def test_make_chunks_keeps_short_element_whole():
    chunks = rag_engine.make_chunks(_elements("Short policy text."))
    assert len(chunks) == 1
    assert chunks[0]["text"] == "Short policy text."
    assert chunks[0]["chars"] == len("Short policy text.")


def test_make_chunks_splits_long_element_within_limit():
    text = " ".join(
        f"Sentence {i} explains the leave policy in detail." for i in range(40)
    )
    chunks = rag_engine.make_chunks(_elements(text), max_chars=120, overlap_chars=20)
    assert len(chunks) >= 2
    assert all(c["chars"] <= 120 for c in chunks)
    ids = [c["chunk_id"] for c in chunks]
    assert len(ids) == len(set(ids))


def test_make_chunks_deduplicates_identical_elements():
    chunks = rag_engine.make_chunks(_elements("Same text.") + _elements("Same text."))
    assert len(chunks) == 1


# --------------------------------------------------------------------------- #
# Vector index + grounded answering                                            #
# --------------------------------------------------------------------------- #
def test_vector_index_returns_closest_chunk_first():
    index = rag_engine.VectorIndex()
    chunks = [_chunk("alpha", "a"), _chunk("beta", "b", page=2)]
    index.add([[1.0, 0.0], [0.0, 1.0]], chunks)
    assert index.size == 2

    hits = index.search([1.0, 0.0], k=2)
    assert hits[0]["text"] == "alpha"
    assert hits[0]["score"] == pytest.approx(1.0, abs=1e-6)
    assert hits[1]["text"] == "beta"


def test_build_context_labels_sources():
    context = rag_engine.build_context([{**_chunk("alpha", "a"), "score": 0.5}])
    assert "[S1]" in context
    assert "alpha" in context
    assert "Document: doc.txt" in context


def test_answer_question_without_evidence_short_circuits():
    result = rag_engine.answer_question(None, "some-model", "q?", [])
    assert result["status"] == "no_relevant_documents"
    assert result["sources"] == []
    assert result["usage"] is None


# --------------------------------------------------------------------------- #
# OKF bundle export                                                            #
# --------------------------------------------------------------------------- #
def test_build_okf_zip_contains_index_and_chunks():
    data = rag_engine.build_okf_zip([_chunk("alpha", "a"), _chunk("beta", "b")])
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = archive.namelist()
    assert "index.md" in names
    assert sum(1 for n in names if n.startswith("chunks/") and n.endswith(".md")) == 2


# --------------------------------------------------------------------------- #
# Provider resolution (OpenAI vs Nebius Token Factory)                         #
# --------------------------------------------------------------------------- #
def _load_app():
    """Import `app` with the working directory pinned to the agentui folder."""
    previous = os.getcwd()
    os.chdir(AGENTUI)
    try:
        import app  # noqa: WPS433 (import inside helper, by design)
        return app
    finally:
        os.chdir(previous)


def test_resolve_llm_openai_default():
    app = _load_app()
    key, base, model = app.resolve_llm("openai", "ok-key", "nk-key", "", "")
    assert key == "ok-key"
    assert base == ""
    assert model == "gpt-4o-mini"


def test_resolve_llm_nebius_uses_token_factory_defaults():
    app = _load_app()
    key, base, model = app.resolve_llm("nebius", "ok-key", "nk-key", "", "")
    assert key == "nk-key"
    assert base == app.NEBIUS_BASE_URL
    assert model == app.NEBIUS_CHAT_MODEL


def test_resolve_llm_nebius_honours_overrides():
    app = _load_app()
    key, base, model = app.resolve_llm(
        "Nebius", "ok-key", "nk-key", "https://custom.example/v1/", "my-model")
    assert key == "nk-key"
    assert base == "https://custom.example/v1/"
    assert model == "my-model"
