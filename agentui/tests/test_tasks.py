"""Tests for the durable task queue (`agentui/task_queue.py`, B-3.2 / B-3.3 / B-3.4).

The Node twin (`agentui-node/test/tasks.test.ts`) asserts the same acceptance
criteria against the shared golden fixture `tests/fixtures/tasks_golden.json`.
"""
import json
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import pytest  # noqa: E402
import task_queue as tq_mod  # noqa: E402
from task_queue import (  # noqa: E402
    DEFAULT_BUDGET,
    DEFAULT_POLICY,
    LEASE_S,
    PRIORITIES,
    STATES,
    TRIGGERS,
    TaskError,
    TaskQueue,
)

GOLDEN_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "tasks_golden.json"
with open(GOLDEN_PATH, "r", encoding="utf-8") as fh:
    GOLDEN = json.load(fh)


def _queue(tmp_path, tenant="bazai"):
    return TaskQueue(path=tmp_path / "tasks.jsonl", tenant=tenant, actor_id="bazeed")


def _replay(q, task_id, ops):
    """Replay a golden op list against the queue (the shared scenario runner)."""
    for op in ops:
        name = op["op"]
        if name == "claim":
            q.claim(task_id, now=op.get("now"))
        elif name == "start":
            q.start(task_id, fencing_token=op.get("fencing_token"))
        elif name == "checkpoint":
            q.checkpoint(task_id, op["checkpoint"])
        elif name == "complete":
            q.complete(task_id, op.get("gate"))
        elif name == "pause":
            q.pause(task_id, reason=op.get("reason"))
        elif name == "resume":
            q.resume(task_id)
        elif name == "fail":
            q.fail(task_id, reason=op.get("reason"))
        elif name == "retry":
            q.retry(task_id, now=op.get("now"))
        else:  # pragma: no cover - guard against a golden typo
            raise AssertionError(f"unknown op: {name}")


# --------------------------------------------------------------------------- #
# Vocabulary (golden fixture)                                                  #
# --------------------------------------------------------------------------- #
def test_vocabulary_matches_golden():
    vocab = GOLDEN["vocab"]
    assert list(STATES) == vocab["states"]
    assert list(TRIGGERS) == vocab["triggers"]
    assert list(PRIORITIES) == vocab["priorities"]
    assert DEFAULT_POLICY == vocab["default_policy"]
    assert DEFAULT_BUDGET == vocab["default_budget"]
    assert LEASE_S == vocab["lease_s"]


def test_tenant_is_required(tmp_path):
    with pytest.raises(TaskError):
        TaskQueue(path=tmp_path / "tasks.jsonl", tenant="")


def test_unknown_trigger_and_priority_are_rejected(tmp_path):
    q = _queue(tmp_path)
    with pytest.raises(TaskError):
        q.enqueue("a", "g", trigger="carrier-pigeon")
    with pytest.raises(TaskError):
        q.enqueue("a", "g", priority="urgent")


# --------------------------------------------------------------------------- #
# Scenarios (golden fixture)                                                   #
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize("scenario", GOLDEN["scenarios"], ids=lambda s: s["name"])
def test_scenarios_match_golden(tmp_path, scenario):
    q = _queue(tmp_path)
    enq = scenario["enqueue"]
    q.enqueue(enq["agent"], enq["goal"], trigger=enq["trigger"],
              priority=enq.get("priority", "medium"), policy=enq.get("policy"),
              task_id=scenario["task_id"])
    _replay(q, scenario["task_id"], scenario["ops"])
    task = q.get(scenario["task_id"])
    expect = scenario["expect"]
    assert task["state"] == expect["state"]
    assert task["attempts"] == expect["attempts"]
    assert task["fencing_token"] == expect["fencing_token"]
    assert [e["state"] for e in task["events"]] == expect["events"]
    for key in ("checkpoint", "gate", "failure_reason"):
        if key in expect:
            assert task[key] == expect[key], key


def test_enqueued_task_has_the_documented_shape(tmp_path):
    q = _queue(tmp_path)
    task = q.enqueue("planner-01", "Summarise this week's incidents", task_id="task_2c9a")
    assert task["schema"] == 1
    assert task["id"] == "task_2c9a"
    assert task["tenant"] == "bazai"
    assert task["trigger"] == "webhook"
    assert task["state"] == "queued"
    assert task["checkpoint"] is None
    assert task["gate"] is None
    assert task["attempts"] == 0
    assert task["policy"] == DEFAULT_POLICY
    assert task["budget"] == DEFAULT_BUDGET
    assert task["events"][0]["state"] == "queued"
    assert task["events"][0]["actor"] == "user:bazeed"


# --------------------------------------------------------------------------- #
# Rejections (invariant I3 + the state machine)                               #
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize("case", GOLDEN["rejections"], ids=lambda c: c["name"])
def test_rejections_match_golden(tmp_path, case):
    q = _queue(tmp_path)
    task = q.enqueue("a", "g")
    with pytest.raises(TaskError) as exc:
        _replay(q, task["id"], case["ops"])
    assert case["error"] in str(exc.value)


def test_done_requires_a_gate(tmp_path):
    q = _queue(tmp_path)
    task = q.enqueue("a", "g")
    q.claim(task["id"])
    q.start(task["id"])
    with pytest.raises(TaskError):
        q.complete(task["id"], None)
    done = q.complete(task["id"], {"decision": "promote"})
    assert done["state"] == "done"
    assert done["gate"] == {"decision": "promote"}


def test_stale_fencing_token_is_rejected(tmp_path):
    q = _queue(tmp_path)
    task = q.enqueue("a", "g")
    q.claim(task["id"])  # fencing_token -> 1
    q.tick(now="2030-01-01T00:00:00Z")  # force a reclaim (lease expired)
    with pytest.raises(TaskError):
        q.start(task["id"], fencing_token=1)  # the first worker's token is stale


# --------------------------------------------------------------------------- #
# Idempotency                                                                  #
# --------------------------------------------------------------------------- #
def test_idempotency_key_prevents_duplicates(tmp_path):
    q = _queue(tmp_path)
    spec = GOLDEN["idempotency"]
    first = q.enqueue("a", "g", idempotency_key=spec["key"], task_id=spec["first_id"])
    second = q.enqueue("a", "g", idempotency_key=spec["key"], task_id=spec["second_id"])
    assert first["id"] == second["id"]
    assert len(q.list()) == spec["count"]


# --------------------------------------------------------------------------- #
# Scheduler + leases (B-3.3)                                                   #
# --------------------------------------------------------------------------- #
def test_tick_claims_in_priority_order(tmp_path):
    q = _queue(tmp_path)
    q.enqueue("a", "low job", priority="low", task_id="task_low")
    q.enqueue("a", "high job", priority="high", task_id="task_high")
    q.enqueue("a", "med job", priority="medium", task_id="task_med")
    claimed = q.tick(now="2026-01-01T00:00:00Z")
    assert [c["id"] for c in claimed] == GOLDEN["tick"]["order"]
    assert all(c["state"] == "claimed" for c in claimed)


def test_tick_reclaims_an_expired_lease(tmp_path):
    q = _queue(tmp_path)
    q.enqueue("a", "long job", task_id="task_lease")
    q.claim("task_lease", now="2026-01-01T00:00:00Z", ttl_s=60)
    again = q.tick(now="2026-01-01T00:05:00Z")
    task = q.get("task_lease")
    lease = GOLDEN["lease"]
    assert [c["id"] for c in again] == lease["reclaimed_then_claimed"]
    assert task["state"] == lease["state"]
    assert task["fencing_token"] == lease["fencing_token"]
    assert [e["state"] for e in task["events"]] == lease["events"]


def test_all_trigger_types_share_one_queue(tmp_path):
    q = _queue(tmp_path)
    for trigger in TRIGGERS:
        q.enqueue("a", "g", trigger=trigger)
    assert {t["trigger"] for t in q.list()} == set(TRIGGERS)
    assert len(q.list(state="queued")) == len(TRIGGERS)


# --------------------------------------------------------------------------- #
# Durability (B-3.4)                                                           #
# --------------------------------------------------------------------------- #
def test_state_survives_a_new_instance(tmp_path):
    q = _queue(tmp_path)
    task = q.enqueue("a", "g", task_id="task_durable")
    q.claim("task_durable")
    q.start("task_durable")
    q.checkpoint("task_durable", {"step": 1, "done": ["intent"]})
    reopened = _queue(tmp_path)  # simulate a process restart
    restored = reopened.get("task_durable")
    assert restored["state"] == "running"
    assert restored["checkpoint"] == {"step": 1, "done": ["intent"]}
    resumed = reopened.resume("task_durable", reference="worker-2")
    assert resumed["state"] == "running"
    assert resumed["resume_reference"] == "worker-2"
    assert resumed["checkpoint"] == {"step": 1, "done": ["intent"]}
    assert [e["state"] for e in resumed["events"]][-1] == "running"


def test_tasks_are_tenant_isolated(tmp_path):
    other = _queue(tmp_path, tenant="globex")
    other.enqueue("a", "g", task_id="task_other")
    assert _queue(tmp_path).get("task_other") is None
    assert _queue(tmp_path).list() == []
