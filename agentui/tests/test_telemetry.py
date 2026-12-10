"""Tests for the AI Systems Observability engine (`agentui/telemetry_engine.py`).

Covers the observation store, the run -> observation bridge, per-agent
aggregation and the actionable bottleneck view. The pure four-bound classifier
is asserted against the shared golden fixture in `test_parity.py`.
"""
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import telemetry_engine as te  # noqa: E402


def test_load_missing_file_returns_empty(tmp_path):
    assert te.load_observations(str(tmp_path / "none.json")) == []


def test_load_corrupt_file_returns_empty(tmp_path):
    path = tmp_path / "telemetry.json"
    path.write_text("{ not json", encoding="utf-8")
    assert te.load_observations(str(path)) == []


def test_record_appends_and_stamps(tmp_path):
    path = str(tmp_path / "telemetry.json")
    entry = te.record({"agent_id": "a", "task_success": True}, path)
    assert entry["id"] and entry["ts"]
    stored = te.load_observations(path)
    assert len(stored) == 1
    assert stored[0]["agent_id"] == "a"


def test_record_trims_to_max(tmp_path, monkeypatch):
    monkeypatch.setattr(te, "MAX_OBSERVATIONS", 3)
    path = str(tmp_path / "telemetry.json")
    for i in range(5):
        te.record({"agent_id": f"a{i}"}, path)
    stored = te.load_observations(path)
    assert [o["agent_id"] for o in stored] == ["a2", "a3", "a4"]


def test_observation_from_run_defaults():
    obs = te.observation_from_run({"runtime": "python", "evaluation_score": 0.9})
    assert obs["agent_id"] == "nine-brain-agent-gym"
    assert obs["task_success"] is False
    assert obs["failure_type"] == "none"
    assert obs["source"] == "run"


def test_metrics_from_observation_single_run():
    m = te.metrics_from_observation({"agent_id": "a", "task_success": True, "evaluation_score": 0.8})
    assert m["runs"] == 1
    assert m["success_rate"] == 1.0
    assert m["eval_score"] == 0.8
    assert m["latency_ms"] == 0.0


def test_agent_summary_groups_and_diagnoses(tmp_path):
    path = str(tmp_path / "telemetry.json")
    te.record({"agent_id": "a", "task_success": True, "evaluation_score": 0.95}, path)
    te.record({"agent_id": "a", "task_success": True, "evaluation_score": 0.85}, path)
    te.record({"agent_id": "b", "task_success": False, "evaluation_score": 0.2}, path)
    rows = te.agent_summary(path)
    by_id = {r["agent_id"]: r for r in rows}
    assert set(by_id) == {"a", "b"}
    assert by_id["a"]["runs"] == 2
    assert by_id["a"]["success_rate"] == 1.0
    assert by_id["a"]["diagnosis"]["bound"] == "none"
    assert by_id["b"]["diagnosis"]["bound"] == "intelligence"


def test_bottlenecks_counts(tmp_path):
    path = str(tmp_path / "telemetry.json")
    te.record({"agent_id": "a", "tokens_per_task": 16000}, path)
    te.record({"agent_id": "b", "queue_depth": 9}, path)
    view = te.bottlenecks(path)
    assert view["total_runs"] == 2
    assert view["counts"]["efficiency"] == 1
    assert view["counts"]["throughput"] == 1
    assert len(view["agents"]) == 2
    assert [m["key"] for m in view["bounds"]] == te.BOUNDS


def test_meta_shape():
    info = te.meta()
    assert [m["key"] for m in info["bounds"]] == te.BOUNDS
    assert info["retrieval_latency_share"] == 0.5
    assert "success_low" in info["thresholds"]


def test_app_binds_agent_telemetry_as_module_global():
    """Regression: `app` must resolve `agent_telemetry` as a module global.

    The run generator's nested `governance_event()` calls `agent_telemetry.*`.
    A conditionally-executed `import agent_telemetry` *inside* that generator
    made the name a function-local, so with no Agent Lens key the nested
    function raised "cannot access free variable 'agent_telemetry'".
    """
    import app  # noqa: WPS433 (import inside test, by design)
    import agent_telemetry

    assert app.agent_telemetry is agent_telemetry

