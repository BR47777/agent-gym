"""ADK orchestration tests for the nine-brain pipeline (Python runtime).

Stubs the brain LLM so the ADK agent tree (`SequentialAgent` + `LoopAgent`)
runs offline, then asserts the loop's termination behaviour: a pass escalates
the `LoopAgent` after one round, a plateau stops it after two, an ever-improving
failure runs to the round ceiling, and a brain failure surfaces (rather than
being swallowed at ADK's worker-thread boundary).
"""
import json
import sys
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import agent_gym  # noqa: E402

FIRST_ROUND = ["intent_brain", "planning_brain", "reasoning_brain", "knowledge_brain",
               "tool_action_brain", "execution_brain", "critic_brain", "judge_brain",
               "evolution_brain"]


class _Resp:
    def __init__(self, content):
        self.content = content


class _FakeLLM:
    """Canned JSON per brain; `scores` is consumed one value per Judge call."""

    scores = [0.95]

    def __init__(self, *a, **k):
        self._scores = list(_FakeLLM.scores)
        self._i = 0

    def bind(self, **k):
        return self

    def invoke(self, messages, config=None):
        system = messages[0].content if messages else ""
        if "Intent Brain" in system:
            return _Resp(json.dumps({"objective": "find data-quality risk",
                                     "constraints": ["cite order_id"], "ambiguities": []}))
        if "Planning Brain" in system:
            return _Resp(json.dumps({"plan": ["load data", "check duplicates", "report"]}))
        if "Reasoning Brain" in system:
            return _Resp(json.dumps({"candidate_findings": ["A004 duplicate order_id"],
                                     "selected_hypothesis": "A004 is a duplicate order_id"}))
        if "Execution Brain" in system:
            return _Resp(json.dumps({"conclusion": "A004 is duplicated; A003 amount missing.",
                                     "risks": [{"finding": "duplicate order_id",
                                                "severity": "high", "evidence": "A004"}],
                                     "remediation": "de-duplicate A004"}))
        if "Critic Brain" in system:
            return _Resp(json.dumps({"objections": [], "passed": True}))
        if "Judge Brain" in system:
            score = self._scores[min(self._i, len(self._scores) - 1)]
            self._i += 1
            return _Resp(json.dumps({"criteria": [{"criterion": "issue", "score": score,
                                                   "reason": "stub"}], "overall": score}))
        return _Resp("{}")


def _run(monkeypatch, scores):
    _FakeLLM.scores = scores
    monkeypatch.setattr(agent_gym, "ChatOpenAI", _FakeLLM)
    events = list(agent_gym.run_pipeline(
        keys={"openai_api_key": "test"}, model="gpt-4o-mini", rounds=3))
    nodes = [e["node"] for e in events if e.get("type") == "node"]
    rounds = [e for e in events if e.get("type") == "round"]
    final = next(e for e in events if e.get("type") == "final")
    return nodes, rounds, final


def test_pass_escalates_after_one_round(monkeypatch):
    nodes, rounds, final = _run(monkeypatch, [0.95])
    assert nodes[:9] == FIRST_ROUND
    assert final["status"] == "passed" and final["score"] == 0.95
    assert len(rounds) == 1


def test_plateau_stops_after_two_rounds(monkeypatch):
    nodes, rounds, final = _run(monkeypatch, [0.5])
    assert final["status"] == "failed"
    assert len(rounds) == 2
    assert len(nodes) == len(FIRST_ROUND) + 7  # two full loops


def test_improving_failure_runs_to_round_ceiling(monkeypatch):
    nodes, rounds, final = _run(monkeypatch, [0.5, 0.6, 0.7])
    assert final["status"] == "failed"
    assert len(rounds) == 3
    assert len(nodes) == len(FIRST_ROUND) + 7 + 7


def test_brain_failure_surfaces(monkeypatch):
    class _BoomLLM(_FakeLLM):
        def invoke(self, messages, config=None):
            raise RuntimeError("boom: model unavailable")

    monkeypatch.setattr(agent_gym, "ChatOpenAI", _BoomLLM)
    with pytest.raises(RuntimeError, match="boom: model unavailable"):
        list(agent_gym.run_pipeline(
            keys={"openai_api_key": "test"}, model="gpt-4o-mini", rounds=1))


# --- optimization helpers: pre-stop verification / dependency graph / memory --

def _clean_state():
    return {
        "execution": {"result": "A004 is duplicated and A003 has a missing amount."},
        "critic": {"passed": True, "objections": []},
    }


def test_verify_passes_a_grounded_run():
    result = agent_gym._verify(_clean_state())
    assert result["passed"] is True
    assert result["reasons"] == []


def test_verify_flags_fabricated_ids():
    state = _clean_state()
    state["execution"]["result"] = "A004 is duplicated and A999 is suspect."
    result = agent_gym._verify(state)
    assert result["passed"] is False
    assert "no_fabricated_ids" in result["reasons"]


def test_verify_flags_missing_citation():
    state = _clean_state()
    state["execution"]["result"] = "The dataset has duplicate rows and missing values."
    result = agent_gym._verify(state)
    assert result["passed"] is False
    assert "citation_present" in result["reasons"]


def test_root_cause_attributes_failed_checks_to_brains():
    verification = {"passed": False, "reasons": ["no_fabricated_ids", "result_present"]}
    owners = agent_gym._root_cause(verification)
    assert "reasoning_brain" in owners and "execution_brain" in owners


def test_compact_memory_folds_overflow_into_a_digest():
    state = {"iteration": 0, "critic": {"objections": []}, "next_tasks": [],
             "memory": {"records": [], "digest": ""}}
    for i in range(agent_gym.MEMORY_WINDOW + 2):
        state["iteration"] = i
        state["memory"] = agent_gym._compact_memory(state, 0.5, False)
    memory = state["memory"]
    assert len(memory["records"]) == agent_gym.MEMORY_WINDOW
    assert "r1:failed@0.5" in memory["digest"]
