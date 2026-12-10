"""AI Systems Observability — the Bazai bottleneck intelligence engine.

P0 of the AI Systems Engineering discipline. Instead of optimising individual
agents in isolation, this engine measures the whole system and diagnoses the
*bound* it is actually hitting, so the fix targets the real bottleneck rather
than "add another agent".

The four bounds (swyx, "The Case for AI Systems Engineering"):

    intelligence  the model cannot solve the task
    efficiency    the task costs too much time or money
    context       the agent lacks the right information
    throughput    insufficient compute or concurrency

Usage is accumulated from the existing `bazai.*` span signals and the run
history — there is no second meter. The classifier is a pure function of the
aggregated metrics, so the Python and Node runtimes produce identical diagnoses
(guarded by `test_parity.py` / `parity.test.ts` over `telemetry_golden.json`).
"""
from __future__ import annotations

import json
import math
import os
import time
from typing import Any, Dict, List

TELEMETRY_FILE = os.environ.get("AGENT_GYM_TELEMETRY_FILE", "telemetry.json")
MAX_OBSERVATIONS = 500

# The four bounds, in the order this engine reasons about them (also the tie
# break order when two bounds are under equal pressure).
BOUNDS = ["intelligence", "efficiency", "context", "throughput"]

BOUNDS_META = [
    {"key": "intelligence", "label": "Intelligence-bound",
     "what_goes_wrong": "The model cannot solve the task.",
     "provides": "Model routing, specialist agents, fallback models."},
    {"key": "efficiency", "label": "Efficiency-bound",
     "what_goes_wrong": "The task costs too much time or money.",
     "provides": "Token budgets, caching, smaller models."},
    {"key": "context", "label": "Context-bound",
     "what_goes_wrong": "The agent lacks the right information.",
     "provides": "Company Brain, RAG, semantic memory."},
    {"key": "throughput", "label": "Throughput-bound",
     "what_goes_wrong": "Insufficient compute or concurrency.",
     "provides": "Queues, scheduling, GPU allocation, rate-limit management."},
]

# A metric must cross its threshold before it exerts pressure; the pressure
# (0-1) is how far past the threshold it is. The dominant bound is the one under
# the most pressure — the actual bottleneck.
THRESHOLDS = {
    "success_low": 0.7,             # task success rate below this = intelligence
    "score_low": 0.7,               # evaluation score below this = intelligence
    "tokens_high": 8000.0,          # tokens per task above this = efficiency
    "cost_high": 0.05,              # USD per task above this = efficiency
    "latency_high": 6000.0,         # ms wall-clock above this = efficiency
    "retrieval_quality_low": 0.6,   # retrieval quality below this = context
    "context_used_high": 0.85,      # fraction of the window used = context
    "missing_knowledge_high": 5.0,  # missing-knowledge items = context
    "queue_depth_high": 3.0,        # queue depth above this = throughput
    "concurrency_high": 4.0,        # concurrent tasks above this = throughput
}

# If retrieval dominates the wall clock, the fix is the retriever, not the model
# ("the research agent is slow because retrieval is slow, not the LLM").
RETRIEVAL_LATENCY_SHARE = 0.5

# The recommended actions per bound, in priority order.
ACTIONS = {
    "intelligence": [
        "Route hard tasks to a stronger or specialist model",
        "Add a fallback model for tasks the primary model fails",
        "Add the failing cases to the evaluation set",
    ],
    "efficiency": [
        "Set a per-task token budget",
        "Enable prompt/response caching",
        "Route routine tasks to a smaller model",
    ],
    "context": [
        "Improve Company Brain semantic definitions",
        "Expand RAG retrieval (top-k / hybrid search)",
        "Add semantic memory for recurring questions",
    ],
    "throughput": [
        "Apply per-tenant concurrency limits",
        "Prioritise the queue and shed low-priority work",
        "Add backpressure and scale GPU / API capacity",
    ],
    "none": ["No action needed — keep measuring"],
}

# Defaults for a metric that is absent (a missing signal exerts no pressure).
_DEFAULTS = {
    "runs": 0.0,
    "success_rate": 1.0,
    "eval_score": 1.0,
    "tokens_per_task": 0.0,
    "cost_per_task": 0.0,
    "latency_ms": 0.0,
    "retrieval_ms": 0.0,
    "model_ms": 0.0,
    "retrieval_quality": 1.0,
    "context_used": 0.0,
    "missing_knowledge": 0.0,
    "queue_depth": 0.0,
    "concurrency": 0.0,
}


def _r3(value: float) -> float:
    """Round half-up to 3 decimals — matches JS `Math.round(v*1000)/1000`."""
    return math.floor(float(value) * 1000 + 0.5) / 1000


def _clamp01(value: float) -> float:
    if value < 0.0:
        return 0.0
    if value > 1.0:
        return 1.0
    return value


def _over(value: float, threshold: float) -> float:
    """How far `value` is past `threshold`, as a 0-1 pressure."""
    if threshold <= 0:
        return 0.0
    return _clamp01((value - threshold) / threshold)


def _under(value: float, threshold: float) -> float:
    """How far `value` is below `threshold`, as a 0-1 pressure."""
    if threshold <= 0:
        return 0.0
    return _clamp01((threshold - value) / threshold)


def _metric(metrics: Dict[str, Any], key: str) -> float:
    value = metrics.get(key)
    if isinstance(value, bool) or value is None:
        return _DEFAULTS[key]
    if isinstance(value, (int, float)) and math.isfinite(float(value)):
        return float(value)
    return _DEFAULTS[key]


def classify(metrics: Dict[str, Any]) -> Dict[str, Any]:
    """Diagnose which of the four bounds an agent is hitting.

    `metrics` is the aggregated per-agent view (see `agent_summary`): task
    success / evaluation score, tokens / cost / latency, retrieval quality /
    context use, and queue depth / concurrency. Latency is attributed to the
    retriever when retrieval dominates the wall clock, so a slow *retriever*
    is diagnosed as context-bound rather than efficiency-bound.
    """
    agent_id = str(metrics.get("agent_id") or "unknown")
    t = THRESHOLDS

    success_rate = _metric(metrics, "success_rate")
    eval_score = _metric(metrics, "eval_score")
    tokens = _metric(metrics, "tokens_per_task")
    cost = _metric(metrics, "cost_per_task")
    latency = _metric(metrics, "latency_ms")
    retrieval_ms = _metric(metrics, "retrieval_ms")
    retrieval_quality = _metric(metrics, "retrieval_quality")
    context_used = _metric(metrics, "context_used")
    missing = _metric(metrics, "missing_knowledge")
    queue_depth = _metric(metrics, "queue_depth")
    concurrency = _metric(metrics, "concurrency")

    # --- Intelligence: the model cannot solve the task.
    success_gap = _under(success_rate, t["success_low"])
    score_gap = _under(eval_score, t["score_low"])
    p_intel = max(success_gap, score_gap)

    # --- Efficiency: too much time or money (retrieval latency excluded below).
    token_p = _over(tokens, t["tokens_high"])
    cost_p = _over(cost, t["cost_high"])
    latency_p = _over(latency, t["latency_high"])
    retrieval_share = (retrieval_ms / latency) if latency > 0 else 0.0
    retrieval_dominated = retrieval_share >= RETRIEVAL_LATENCY_SHARE
    eff_latency_p = 0.0 if retrieval_dominated else latency_p
    p_eff = max(token_p, cost_p, eff_latency_p)

    # --- Context: the agent lacks the right information.
    retrieval_p = _under(retrieval_quality, t["retrieval_quality_low"])
    context_p = _over(context_used, t["context_used_high"])
    missing_p = _clamp01(missing / t["missing_knowledge_high"]) if missing > 0 else 0.0
    ctx_latency_p = latency_p if retrieval_dominated else 0.0
    p_ctx = max(retrieval_p, context_p, missing_p, ctx_latency_p)

    # --- Throughput: insufficient compute or concurrency.
    queue_p = _over(queue_depth, t["queue_depth_high"])
    conc_p = _over(concurrency, t["concurrency_high"])
    p_thr = max(queue_p, conc_p)

    pressure = {"intelligence": p_intel, "efficiency": p_eff,
                "context": p_ctx, "throughput": p_thr}

    # Dominant bound = the one under the most pressure (ties resolve by BOUNDS).
    bound = "none"
    top = 0.0
    for key in BOUNDS:
        if pressure[key] > top:
            top = pressure[key]
            bound = key

    evidence: List[str] = []
    if bound == "intelligence":
        if success_gap > 0:
            evidence.append("task success below threshold")
        if score_gap > 0:
            evidence.append("evaluation score below threshold")
    elif bound == "efficiency":
        if token_p > 0:
            evidence.append("token usage above budget")
        if cost_p > 0:
            evidence.append("cost per task above budget")
        if eff_latency_p > 0:
            evidence.append("latency above budget")
    elif bound == "context":
        if retrieval_p > 0:
            evidence.append("retrieval quality below threshold")
        if context_p > 0:
            evidence.append("context window saturated")
        if missing_p > 0:
            evidence.append("missing knowledge items")
        if ctx_latency_p > 0:
            evidence.append("retrieval latency dominates")
    elif bound == "throughput":
        if queue_p > 0:
            evidence.append("queue depth above limit")
        if conc_p > 0:
            evidence.append("concurrency above limit")

    if bound == "none":
        headline = f"{agent_id} is balanced: no bound exceeds its threshold."
    elif bound == "intelligence":
        headline = f"{agent_id} is intelligence-bound: the model cannot solve the task."
    elif bound == "efficiency":
        headline = f"{agent_id} is efficiency-bound: tasks cost too much time or money."
    elif bound == "throughput":
        headline = f"{agent_id} is throughput-bound: insufficient compute or concurrency."
    elif ctx_latency_p > 0:
        headline = (f"{agent_id} is context-bound: retrieval latency, "
                    "not the model, is the bottleneck.")
    else:
        headline = f"{agent_id} is context-bound: the agent lacks the right information."

    label = next((m["label"] for m in BOUNDS_META if m["key"] == bound), "Balanced")
    return {
        "agent_id": agent_id,
        "bound": bound,
        "label": label,
        "confidence": _r3(top) if bound != "none" else 0.0,
        "headline": headline,
        "evidence": evidence,
        "actions": list(ACTIONS[bound]),
        "signals": {key: _r3(pressure[key]) for key in BOUNDS},
    }


# --------------------------------------------------------------------------- #
# Observation store (JSONL-ish: one JSON array, newest trimmed)               #
# --------------------------------------------------------------------------- #
_LOAD_CACHE: Dict[str, tuple] = {}


def load_observations(path: str = TELEMETRY_FILE) -> List[Dict[str, Any]]:
    """Return the stored observations (oldest first); [] when absent/corrupt."""
    key = os.path.abspath(path)
    try:
        st = os.stat(path)
    except OSError:
        _LOAD_CACHE.pop(key, None)
        return []
    cached = _LOAD_CACHE.get(key)
    if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
        return list(cached[2])
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    observations = data if isinstance(data, list) else []
    _LOAD_CACHE[key] = (st.st_mtime_ns, st.st_size, observations)
    return list(observations)


def record(observation: Dict[str, Any], path: str = TELEMETRY_FILE) -> Dict[str, Any]:
    """Append one observation, trimming the store to `MAX_OBSERVATIONS`."""
    observations = load_observations(path)
    entry = dict(observation)
    entry.setdefault("ts", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    entry.setdefault("id", f"{entry['ts']}-{len(observations) + 1}")
    observations.append(entry)
    try:
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(observations[-MAX_OBSERVATIONS:], fh, ensure_ascii=False, indent=2)
        _LOAD_CACHE.pop(os.path.abspath(path), None)
    except OSError:
        pass
    return entry


def observation_from_run(run: Dict[str, Any]) -> Dict[str, Any]:
    """Derive a telemetry observation from a completed run record."""
    return {
        "agent_id": run.get("agent_id") or "nine-brain-agent-gym",
        "model": run.get("model") or "",
        "runtime": run.get("runtime") or "",
        "task_success": bool(run.get("task_success")),
        "evaluation_score": run.get("evaluation_score"),
        "latency_ms": run.get("latency_ms"),
        "failure_type": run.get("failure_type") or "none",
        "source": "run",
    }


def metrics_from_observation(observation: Dict[str, Any]) -> Dict[str, Any]:
    """Turn one observation into a single-run metrics view for `classify`."""

    def num(key: str, default: float) -> float:
        value = observation.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return default
        return float(value)

    success = observation.get("task_success")
    return {
        "agent_id": observation.get("agent_id") or "unknown",
        "runs": 1,
        "success_rate": (1.0 if success else 0.0) if success is not None else 1.0,
        "eval_score": num("evaluation_score", 1.0),
        "tokens_per_task": num("tokens_per_task", 0.0),
        "cost_per_task": num("cost_per_task", 0.0),
        "latency_ms": num("latency_ms", 0.0),
        "retrieval_ms": num("retrieval_ms", 0.0),
        "model_ms": num("model_ms", 0.0),
        "retrieval_quality": num("retrieval_quality", 1.0),
        "context_used": num("context_used", 0.0),
        "missing_knowledge": num("missing_knowledge", 0.0),
        "queue_depth": num("queue_depth", 0.0),
        "concurrency": num("concurrency", 0.0),
    }


def _numbers(observations: List[Dict[str, Any]], key: str) -> List[float]:
    out: List[float] = []
    for o in observations:
        value = o.get(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, (int, float)):
            out.append(float(value))
    return out


def _avg(values: List[float], default: float) -> float:
    return _r3(sum(values) / len(values)) if values else default


def _aggregate(agent_id: str, observations: List[Dict[str, Any]]) -> Dict[str, Any]:
    success = [1.0 if o.get("task_success") else 0.0
               for o in observations if "task_success" in o]
    queue = _numbers(observations, "queue_depth")
    concurrency = _numbers(observations, "concurrency")
    return {
        "agent_id": agent_id,
        "runs": len(observations),
        "success_rate": _avg(success, 1.0),
        "eval_score": _avg(_numbers(observations, "evaluation_score"), 1.0),
        "tokens_per_task": _avg(_numbers(observations, "tokens_per_task"), 0.0),
        "cost_per_task": _avg(_numbers(observations, "cost_per_task"), 0.0),
        "latency_ms": _avg(_numbers(observations, "latency_ms"), 0.0),
        "retrieval_ms": _avg(_numbers(observations, "retrieval_ms"), 0.0),
        "model_ms": _avg(_numbers(observations, "model_ms"), 0.0),
        "retrieval_quality": _avg(_numbers(observations, "retrieval_quality"), 1.0),
        "context_used": _avg(_numbers(observations, "context_used"), 0.0),
        "missing_knowledge": int(sum(_numbers(observations, "missing_knowledge"))),
        "queue_depth": int(max(queue)) if queue else 0,
        "concurrency": int(max(concurrency)) if concurrency else 0,
    }


def agent_summary(path: str = TELEMETRY_FILE) -> List[Dict[str, Any]]:
    """Per-agent telemetry (four dimensions) plus its bound diagnosis."""
    observations = load_observations(path)
    groups: Dict[str, List[Dict[str, Any]]] = {}
    order: List[str] = []
    for o in observations:
        agent_id = str(o.get("agent_id") or "unknown")
        if agent_id not in groups:
            groups[agent_id] = []
            order.append(agent_id)
        groups[agent_id].append(o)
    rows: List[Dict[str, Any]] = []
    for agent_id in order:
        metrics = _aggregate(agent_id, groups[agent_id])
        row = dict(metrics)
        row["diagnosis"] = classify(metrics)
        rows.append(row)
    return rows


def bottlenecks(path: str = TELEMETRY_FILE) -> Dict[str, Any]:
    """The actionable view: each agent's diagnosed bound, plus counts."""
    rows = agent_summary(path)
    counts = {key: 0 for key in BOUNDS}
    counts["none"] = 0
    agents: List[Dict[str, Any]] = []
    for row in rows:
        diagnosis = dict(row["diagnosis"])
        counts[diagnosis["bound"]] = counts.get(diagnosis["bound"], 0) + 1
        agents.append(diagnosis)
    return {
        "agents": agents,
        "counts": counts,
        "total_runs": sum(int(r["runs"]) for r in rows),
        "bounds": BOUNDS_META,
    }


def meta() -> Dict[str, Any]:
    """Describe the four bounds and the classifier thresholds."""
    return {
        "bounds": BOUNDS_META,
        "thresholds": dict(THRESHOLDS),
        "retrieval_latency_share": RETRIEVAL_LATENCY_SHARE,
    }
