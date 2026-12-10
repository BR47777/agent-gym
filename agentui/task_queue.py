"""Durable, event-driven task queue (B-3.2 / B-3.3 / B-3.4).

A single append-only JSONL ledger that lets an agent run survive a process crash
and resume from its last checkpoint instead of restarting. Built natively on the
same append + fold discipline as `store.py` — no external orchestrator.

Durability primitives combined here:

* **Durable task state** — every transition appends a new revision; reads fold to
  the last write (last-write-wins), so a crash mid-write can only lose the record
  being written, never the ledger.
* **Idempotency keys** — `enqueue(..., idempotency_key=...)` returns the existing
  task instead of creating a second one, so a redelivered webhook cannot cause a
  duplicate side effect.
* **Task leases** — a claim stamps `lease_expires_at`; `tick` reclaims abandoned
  executions (worker crash) back to `queued`.
* **Fencing tokens** — every claim bumps `fencing_token`; a stale worker holding
  an old token is rejected, so a reclaimed task cannot be executed twice.
* **Checkpoints** — `checkpoint` records the last completed brain step; `resume`
  continues from it.
* **Invariant I3** — a task cannot reach `done` without a non-null `gate` decision.

The Node twin is `agentui-node/src/task_queue.ts` — keep behaviour in sync.
"""
from __future__ import annotations

import json
import os
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

DEFAULT_FILE = "tasks.jsonl"
SCHEMA = 1
STATES = ("queued", "claimed", "running", "done", "paused", "failed", "dead_letter")
TRIGGERS = ("scheduled", "webhook", "agent", "human")
PRIORITIES = ("low", "medium", "high")
PRIORITY_ORDER = {"high": 0, "medium": 1, "low": 2}
DEFAULT_POLICY = {"max_attempts": 3, "backoff_s": 30}
DEFAULT_BUDGET = {"max_tokens": 20000}
LEASE_S = 300
_TS_FMT = "%Y-%m-%dT%H:%M:%SZ"

# Allowed state transitions. `done` is only ever reached through `complete`,
# which refuses to run without a gate (invariant I3).
TRANSITIONS = {
    "queued": ("claimed", "paused", "failed"),
    "claimed": ("running", "queued", "failed"),
    "running": ("done", "paused", "failed"),
    "paused": ("running", "queued"),
    "failed": ("queued", "dead_letter"),
    "done": (),
    "dead_letter": ("queued",),
}


class TaskError(ValueError):
    """Invalid trigger/priority/state, an illegal transition, or a missing gate."""


def _now() -> str:
    return datetime.now(timezone.utc).strftime(_TS_FMT)


def _parse(ts: str | None) -> datetime:
    if not ts:
        return datetime.now(timezone.utc)
    try:
        return datetime.strptime(ts, _TS_FMT).replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.now(timezone.utc)


class TaskQueue:
    """A tenant-scoped, crash-safe task queue on a JSONL ledger."""

    def __init__(self, path: str | Path | None = None, tenant: str | None = None,
                 actor_id: str = "anonymous") -> None:
        resolved = str(tenant or "").strip()
        if not resolved:
            raise TaskError("tenant is required")
        self.tenant = resolved
        self.actor_id = str(actor_id or "anonymous")
        self.path = Path(path or os.environ.get("BAZAI_TASKS_FILE", DEFAULT_FILE))

    @classmethod
    def for_actor(cls, actor: dict, path: str | Path | None = None) -> "TaskQueue":
        actor = actor or {}
        return cls(path=path, tenant=actor.get("tenant"), actor_id=actor.get("actor_id"))

    # -- storage ------------------------------------------------------------ #

    def _rows(self) -> list[dict]:
        if not self.path.exists():
            return []
        rows = []
        for line in self.path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return rows

    def _write(self, task: dict) -> None:
        line = json.dumps(task, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path, "a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()
            os.fsync(fh.fileno())

    def _all(self) -> list[dict]:
        """Every live task (folded, last write wins)."""
        live: dict[str, dict] = {}
        order: list[str] = []
        for row in self._rows():
            tid = row.get("id")
            if tid is None:
                continue
            if tid not in live:
                order.append(tid)
            live[tid] = row
        return [live[tid] for tid in order]

    def _mine(self) -> list[dict]:
        return [t for t in self._all() if t.get("tenant") == self.tenant]

    def get(self, task_id: str) -> dict | None:
        wanted = str(task_id)
        return next((t for t in self._mine() if t["id"] == wanted), None)

    def list(self, *, state: str | None = None) -> list[dict]:
        tasks = self._mine()
        if state is not None:
            tasks = [t for t in tasks if t.get("state") == state]
        return tasks

    def by_idempotency_key(self, key: str) -> dict | None:
        return next((t for t in self._mine() if t.get("idempotency_key") == key), None)

    # -- internals ---------------------------------------------------------- #

    def _event(self, state: str, actor: str, reason: str | None = None) -> dict:
        event = {"ts": _now(), "state": state, "actor": actor}
        if reason:
            event["reason"] = reason
        return event

    def _require(self, task_id: str) -> dict:
        task = self.get(task_id)
        if task is None:
            raise TaskError(f"not found: {task_id}")
        return task

    def _transition(self, task: dict, to_state: str, actor: str, reason: str | None = None,
                    **patch) -> dict:
        current = task.get("state")
        if to_state not in TRANSITIONS.get(current, ()):
            raise TaskError(f"illegal transition: {current} -> {to_state}")
        task["state"] = to_state
        for key, value in patch.items():
            task[key] = value
        task["updated_at"] = _now()
        task["events"] = list(task.get("events", [])) + [self._event(to_state, actor, reason)]
        self._write(task)
        return task

    # -- lifecycle ---------------------------------------------------------- #

    def enqueue(self, agent: str, goal: str, *, trigger: str = "webhook",
                priority: str = "medium", policy: dict | None = None,
                budget: dict | None = None, idempotency_key: str | None = None,
                actor: str | None = None, task_id: str | None = None,
                next_run_at: str | None = None) -> dict:
        """Create a queued task (idempotent on `idempotency_key`)."""
        if trigger not in TRIGGERS:
            raise TaskError(f"unknown trigger: {trigger}")
        if priority not in PRIORITIES:
            raise TaskError(f"unknown priority: {priority}")
        if idempotency_key:
            existing = self.by_idempotency_key(idempotency_key)
            if existing is not None:
                return existing
        actor = actor or f"user:{self.actor_id}"
        now = _now()
        task = {
            "schema": SCHEMA,
            "id": str(task_id or f"task_{uuid.uuid4().hex[:8]}"),
            "tenant": self.tenant,
            "agent": str(agent),
            "trigger": trigger,
            "goal": str(goal),
            "state": "queued",
            "checkpoint": None,
            "attempts": 0,
            "priority": priority,
            "policy": {**DEFAULT_POLICY, **(policy or {})},
            "budget": {**DEFAULT_BUDGET, **(budget or {})},
            "events": [self._event("queued", actor)],
            "gate": None,
            "approval": None,
            "idempotency_key": idempotency_key,
            "lease_expires_at": None,
            "fencing_token": 0,
            "next_run_at": next_run_at,
            "created_at": now,
            "updated_at": now,
        }
        self._write(task)
        return task

    def claim(self, task_id: str, *, actor: str | None = None, ttl_s: int = LEASE_S,
              now: str | None = None) -> dict:
        """queued -> claimed, stamping a lease and bumping the fencing token."""
        task = self._require(task_id)
        actor = actor or f"worker:{self.actor_id}"
        lease = (_parse(now or _now()) + timedelta(seconds=int(ttl_s))).strftime(_TS_FMT)
        return self._transition(task, "claimed", actor, lease_expires_at=lease,
                                fencing_token=int(task.get("fencing_token", 0)) + 1,
                                next_run_at=None)

    def start(self, task_id: str, *, actor: str | None = None, fencing_token: int | None = None) -> dict:
        """claimed -> running. A stale fencing token is rejected (duplicate guard)."""
        task = self._require(task_id)
        if fencing_token is not None and int(fencing_token) != int(task.get("fencing_token", 0)):
            raise TaskError("stale fencing token")
        return self._transition(task, "running", actor or f"worker:{self.actor_id}")

    def checkpoint(self, task_id: str, checkpoint: dict, *, actor: str | None = None) -> dict:
        """Record the last completed brain step so a resume can continue, not restart."""
        task = self._require(task_id)
        task["checkpoint"] = dict(checkpoint or {})
        task["updated_at"] = _now()
        self._write(task)
        return task

    def complete(self, task_id: str, gate: dict, *, actor: str | None = None) -> dict:
        """running -> done. Refuses without a non-null gate (invariant I3)."""
        if not gate:
            raise TaskError("a gate decision is required before done")
        task = self._require(task_id)
        task["gate"] = dict(gate)
        return self._transition(task, "done", actor or f"gate:{self.actor_id}")

    def pause(self, task_id: str, *, reason: str | None = None, actor: str | None = None,
              timeout_s: int | None = None) -> dict:
        """running -> paused, persisting pending approval state (human-in-the-loop)."""
        task = self._require(task_id)
        now = _now()
        approval = {
            "status": "pending",
            "reason": reason,
            "approver": None,
            "requested_at": now,
            "expires_at": (datetime.now(timezone.utc) + timedelta(seconds=int(timeout_s))).strftime(_TS_FMT)
            if timeout_s else None,
        }
        task["approval"] = approval
        return self._transition(task, "paused", actor or f"user:{self.actor_id}", reason)

    def resume(self, task_id: str, *, approver: str | None = None, decision: str = "approved",
               reference: str | None = None, actor: str | None = None) -> dict:
        """paused/claimed/running -> running from the last checkpoint (crash recovery)."""
        task = self._require(task_id)
        state = task.get("state")
        if state == "paused":
            approval = dict(task.get("approval") or {})
            approval.update({"status": decision, "approver": approver, "decided_at": _now()})
            task = self._transition(task, "running", actor or f"user:{self.actor_id}", "approved",
                                    approval=approval)
        elif state in ("claimed", "running"):
            # Interrupted execution: re-enter `running` without repeating work.
            task["state"] = "running"
            task["updated_at"] = _now()
            task["events"] = list(task.get("events", [])) + [
                self._event("running", actor or f"worker:{self.actor_id}", "resumed")
            ]
        else:
            raise TaskError(f"cannot resume from {state}")
        if reference:
            task["resume_reference"] = reference
        self._write(task)
        return task

    def fail(self, task_id: str, *, reason: str | None = None, actor: str | None = None) -> dict:
        """running/claimed -> failed, then -> dead_letter at `max_attempts`."""
        task = self._require(task_id)
        attempts = int(task.get("attempts", 0)) + 1
        max_attempts = int((task.get("policy") or {}).get("max_attempts", DEFAULT_POLICY["max_attempts"]))
        task = self._transition(task, "failed", actor or f"worker:{self.actor_id}", reason,
                                attempts=attempts, failure_reason=reason)
        if attempts >= max_attempts:
            task = self._transition(task, "dead_letter", "scheduler", reason)
        return task

    def retry(self, task_id: str, *, actor: str | None = None, now: str | None = None) -> dict:
        """failed -> queued, honouring the policy backoff before it is due again."""
        task = self._require(task_id)
        backoff = int((task.get("policy") or {}).get("backoff_s", DEFAULT_POLICY["backoff_s"]))
        due = _parse(now or _now()) + timedelta(seconds=backoff)
        task = self._transition(task, "queued", actor or "scheduler", "retry")
        task["next_run_at"] = due.strftime(_TS_FMT) if backoff > 0 else None
        self._write(task)
        return task

    # -- scheduler ---------------------------------------------------------- #

    def _due(self, task: dict, now: str) -> bool:
        nxt = task.get("next_run_at")
        return not nxt or nxt <= now

    def tick(self, *, now: str | None = None, actor: str = "scheduler") -> list[dict]:
        """One scheduler pass: reclaim abandoned leases, then claim due queued tasks."""
        moment = now or _now()
        for task in self._mine():
            if task.get("state") in ("claimed", "running"):
                lease = task.get("lease_expires_at")
                if lease and lease <= moment:
                    task["state"] = "queued"
                    task["lease_expires_at"] = None
                    task["updated_at"] = moment
                    task["events"] = list(task.get("events", [])) + [
                        self._event("queued", actor, "lease_expired")
                    ]
                    self._write(task)
        queued = [t for t in self._mine() if t.get("state") == "queued" and self._due(t, moment)]
        queued.sort(key=lambda t: (PRIORITY_ORDER.get(t.get("priority", "medium"), 1), t.get("created_at", ""), t["id"]))
        claimed = []
        for task in queued:
            claimed.append(self.claim(task["id"], actor=actor, now=moment))
        return claimed


def _path_of(path: str | Path | None) -> Path:
    return Path(path or os.environ.get("BAZAI_TASKS_FILE", DEFAULT_FILE))


def tenants(path: str | Path | None = None) -> list[str]:
    """Every tenant that has at least one task on the ledger."""
    p = _path_of(path)
    if not p.exists():
        return []
    found: list[str] = []
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            tenant = json.loads(line).get("tenant")
        except json.JSONDecodeError:
            continue
        if tenant and tenant not in found:
            found.append(tenant)
    return found


def sweep(path: str | Path | None = None, *, now: str | None = None,
          actor: str = "scheduler") -> dict[str, list[str]]:
    """One scheduler pass across every tenant — the runtime heartbeat (B-3.3)."""
    out: dict[str, list[str]] = {}
    for tenant in tenants(path):
        queue = TaskQueue(path=path, tenant=tenant)
        out[tenant] = [task["id"] for task in queue.tick(now=now, actor=actor)]
    return out
