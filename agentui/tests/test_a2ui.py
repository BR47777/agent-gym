"""A2UI emission tests for the nine-brain pipeline (Python runtime).

Guards the generative-UI contract:

* the pipeline emits an `a2ui` frame carrying A2UI v0.9 messages;
* those messages validate against the official `a2ui-core` schema models;
* the component tree is well-formed (one `root`, every referenced id defined);
* the evaluator / governance frames fill in the judge + promotion-gate values;
* the emitted JSON matches the shared golden fixture the Node suite also reads,
  so the two runtimes cannot drift apart.
"""
import json
import sys
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import a2ui_ui  # noqa: E402
import agent_gym  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "a2ui_golden.json"


class _Resp:
    def __init__(self, content):
        self.content = content


class _FakeLLM:
    """Offline brain LLM: canned JSON per brain, one high score for the judge."""

    def __init__(self, *a, **k):
        pass

    def bind(self, **k):
        return self

    def invoke(self, messages, config=None):
        system = messages[0].content if messages else ""
        if "Intent Brain" in system:
            return _Resp(json.dumps({"objective": "find data-quality risk",
                                     "constraints": ["cite order_id"], "ambiguities": []}))
        if "Planning Brain" in system:
            return _Resp(json.dumps({"plan": ["load data", "check duplicates"]}))
        if "Reasoning Brain" in system:
            return _Resp(json.dumps({"candidate_findings": ["A004 duplicate order_id"],
                                     "selected_hypothesis": "A004 is a duplicate"}))
        if "Execution Brain" in system:
            return _Resp(json.dumps({"conclusion": "A004 duplicated; A003 amount missing.",
                                     "risks": [], "remediation": "de-duplicate A004"}))
        if "Critic Brain" in system:
            return _Resp(json.dumps({"objections": [], "passed": True}))
        if "Judge Brain" in system:
            return _Resp(json.dumps({"criteria": [], "overall": 0.95}))
        return _Resp("{}")


def _validate(messages):
    """Assert every message validates against the official A2UI v0.9 models."""
    from a2ui.core.schema.v0_9 import server_to_client as s

    for message in messages:
        if "createSurface" in message:
            s.CreateSurfaceMessage.model_validate(message)
        elif "updateComponents" in message:
            s.UpdateComponentsMessage.model_validate(message)
        elif "updateDataModel" in message:
            s.UpdateDataModelMessage.model_validate(message)
        else:
            raise AssertionError(f"unknown A2UI message: {message}")


def _find(messages, key):
    return next(m for m in messages if key in m)


def test_messages_validate_against_official_schema():
    messages = a2ui_ui.build_run_messages(
        {"goal": "g", "status": "passed", "evaluation": {"score": 0.9},
         "execution": {"result": "answer"}, "critic": {"objections": ["x"]}}, [])
    _validate(messages)


def test_surface_and_catalog_and_tree_shape():
    messages = a2ui_ui.build_run_messages(
        {"goal": "g", "status": "passed", "execution": {"result": "answer"}}, [])
    create = _find(messages, "createSurface")["createSurface"]
    assert create["surfaceId"] == a2ui_ui.SURFACE_ID
    assert create["catalogId"] == "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json"

    components = _find(messages, "updateComponents")["updateComponents"]["components"]
    by_id = {c["id"]: c for c in components}
    assert "root" in by_id
    referenced = set()
    for node in components:
        if isinstance(node.get("children"), list):
            referenced.update(node["children"])
        if node.get("child"):
            referenced.add(node["child"])
    assert referenced <= set(by_id), f"dangling child refs: {referenced - set(by_id)}"
    # Children are defined before the parents that reference them.
    order = [c["id"] for c in components]
    assert order[-1] == "root"
    for i, node in enumerate(components):
        for child in (node.get("children") or []) + ([node["child"]] if node.get("child") else []):
            assert order.index(child) < i


def test_data_model_binds_run_values():
    messages = a2ui_ui.build_run_messages(
        {"goal": "goal-text", "status": "passed", "evaluation": {"score": 0.9},
         "execution": {"result": "the-answer"}}, [])
    data = _find(messages, "updateDataModel")["updateDataModel"]
    assert data["path"] == "/"
    assert data["value"]["goal"] == "goal-text"
    assert data["value"]["answer"] == "the-answer"
    assert data["value"]["statusText"] == "Status: passed"
    assert data["value"]["scoreText"] == "Score: 0.9"


def test_governance_messages_validate_and_fill_the_cards():
    messages = a2ui_ui.build_governance_messages(
        {"citation_present": 1.0}, {"overall": 5, "failure_type": "none", "reason": "clean"},
        {"decision": "PROMOTE", "reasons": []})
    _validate(messages)
    paths = [m["updateDataModel"]["path"] for m in messages]
    assert paths == ["/judgeScoreText", "/judgeReason", "/govDecision", "/govReasons"]
    text = {m["updateDataModel"]["path"]: m["updateDataModel"]["value"] for m in messages}
    assert "PROMOTE" in text["/govDecision"]
    assert text["/govReasons"] == "No blocking reasons."


def test_pipeline_emits_an_a2ui_frame(monkeypatch):
    monkeypatch.setattr(agent_gym, "ChatOpenAI", _FakeLLM)
    events = list(agent_gym.run_pipeline(
        keys={"openai_api_key": "test"}, model="gpt-4o-mini", rounds=1))
    a2ui = [e for e in events if e.get("type") == "a2ui"]
    assert len(a2ui) == 1
    assert a2ui[0]["surface_id"] == a2ui_ui.SURFACE_ID
    _validate(a2ui[0]["messages"])
    # The A2UI frame follows the final frame.
    assert events.index(a2ui[0]) == max(i for i, e in enumerate(events) if e.get("type") == "final") + 1


@pytest.mark.skipif(not FIXTURES.exists(), reason="no A2UI golden fixture")
def test_matches_shared_golden_fixture():
    golden = json.loads(FIXTURES.read_text(encoding="utf-8"))
    messages = a2ui_ui.build_run_messages(golden["state"], golden["history"])
    assert messages == golden["messages"]
