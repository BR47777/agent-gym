"""Decision Desk — typed decisions and cost-aware model routing.

Ported from the OpenAI Decisions API demo. An agent can ask *typed* questions and
get *typed* answers back:

* ``choice`` — pick one of N options, with a probability per option;
* ``predicate`` — answer a yes/no question with a probability;
* ``score`` — score a passage against an ordered rubric.

A deterministic local evaluator runs with no API key (the default). A live mode
forwards the same typed request to an OpenAI-compatible ``/decisions`` endpoint.

The same module routes a task to the cheapest allowed model and estimates its
cost from per-million-token prices.
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

# --------------------------------------------------------------------------- #
# Typed decisions                                                             #
# --------------------------------------------------------------------------- #
DECISION_TYPES = ("choice", "predicate", "score")

# Default choice routes for support-triage (the reference demo's question).
ROUTES: Tuple[Dict[str, str], ...] = (
    {"value": "account_access", "label": "Account access",
     "description": "The customer cannot sign in or recover access"},
    {"value": "billing", "label": "Billing",
     "description": "The customer needs help with a charge or invoice"},
    {"value": "technical_support", "label": "Technical support",
     "description": "A product operation fails after the customer signs in"},
    {"value": "needs_review", "label": "Needs review",
     "description": "The request is unclear or does not fit the available routes"},
)

_ACCOUNT_TERMS = ("sign in", "signin", "login", "log in", "password", "account",
                  "locked", "access", "recover")
_BILLING_TERMS = ("charge", "charged", "invoice", "refund", "payment",
                  "subscription", "card", "bill")
_TECHNICAL_TERMS = ("crash", "error", "bug", "broken", "fails", "failure",
                    "technical", "cannot", "can't", "slow")


def _normalized(text: Any) -> str:
    return str(text or "").lower()


def _round(value: float, places: int = 4) -> float:
    return round(float(value), places)


def _finalize(ranked: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Turn a list of scored routes (sorted, highest first) into a choice result."""
    winner = ranked[0]
    second = ranked[1]["score"] if len(ranked) > 1 else 0
    others = max(1, len(ranked) - 1)

    if winner["score"] == 0 or winner["score"] == second:
        # Ambiguous input: prefer an explicit review route, else keep the winner.
        review = next((r for r in ranked
                       if r.get("value") in ("needs_review", "review", "unknown")), winner)
        probabilities = {
            r["value"]: (0.82 if r["value"] == review["value"] else 0.06) for r in ranked}
        return {"type": "choice", "value": review["value"],
                "label": review.get("label", review["value"]), "confidence": 0.82,
                "probabilities": probabilities, "ambiguous": True}

    probability = min(0.96, 0.58 + winner["score"] * 0.07)
    remaining = _round((1 - probability) / others)
    probabilities = {
        r["value"]: (_round(probability) if r["value"] == winner["value"] else remaining)
        for r in ranked}
    return {"type": "choice", "value": winner["value"],
            "label": winner.get("label", winner["value"]),
            "confidence": _round(probability), "probabilities": probabilities,
            "ambiguous": False}


def classify_support_request(input: Any) -> Dict[str, Any]:
    """Route a support request across the default routes (a ``choice`` decision)."""
    text = _normalized(input)
    scores = {route["value"]: 0 for route in ROUTES}

    for term in _ACCOUNT_TERMS:
        if term in text:
            scores["account_access"] += 1
    for term in _BILLING_TERMS:
        if term in text:
            scores["billing"] += 1
    for term in _TECHNICAL_TERMS:
        if term in text:
            scores["technical_support"] += 1

    if ("can't sign in" in text or "cannot sign in" in text
            or ("download" in text and "sign" in text)):
        scores["account_access"] += 2

    ranked = sorted(({**route, "score": scores[route["value"]]} for route in ROUTES),
                    key=lambda r: r["score"], reverse=True)
    return _finalize(ranked)


def _terms(option: Dict[str, Any]) -> List[str]:
    text = " ".join(str(option.get(key, "")) for key in ("value", "label", "description"))
    return [t for t in re.split(r"[^a-z0-9]+", text.lower()) if len(t) >= 3]


def choose(input: Any, options: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Generic ``choice``: score each option by how many of its own terms appear."""
    text = _normalized(input)
    ranked = []
    for option in options:
        score = sum(1 for term in set(_terms(option)) if term in text)
        ranked.append({**option, "score": score})
    ranked.sort(key=lambda r: r["score"], reverse=True)
    return _finalize(ranked)


def evaluate_predicate(input: Any, instructions: Optional[str] = None) -> Dict[str, Any]:
    """Answer a yes/no question about the input with a probability (``predicate``)."""
    text = _normalized(input)
    positive = ("create", "replace", "update", "revoke", "rotate", "step", "then")
    negative = ("mention", "does not", "not explain", "unknown")
    probability = 0.5
    for term in positive:
        if term in text:
            probability += 0.06
    for term in negative:
        if term in text:
            probability -= 0.08
    probability = max(0.02, min(0.98, probability))
    return {
        "type": "predicate",
        "probability": _round(probability),
        "confidence": 0.88 if (probability >= 0.75 or probability <= 0.25) else 0.54,
        "instructions": instructions or "",
    }


def evaluate_coverage(input: Any) -> Dict[str, Any]:
    """Score a passage against an ordered coverage rubric (``score`` decision)."""
    text = _normalized(input)
    levels = [
        {"index": 0, "label": "No coverage", "keywords": []},
        {"index": 1, "label": "Partial coverage", "keywords": ["mention", "overview", "general"]},
        {"index": 2, "label": "Complete coverage", "keywords": ["create", "update", "revoke", "then", "steps"]},
    ]
    scores = [0.08, 0.27, 0.65]
    if "create" not in text and "step" not in text:
        scores[0] += 0.38
        scores[1] += 0.12
        scores[2] -= 0.5
    elif "revoke" not in text and "update" not in text:
        scores[0] -= 0.05
        scores[1] += 0.32
        scores[2] -= 0.27
    total = sum(max(0.01, value) for value in scores)
    probabilities = [max(0.01, value) / total for value in scores]
    score = sum(probability * index for index, probability in enumerate(probabilities))
    return {
        "type": "score",
        "score": _round(score),
        "confidence": _round(max(probabilities)),
        "levels": levels,
        "probabilities": [_round(p, 6) for p in probabilities],
    }


def evaluate(decision_type: Optional[str], input: Any,
             options: Optional[List[Dict[str, Any]]] = None,
             instructions: Optional[str] = None) -> Dict[str, Any]:
    """Dispatcher: evaluate one typed decision in local mode."""
    kind = (decision_type or "choice").strip().lower()
    if kind == "predicate":
        result = evaluate_predicate(input, instructions)
    elif kind == "score":
        result = evaluate_coverage(input)
    elif kind == "choice":
        result = choose(input, options) if options else classify_support_request(input)
    else:
        raise ValueError(f"Unknown decision type: {decision_type}")
    return {"mode": "local", "result": result}


# --------------------------------------------------------------------------- #
# Cost-aware model routing                                                    #
# --------------------------------------------------------------------------- #
# Example per-million-token USD prices. These are demonstration values, not a
# claim about current availability or pricing — verify before relying on them.
MODEL_PRICES: Dict[str, Dict[str, float]] = {
    "gpt-6-luna": {"input": 0.10, "output": 0.50},
    "gpt-6.1-terra": {"input": 1.00, "output": 5.00},
    "gpt-4o-mini": {"input": 0.15, "output": 0.60},
}

# Which models a task is allowed to use (cheapest wins).
TASK_MODELS: Dict[str, Tuple[str, ...]] = {
    "summary": ("gpt-6-luna", "gpt-4o-mini", "gpt-6.1-terra"),
    "extraction": ("gpt-6-luna", "gpt-4o-mini", "gpt-6.1-terra"),
    "reasoning": ("gpt-6.1-terra",),
    "coding": ("gpt-6.1-terra",),
}


def estimate_cost(model: str, input_tokens: int, output_tokens: int) -> float:
    """Estimate USD cost from per-million-token prices."""
    if model not in MODEL_PRICES:
        raise ValueError(f"Unknown model: {model}")
    if input_tokens < 0 or output_tokens < 0:
        raise ValueError("Token counts must be non-negative.")
    price = MODEL_PRICES[model]
    return (input_tokens * price["input"] + output_tokens * price["output"]) / 1_000_000


def estimate_input_tokens(prompt: str) -> int:
    """Roughly estimate tokens at one token per four characters."""
    return max(1, len(prompt or "") // 4)


def pick_model(task: str, input_tokens: int, output_tokens: int = 300) -> str:
    """Choose the cheapest model permitted for a task."""
    if task not in TASK_MODELS:
        raise ValueError(f"Unknown task: {task}")
    return min(TASK_MODELS[task],
               key=lambda model: estimate_cost(model, input_tokens, output_tokens))


def route(task: str, prompt: str, output_tokens: int = 300) -> Dict[str, Any]:
    """Route a prompt to the cheapest allowed model and estimate the cost."""
    if not (prompt or "").strip():
        raise ValueError("Prompt must not be empty.")
    output_tokens = max(1, int(output_tokens or 300))
    input_tokens = estimate_input_tokens(prompt)
    model = pick_model(task, input_tokens, output_tokens)
    candidates = [
        {"model": m, "cost_usd": round(estimate_cost(m, input_tokens, output_tokens), 8)}
        for m in TASK_MODELS[task]
    ]
    return {
        "task": task,
        "model": model,
        "estimated_input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "estimated_cost_usd": round(estimate_cost(model, input_tokens, output_tokens), 8),
        "candidates": candidates,
    }


# --------------------------------------------------------------------------- #
# Live Decisions API (optional)                                               #
# --------------------------------------------------------------------------- #
DEFAULT_DECISIONS_MODEL = "gpt-6-luna"
DEFAULT_DECISIONS_URL = "https://api.openai.com/v1/decisions"


def build_choice_request(input: str, options: Optional[List[Dict[str, Any]]] = None,
                         model: Optional[str] = None) -> Dict[str, Any]:
    """Typed ``choice`` request body for a Decisions API."""
    opts = options or list(ROUTES)
    return {
        "model": model or DEFAULT_DECISIONS_MODEL,
        "input": input,
        "questions": [{
            "type": "choice",
            "name": "support_route",
            "instructions": "Choose the first team that should handle this request.",
            "answers": [{"value": o["value"], "description": o.get("description", "")} for o in opts],
        }],
    }


def build_predicate_request(input: str, instructions: str = "",
                            model: Optional[str] = None) -> Dict[str, Any]:
    """Typed ``predicate`` request body for a Decisions API."""
    return {
        "model": model or DEFAULT_DECISIONS_MODEL,
        "input": input,
        "questions": [{"type": "predicate", "name": "answers_query",
                       "instructions": instructions}],
    }


def build_score_request(input: str, model: Optional[str] = None) -> Dict[str, Any]:
    """Typed ``score`` request body for a Decisions API."""
    return {
        "model": model or DEFAULT_DECISIONS_MODEL,
        "input": input,
        "questions": [{
            "type": "score",
            "name": "coverage",
            "instructions": "Rate the passage against the coverage rubric.",
            "levels": [
                {"name": "no_coverage", "description": "The passage provides no concrete coverage."},
                {"name": "partial_coverage", "description": "The passage provides some but incomplete coverage."},
                {"name": "complete_coverage", "description": "The passage provides complete, concrete coverage."},
            ],
        }],
    }


def call_decisions_api(payload: Dict[str, Any], api_key: str,
                       url: Optional[str] = None) -> Dict[str, Any]:
    """POST a typed request to an OpenAI-compatible ``/decisions`` endpoint."""
    if not (api_key or "").strip():
        raise ValueError("An API key is required for live mode.")
    endpoint = (url or DEFAULT_DECISIONS_URL).strip()
    request = urllib.request.Request(
        endpoint,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": f"Bearer {api_key.strip()}",
                 "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:  # noqa: PERF203
        detail = exc.read().decode("utf-8", "replace")[:300]
        raise ValueError(f"Decisions API returned {exc.code}: {detail}") from exc


def meta() -> Dict[str, Any]:
    """Describe the Decision Desk: types, routes, tasks and model prices."""
    return {
        "types": list(DECISION_TYPES),
        "routes": [dict(route) for route in ROUTES],
        "tasks": {task: list(models) for task, models in TASK_MODELS.items()},
        "models": {model: dict(price) for model, price in MODEL_PRICES.items()},
        "modes": ["local", "live"],
        "default_model": DEFAULT_DECISIONS_MODEL,
    }
