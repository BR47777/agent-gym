"""Tests for the Nebius Token Factory model registry (`agentui/model_registry.py`).

These cover the tolerant RichModel classifier, capability grouping, preferred
defaults, and the on-disk catalog cache used to "download" the embeddings and
vision-language models. Network access is never required.
"""
import json
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import model_registry as mr  # noqa: E402


# --------------------------------------------------------------------------- #
# Primitive helpers                                                            #
# --------------------------------------------------------------------------- #
def test_dig_finds_nested_key():
    obj = {"a": {"b": [{"c": 7}]}}
    assert mr._dig(obj, "c") == 7
    assert mr._dig(obj, "missing") is None


def test_flatten_collects_keys_and_values():
    flat = mr._flatten({"Capabilities": {"vision": True, "list": ["Alpha"]}})
    assert "capabilities" in flat
    assert "vision" in flat
    assert "alpha" in flat


def test_modalities_reads_nested_architecture():
    ins, outs = mr._modalities({"architecture": {"input_modalities": ["text", "image"],
                                                 "output_modalities": ["text"]}})
    assert ins == ["text", "image"]
    assert outs == ["text"]


# --------------------------------------------------------------------------- #
# Classifier                                                                   #
# --------------------------------------------------------------------------- #
def test_classify_embedding_by_id():
    assert mr.CAP_EMBEDDING in mr.classify_model({"id": "Qwen/Qwen3-Embedding-8B"})


def test_classify_vision_by_id_hint():
    caps = mr.classify_model({"id": "Qwen/Qwen2.5-VL-72B-Instruct"})
    assert mr.CAP_VISION in caps
    assert mr.CAP_CHAT in caps


def test_classify_vision_by_input_modality():
    caps = mr.classify_model({"id": "acme/omni-x", "architecture": {"input_modalities": ["text", "image"]}})
    assert mr.CAP_VISION in caps


def test_classify_tool_calling_from_capabilities():
    caps = mr.classify_model({"id": "acme/reasoner", "capabilities": {"function_calling": True,
                                                                     "reasoning": True}})
    assert mr.CAP_TOOLS in caps
    assert mr.CAP_REASONING in caps


def test_classify_reranker_isolated():
    caps = mr.classify_model({"id": "acme/rerank-v2"})
    assert caps == [mr.CAP_RERANK]


def test_classify_image_generation_by_output_modality():
    caps = mr.classify_model({"id": "acme/draw", "architecture": {"output_modalities": ["image"]}})
    assert caps == [mr.CAP_IMAGE]


# --------------------------------------------------------------------------- #
# Catalog builder + cache                                                      #
# --------------------------------------------------------------------------- #
RAW = [
    {"id": "Qwen/Qwen3-30B-A3B-Instruct-2507", "context_length": 32768,
     "capabilities": {"function_calling": True}},
    {"id": "Qwen/Qwen3-Embedding-8B", "owned_by": "Qwen"},
    {"id": "Qwen/Qwen2.5-VL-72B-Instruct", "architecture": {"input_modalities": ["text", "image"]}},
    {"id": "acme/rerank-v1"},
    {"id": ""},                      # dropped (no id)
    "not-a-dict",                    # dropped (wrong type)
]


def test_build_catalog_groups_and_defaults():
    catalog = mr.build_catalog(RAW)
    assert catalog["count"] == 4
    assert catalog["counts"][mr.CAP_EMBEDDING] == 1
    assert catalog["counts"][mr.CAP_VISION] == 1
    assert catalog["defaults"][mr.CAP_EMBEDDING] == "Qwen/Qwen3-Embedding-8B"
    assert catalog["defaults"][mr.CAP_VISION] == "Qwen/Qwen2.5-VL-72B-Instruct"
    assert catalog["defaults"][mr.CAP_CHAT] == "Qwen/Qwen3-30B-A3B-Instruct-2507"
    assert catalog["counts"][mr.CAP_TOOLS] == 1


def test_defaults_fall_back_to_first_when_no_preferred():
    catalog = mr.build_catalog([{"id": "acme/rerank-v9"}])
    assert catalog["defaults"][mr.CAP_RERANK] == "acme/rerank-v9"


def test_save_and_load_roundtrip(tmp_path):
    catalog = mr.build_catalog(RAW)
    path = tmp_path / "models.json"
    mr.save_catalog(catalog, path)
    assert path.exists()
    loaded = mr.load_catalog(path)
    assert loaded["count"] == catalog["count"]


def test_load_catalog_missing_or_invalid(tmp_path):
    assert mr.load_catalog(tmp_path / "nope.json") is None
    bad = tmp_path / "bad.json"
    bad.write_text("{ not json", encoding="utf-8")
    assert mr.load_catalog(bad) is None


def test_fetch_models_requires_key():
    try:
        mr.fetch_models("")
    except ValueError as exc:
        assert "required" in str(exc).lower()
    else:  # pragma: no cover - guard
        raise AssertionError("expected ValueError")


def test_get_catalog_uses_cache_without_network(tmp_path, monkeypatch):
    path = tmp_path / "models.json"
    mr.save_catalog(mr.build_catalog(RAW), path)

    def _boom(*_a, **_k):  # pragma: no cover - must not be called
        raise AssertionError("network should not be hit when cache exists")

    monkeypatch.setattr(mr, "refresh", _boom)
    catalog = mr.get_catalog("ignored-key", path=path)
    assert catalog["cached"] is True
    assert catalog["count"] == 4
