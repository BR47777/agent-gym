"""Parity + gate tests for the Nine-Brain Agent Gym (Python runtime).

Reads the shared golden fixtures in `tests/fixtures/golden.json` and asserts the
Python evaluators / governance logic match them exactly. The Node suite
(`agentui-node/test/parity.test.ts`) reads the same file, so the two runtimes are
guarded against drifting apart.
"""
import json
import sys
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import agent_gym  # noqa: E402
import agent_telemetry  # noqa: E402
import run_history  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "golden.json"

with open(FIXTURES, "r", encoding="utf-8") as fh:
    GOLDEN = json.load(fh)


@pytest.mark.parametrize("case", GOLDEN["code_cases"], ids=lambda c: c["name"])
def test_code_evaluate(case):
    assert agent_gym.code_evaluate(case["state"]) == case["expected"]


@pytest.mark.parametrize("case", GOLDEN["governance_cases"], ids=lambda c: c["name"])
def test_governance_signals(case):
    signals = agent_telemetry.governance_signals(case["code"], case["judge"], case["baseline_score"])
    for key, value in case["expected_signals"].items():
        assert signals[key] == value, f"{key}: {signals[key]!r} != {value!r}"


@pytest.mark.parametrize("case", GOLDEN["governance_cases"], ids=lambda c: c["name"])
def test_promotion_gate(case):
    signals = agent_telemetry.governance_signals(case["code"], case["judge"], case["baseline_score"])
    gate = agent_telemetry.promotion_gate(
        signals["evaluation_score"],
        signals["risk_score"],
        signals["regression_passed"],
        signals["regression_reason"],
    )
    assert gate["decision"] == case["expected_gate"]["decision"]
    assert gate["reasons"] == case["expected_gate"]["reasons"]


def test_run_history_roundtrip(tmp_path):
    path = str(tmp_path / "runs.json")
    assert run_history.load_runs(path) == []
    assert run_history.baseline_score(path) is None

    run_history.record_run({"evaluation_score": 0.8, "decision": "BLOCK"}, path)
    run_history.record_run({"evaluation_score": 0.95, "decision": "PROMOTE"}, path)

    assert run_history.baseline_score(path) == 0.95
    recent = run_history.recent_runs(10, path)
    assert [r["evaluation_score"] for r in recent] == [0.95, 0.8]
    assert recent[0]["id"] and recent[0]["ts"]


def test_run_history_ignores_corrupt_file(tmp_path):
    path = tmp_path / "runs.json"
    path.write_text("{ not json", encoding="utf-8")
    assert run_history.load_runs(str(path)) == []
    assert run_history.baseline_score(str(path)) is None


def test_run_history_metrics(tmp_path):
    path = str(tmp_path / "runs.json")
    assert run_history.metrics(path) == {"runs": 0, "promoted": 0, "blocked": 0,
                                         "avg_score": None, "baseline_score": None}

    run_history.record_run({"evaluation_score": 0.8, "decision": "BLOCK"}, path)
    run_history.record_run({"evaluation_score": 1.0, "decision": "PROMOTE"}, path)

    assert run_history.metrics(path) == {"runs": 2, "promoted": 1, "blocked": 1,
                                         "avg_score": 0.9, "baseline_score": 1.0}
