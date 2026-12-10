"""Run history for the Nine-Brain Agent Gym.

Every completed evaluation is appended to a small JSON file so the promotion
gate can (a) compare the current run against a real baseline and (b) expose an
auditable list of past runs. The baseline is the best `evaluation_score` over the
recent window: a run that scores more than `REGRESSION_TOLERANCE` below that
baseline is a regression.
"""
from __future__ import annotations

import json
import os
import time
from typing import Any, Dict, List, Optional

RUNS_FILE = os.environ.get("AGENT_GYM_RUNS_FILE", "runs.json")
MAX_RUNS = 100
REGRESSION_WINDOW = 10
REGRESSION_TOLERANCE = 0.05

# Read cache keyed by absolute path -> (mtime_ns, size, runs). The history is
# read several times per dashboard poll (/api/runs, /api/health, /api/metrics,
# /api/leaderboard); re-parsing the whole file each time is wasted work. The
# cache is invalidated whenever the file's mtime/size changes, and explicitly
# after a write, so an external edit or a `record_run` is always picked up.
_LOAD_CACHE: Dict[str, tuple] = {}


def load_runs(path: str = RUNS_FILE) -> List[Dict[str, Any]]:
    """Return the stored runs (oldest first); an empty list when absent/corrupt."""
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
    runs = data if isinstance(data, list) else []
    _LOAD_CACHE[key] = (st.st_mtime_ns, st.st_size, runs)
    return list(runs)


def record_run(record: Dict[str, Any], path: str = RUNS_FILE) -> Dict[str, Any]:
    """Append one run record, trimming the history to `MAX_RUNS`."""
    runs = load_runs(path)
    record = dict(record)
    record.setdefault("ts", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    record.setdefault("id", f"{record['ts']}-{len(runs) + 1}")
    runs.append(record)
    try:
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(runs[-MAX_RUNS:], fh, ensure_ascii=False, indent=2)
        _LOAD_CACHE.pop(os.path.abspath(path), None)
    except OSError:
        pass
    return record


def recent_runs(limit: int = 20, path: str = RUNS_FILE) -> List[Dict[str, Any]]:
    """Return up to `limit` runs, newest first."""
    return list(reversed(load_runs(path)[-limit:]))


def baseline_score(path: str = RUNS_FILE, window: int = REGRESSION_WINDOW) -> Optional[float]:
    """The score to beat: the best `evaluation_score` over the recent window."""
    scores = [float(r["evaluation_score"]) for r in load_runs(path)[-window:]
              if isinstance(r.get("evaluation_score"), (int, float))]
    return round(max(scores), 3) if scores else None


def metrics(path: str = RUNS_FILE) -> Dict[str, Any]:
    """Aggregate counters for the Prometheus `/api/metrics` endpoint."""
    runs = load_runs(path)
    scores = [float(r["evaluation_score"]) for r in runs
              if isinstance(r.get("evaluation_score"), (int, float))]
    blocked = sum(1 for r in runs if r.get("decision") == "BLOCK")
    return {
        "runs": len(runs),
        "promoted": len(runs) - blocked,
        "blocked": blocked,
        "avg_score": round(sum(scores) / len(scores), 3) if scores else None,
        "baseline_score": baseline_score(path),
    }


def leaderboard(path: str = RUNS_FILE) -> List[Dict[str, Any]]:
    """Aggregate the run history by model, best `evaluation_score` first."""
    groups: Dict[str, Dict[str, Any]] = {}
    for r in load_runs(path):
        model = r.get("model") or "unknown"
        g = groups.setdefault(model, {"model": model, "runs": 0, "scores": [],
                                      "promoted": 0, "blocked": 0})
        g["runs"] += 1
        score = r.get("evaluation_score")
        if isinstance(score, (int, float)):
            g["scores"].append(float(score))
        if r.get("decision") == "BLOCK":
            g["blocked"] += 1
        else:
            g["promoted"] += 1
    rows: List[Dict[str, Any]] = []
    for g in groups.values():
        scores = g.pop("scores")
        g["avg_score"] = round(sum(scores) / len(scores), 3) if scores else None
        g["best_score"] = round(max(scores), 3) if scores else None
        g["promote_rate"] = round(g["promoted"] / g["runs"], 3) if g["runs"] else None
        rows.append(g)
    rows.sort(key=lambda x: (x["best_score"] or 0), reverse=True)
    return rows
