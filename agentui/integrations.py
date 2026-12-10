"""Integration registry.

One load of `integrations.json` (the single source of truth, byte-identical with
the Node runtime) that answers: which services can this app talk to, in which
group, is it OpenAI-compatible, what is its base URL / default model, and does a
runtime adapter exist for it today.

`resolve_llm` in `app.py` consults `resolve()` so any OpenAI-compatible provider
in the registry can drive the brains, not just OpenAI and Nebius.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

REGISTRY_PATH = Path(__file__).resolve().parent / "integrations.json"

_CACHE: dict[str, Any] | None = None
_SUMMARY_CACHE: dict[str, Any] | None = None


def load(path: Path | str = REGISTRY_PATH) -> dict:
    """Load and cache the registry (groups + providers)."""
    global _CACHE
    if _CACHE is None or Path(path) != REGISTRY_PATH:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        data.setdefault("groups", [])
        data.setdefault("providers", [])
        if path == REGISTRY_PATH:
            _CACHE = data
        return data
    return _CACHE


def groups() -> list[dict]:
    return list(load()["groups"])


def providers() -> list[dict]:
    return list(load()["providers"])


def get(key: str) -> dict | None:
    """Return the provider spec for `key` (case-insensitive), or None."""
    needle = (key or "").strip().lower()
    for spec in providers():
        if str(spec.get("key", "")).lower() == needle:
            return spec
    return None


def by_group() -> dict[str, list[dict]]:
    """Group key -> provider specs, in registry order."""
    out: dict[str, list[dict]] = {g["key"]: [] for g in groups()}
    for spec in providers():
        out.setdefault(str(spec.get("group", "other")), []).append(spec)
    return out


def llm_providers() -> list[dict]:
    """Providers usable as the model backend (group 'llm')."""
    return [s for s in providers() if s.get("group") == "llm"]


def wired_keys() -> list[str]:
    """Provider keys with a runtime adapter today."""
    return [str(s["key"]) for s in providers() if s.get("wired")]


def resolve(key: str) -> dict:
    """Resolve a provider into the fields `resolve_llm` needs.

    Falls back to an OpenAI-shaped spec for an unknown key so a caller can still
    pass a one-off OpenAI-compatible endpoint.
    """
    spec = get(key)
    if spec is None:
        return {
            "key": (key or "openai").strip().lower() or "openai",
            "label": key or "OpenAI",
            "openai_compatible": True,
            "base_url": "",
            "default_model": "",
            "env": "",
        }
    return {
        "key": spec.get("key", ""),
        "label": spec.get("label", spec.get("key", "")),
        "openai_compatible": bool(spec.get("openai_compatible", False)),
        "base_url": spec.get("base_url") or "",
        "default_model": spec.get("default_model") or "",
        "env": spec.get("env") or "",
    }


def summary() -> dict:
    """The registry as served by `GET /api/integrations`.

    Built once and cached: the registry is immutable at runtime, so rebuilding
    this (and re-grouping every provider per group) on each request is waste.
    """
    global _SUMMARY_CACHE
    if _SUMMARY_CACHE is None:
        grouped = by_group()
        _SUMMARY_CACHE = {
            "version": load().get("version", ""),
            "groups": groups(),
            "providers": providers(),
            "counts": {g["key"]: len(grouped.get(g["key"], [])) for g in groups()},
            "wired": wired_keys(),
        }
    return _SUMMARY_CACHE
