"""Nebius Token Factory model registry.

Discovers every model the Token Factory exposes, classifies each one into a
capability (chat, reasoning, tool-calling, vision-language, embedding, reranker,
image-generation) and caches the result to disk so the embeddings and
vision-language models are literally "downloaded" and available offline.

Source of truth is the live endpoint:

    GET https://api.tokenfactory.nebius.com/v1/models?verbose=true

Token Factory is OpenAI-compatible, so the payload is the standard `models`
envelope (`{"data": [...]}`) where each item is a *RichModel*: the OpenAI model
object plus extra metadata (context length, pricing, architecture/modalities,
capabilities). Because the exact verbose field names may evolve, the classifier
is intentionally tolerant: it scans the whole record for capability hints and
falls back to well-known model-id patterns.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

import httpx

DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1/"
# The catalog is written here so it survives restarts ("downloaded models").
CACHE_PATH = Path(os.environ.get("AGENT_GYM_MODELS_FILE", "nebius_models.json"))

# Capability keys (stable identifiers shared with the Node runtime).
CAP_CHAT = "chat"
CAP_REASONING = "reasoning"
CAP_TOOLS = "tool_calling"
CAP_VISION = "vision_language"
CAP_EMBEDDING = "embedding"
CAP_RERANK = "reranker"
CAP_IMAGE = "image_generation"

ALL_CAPABILITIES = [CAP_CHAT, CAP_REASONING, CAP_TOOLS, CAP_VISION,
                    CAP_EMBEDDING, CAP_RERANK, CAP_IMAGE]

# Preferred defaults, tried in order; the first match present in the catalog
# wins, otherwise the first model of that capability is used.
PREFERRED = {
    CAP_CHAT: ["Qwen/Qwen3-30B-A3B-Instruct-2507", "Qwen/Qwen3.8-27B"],
    CAP_EMBEDDING: ["Qwen/Qwen3-Embedding-8B", "Qwen/Qwen3-Embedding-4B"],
    CAP_VISION: ["Qwen/Qwen2.5-VL-72B-Instruct", "Qwen/Qwen2-VL-72B-Instruct",
                 "Qwen/Qwen2.5-VL-7B-Instruct", "Qwen/Qwen2-VL-7B-Instruct"],
}

# Fallback id-substring hints (used only when verbose metadata is silent).
_VISION_ID_HINTS = ("-vl", "vl-", "vision", "llava", "pixtral", "internvl",
                    "minicpm-v", "omni", "gemma-3", "gemma3", "multimodal")
_IMAGE_ID_HINTS = ("image", "diffusion", "flux", "sd3", "stable-diffusion")
_EMBED_ID_HINTS = ("embed",)
_RERANK_ID_HINTS = ("rerank",)


def _dig(obj: Any, *keys: str) -> Any:
    """Return the first present value among `keys`, searching nested dicts."""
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


def _flatten(obj: Any) -> str:
    """Lower-cased concatenation of every key and scalar value in `obj`."""
    parts: list[str] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                parts.append(str(key))
                walk(value)
        elif isinstance(node, (list, tuple)):
            for value in node:
                walk(value)
        elif node is not None:
            parts.append(str(node))

    walk(obj)
    return " ".join(parts).lower()


def _modalities(model: dict) -> tuple[list[str], list[str]]:
    """Best-effort read of (input_modalities, output_modalities)."""
    raw_in = _dig(model, "input_modalities", "inputModalities", "modality_in")
    raw_out = _dig(model, "output_modalities", "outputModalities", "modality_out")
    arch = _dig(model, "architecture")
    if isinstance(arch, dict):
        raw_in = raw_in or _dig(arch, "input_modalities", "input")
        raw_out = raw_out or _dig(arch, "output_modalities", "output")
    ins = [str(x).lower() for x in raw_in] if isinstance(raw_in, list) else \
        ([str(raw_in).lower()] if raw_in else [])
    outs = [str(x).lower() for x in raw_out] if isinstance(raw_out, list) else \
        ([str(raw_out).lower()] if raw_out else [])
    return ins, outs


def _has_capability(model: dict, *names: str) -> bool:
    """True when any capability/feature flag named in `names` is truthy."""
    for container in ("capabilities", "features", "metadata", "capability"):
        blob = model.get(container)
        if isinstance(blob, dict):
            for name in names:
                if blob.get(name) is True:
                    return True
                value = blob.get(name)
                if isinstance(value, dict) and value.get("supported") is True:
                    return True
    return False


def classify_model(model: dict) -> list[str]:
    """Classify a RichModel into one or more capability keys."""
    mid = str(model.get("id", ""))
    low = mid.lower()
    blob = _flatten(model)
    ins, outs = _modalities(model)

    is_embedding = (CAP_EMBEDDING in _has_names(model) or "embedding" in blob
                    or any(h in low for h in _EMBED_ID_HINTS))
    is_rerank = ("rerank" in blob or any(h in low for h in _RERANK_ID_HINTS))
    output_image = any("image" in m for m in outs)
    is_image = (output_image or any(h in low for h in _IMAGE_ID_HINTS)
                or _has_capability(model, "image_generation", "text_to_image"))

    if is_embedding or is_rerank or is_image:
        caps = set()
        if is_embedding:
            caps.add(CAP_EMBEDDING)
        if is_rerank:
            caps.add(CAP_RERANK)
        if is_image and not (is_embedding or is_rerank):
            caps.add(CAP_IMAGE)
        return sorted(caps)

    caps = {CAP_CHAT}
    if (_has_capability(model, "function_calling", "tools", "tool_use", "tool_calling")
            or any(h in blob for h in ("function_calling", "tool_use", "tool-calling",
                                       "tool calling", "tool_calling", "agentic tool"))):
        caps.add(CAP_TOOLS)
    if (_has_capability(model, "reasoning", "thinking")
            or any(h in blob for h in ("reasoning", "chain-of-thought", "chain of thought", "thinking"))):
        caps.add(CAP_REASONING)
    if (_has_capability(model, "vision", "image_input")
            or any("image" in m for m in ins)
            or any(h in low for h in _VISION_ID_HINTS)):
        caps.add(CAP_VISION)
    return sorted(caps)


def _has_names(model: dict) -> list[str]:
    """Return truthy capability names declared on the model."""
    names: list[str] = []
    for container in ("capabilities", "features", "capability"):
        blob = model.get(container)
        if isinstance(blob, dict):
            for key, value in blob.items():
                if value is True:
                    names.append(key)
    return names


def _summary(model: dict) -> dict:
    """Compact, JSON-safe view of one model plus its capability details."""
    caps = classify_model(model)
    context = _dig(model, "context_length", "max_context_length", "context_window",
                   "max_model_len", "max_tokens")
    pricing = _dig(model, "pricing", "price", "cost")
    ins, outs = _modalities(model)
    return {
        "id": model.get("id"),
        "owned_by": _dig(model, "owned_by", "provider", "vendor") or model.get("owned_by"),
        "created": model.get("created"),
        "context_length": context,
        "pricing": pricing,
        "capabilities": caps,
        "tools": CAP_TOOLS in caps,
        "input_modalities": ins,
        "output_modalities": outs,
        "description": _dig(model, "description", "summary"),
    }


def build_catalog(raw_models: list[dict]) -> dict:
    """Turn a raw `/v1/models` list into a classified, grouped catalog."""
    models = [_summary(m) for m in raw_models if isinstance(m, dict) and m.get("id")]
    by_capability: dict[str, list[dict]] = {cap: [] for cap in ALL_CAPABILITIES}
    for m in models:
        for cap in m["capabilities"]:
            by_capability.setdefault(cap, []).append(m)

    defaults: dict[str, str | None] = {}
    for cap in ALL_CAPABILITIES:
        ids = [m["id"] for m in by_capability.get(cap, [])]
        defaults[cap] = next((p for p in PREFERRED.get(cap, []) if p in ids),
                             ids[0] if ids else None)

    return {
        "fetched_at": time.time(),
        "count": len(models),
        "counts": {cap: len(by_capability.get(cap, [])) for cap in ALL_CAPABILITIES},
        "defaults": defaults,
        "by_capability": by_capability,
        "models": models,
    }


def fetch_models(api_key: str, base_url: str = "", timeout: float = 30.0) -> list[dict]:
    """Fetch the live model list (verbose) from Token Factory."""
    key = (api_key or "").strip()
    if not key:
        raise ValueError("Nebius Token Factory API key is required")
    base = ((base_url or "").strip() or DEFAULT_BASE_URL).rstrip("/")
    r = httpx.get(f"{base}/models",
                  headers={"Authorization": f"Bearer {key}", "accept": "application/json"},
                  params={"verbose": "true"}, timeout=timeout)
    r.raise_for_status()
    payload = r.json()
    data = payload.get("data") if isinstance(payload, dict) else payload
    return data if isinstance(data, list) else []


def save_catalog(catalog: dict, path: Path | str = CACHE_PATH) -> Path:
    """Persist the catalog to disk (the 'downloaded' models)."""
    target = Path(path)
    target.write_text(json.dumps(catalog, indent=2), encoding="utf-8")
    return target


def load_catalog(path: Path | str = CACHE_PATH) -> dict | None:
    """Load a previously-cached catalog, or None when there is none."""
    target = Path(path)
    if not target.exists():
        return None
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) and data.get("models") is not None else None
    except (OSError, ValueError):
        return None


def refresh(api_key: str, base_url: str = "", path: Path | str = CACHE_PATH) -> dict:
    """Fetch the live catalog, classify it, and cache it to disk."""
    catalog = build_catalog(fetch_models(api_key, base_url))
    catalog["cached_path"] = str(save_catalog(catalog, path))
    return catalog


def get_catalog(api_key: str, base_url: str = "", path: Path | str = CACHE_PATH,
                force: bool = False) -> dict:
    """Return the catalog, using the disk cache unless `force` or it is absent."""
    if not force:
        cached = load_catalog(path)
        if cached is not None:
            cached["cached"] = True
            return cached
    catalog = refresh(api_key, base_url, path)
    catalog["cached"] = False
    return catalog
