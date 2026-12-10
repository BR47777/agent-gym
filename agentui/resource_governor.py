"""Resource governor + budget gateway (B-2.5).

Platform-enforced limits that an agent **cannot** raise: token, spend, duration and
retry caps per tenant / agent / workflow. The governor decides whether a run may
continue (`allow`), should shed optional work (`degrade`, at 80% of a limit), or
must pause for approval (`pause`, at/over a limit). It also prices model calls so
spend can be accrued before the next step.

`tighten` is the enforcement primitive: an agent's requested limits are clamped to
the platform's, so a caller can only ever make limits *stricter*, never looser.

The Node twin is `agentui-node/src/resource_governor.ts` — keep behaviour in sync.
"""
from __future__ import annotations

import math

DEFAULT_LIMITS = {
    "max_tokens": 200000,
    "max_api_spend_usd": 5.0,
    "max_duration_s": 3600,
    "max_retries": 3,
}
DEGRADE_RATIO = 0.8
ACTIONS = ("allow", "degrade", "pause")
SCOPES = ("tenant", "agent", "workflow")

# USD per 1M tokens, as `{input, output}`. Mirrors the Decision Desk price shape.
PRICES = {
    "gpt-4o-mini": {"input": 0.15, "output": 0.60},
    "gpt-4o": {"input": 2.50, "output": 10.00},
    "meta-llama/Llama-3.3-70B-Instruct": {"input": 0.13, "output": 0.40},
    "Qwen/Qwen3-30B-A3B-Instruct-2507": {"input": 0.20, "output": 0.60},
}
DEFAULT_PRICE = {"input": 1.0, "output": 3.0}

# usage key -> the limit it is measured against
_USAGE_TO_LIMIT = {
    "tokens": "max_tokens",
    "cost_usd": "max_api_spend_usd",
    "duration_s": "max_duration_s",
    "retries": "max_retries",
}


class GovernorError(ValueError):
    """A malformed usage or limit payload."""


def _r6(value: float) -> float:
    """Round half-up to 6 decimals — mirrors `Math.floor(v * 1e6 + 0.5) / 1e6`."""
    return math.floor(float(value) * 1_000_000 + 0.5) / 1_000_000


def meta() -> dict:
    """Describe the governor: limits, thresholds, actions, scopes and prices."""
    return {
        "default_limits": dict(DEFAULT_LIMITS),
        "degrade_ratio": DEGRADE_RATIO,
        "actions": list(ACTIONS),
        "scopes": list(SCOPES),
        "prices": {k: dict(v) for k, v in PRICES.items()},
        "default_price": dict(DEFAULT_PRICE),
    }


def price_for(model: str | None) -> dict:
    return dict(PRICES.get(str(model or ""), DEFAULT_PRICE))


def estimate_cost(model: str | None, input_tokens: int = 0, output_tokens: int = 0) -> float:
    """Estimate a call's USD cost from the price table (rounded to 6 decimals)."""
    price = price_for(model)
    cost = (float(input_tokens) * price["input"] + float(output_tokens) * price["output"]) / 1_000_000
    return _r6(cost)


def resolve_limits(*sources: dict | None) -> dict:
    """Merge limit sources (tenant -> agent -> workflow); later sources win."""
    limits = dict(DEFAULT_LIMITS)
    for src in sources:
        if not src:
            continue
        for key in DEFAULT_LIMITS:
            value = src.get(key)
            if value is not None:
                limits[key] = value
    return limits


def tighten(limits: dict, requested: dict | None = None) -> dict:
    """Clamp `requested` to the platform `limits` — an agent can only tighten.

    Every key in `DEFAULT_LIMITS` is a "max" cap, so the effective value is the
    minimum of the platform limit and the request; anything the caller tried to
    raise is reported under `clamped`.
    """
    requested = requested or {}
    effective = dict(limits)
    clamped: dict = {}
    for key in DEFAULT_LIMITS:
        if requested.get(key) is None:
            continue
        wanted = requested[key]
        allowed = limits.get(key, DEFAULT_LIMITS[key])
        if wanted > allowed:
            clamped[key] = allowed
            effective[key] = allowed
        else:
            effective[key] = wanted
    return {"limits": effective, "clamped": clamped}


def check(usage: dict | None, limits: dict | None) -> dict:
    """Decide allow / degrade / pause for `usage` against `limits`."""
    usage = usage or {}
    limits = limits or DEFAULT_LIMITS
    ratios: dict = {}
    breaches: list = []
    remaining: dict = {}
    worst = 0.0
    for use_key, limit_key in _USAGE_TO_LIMIT.items():
        limit_value = float(limits.get(limit_key, DEFAULT_LIMITS[limit_key]))
        used = float(usage.get(use_key, 0) or 0)
        ratio = _r6(used / limit_value) if limit_value > 0 else 0.0
        ratios[limit_key] = ratio
        remaining[limit_key] = _r6(max(0.0, limit_value - used))
        if ratio >= 1.0:
            breaches.append({"limit": limit_key, "limit_value": limit_value, "used": used, "ratio": ratio})
        worst = max(worst, ratio)
    if worst >= 1.0:
        action = "pause"
    elif worst >= DEGRADE_RATIO:
        action = "degrade"
    else:
        action = "allow"
    breaches.sort(key=lambda b: b["limit"])
    return {"action": action, "breaches": breaches, "ratios": ratios, "remaining": remaining}


def accrue(usage: dict | None, delta: dict | None) -> dict:
    """Add one call's `delta` (tokens/cost_usd/duration_s/retries) to `usage`."""
    out = {
        "tokens": float((usage or {}).get("tokens", 0) or 0),
        "cost_usd": float((usage or {}).get("cost_usd", 0) or 0),
        "duration_s": float((usage or {}).get("duration_s", 0) or 0),
        "retries": int((usage or {}).get("retries", 0) or 0),
    }
    delta = delta or {}
    out["tokens"] = _r6(out["tokens"] + float(delta.get("tokens", 0) or 0))
    out["cost_usd"] = _r6(out["cost_usd"] + float(delta.get("cost_usd", 0) or 0))
    out["duration_s"] = _r6(out["duration_s"] + float(delta.get("duration_s", 0) or 0))
    out["retries"] = out["retries"] + int(delta.get("retries", 0) or 0)
    return out
