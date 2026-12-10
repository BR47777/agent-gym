/**
 * Tests for the Node durable task queue (`src/task_queue.ts`, B-3.2 / B-3.3 / B-3.4).
 *
 * Mirrors the Python suite in `agentui/tests/test_tasks.py`, asserted against the
 * shared golden fixture `tests/fixtures/tasks_golden.json`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  DEFAULT_BUDGET,
  DEFAULT_POLICY,
  LEASE_S,
  PRIORITIES,
  STATES,
  TRIGGERS,
  TaskError,
  TaskQueue,
  type Task,
} from "../src/task_queue.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "tasks_golden.json"), "utf-8"),
);

function queue(dir: string, tenant = "bazai"): TaskQueue {
  return new TaskQueue({ path: path.join(dir, "tasks.jsonl"), tenant, actorId: "bazeed" });
}

function tmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), "agym-tasks-"));
}

/** Replay a golden op list against the queue (the shared scenario runner). */
function replay(q: TaskQueue, taskId: string, ops: Record<string, unknown>[]): void {
  for (const op of ops) {
    const name = op.op as string;
    if (name === "claim") q.claim(taskId, { now: op.now as string | undefined });
    else if (name === "start") q.start(taskId, { fencingToken: op.fencing_token as number | undefined });
    else if (name === "checkpoint") q.checkpoint(taskId, op.checkpoint as Record<string, unknown>);
    else if (name === "complete") q.complete(taskId, op.gate as Record<string, unknown> | null);
    else if (name === "pause") q.pause(taskId, { reason: op.reason as string | undefined });
    else if (name === "resume") q.resume(taskId);
    else if (name === "fail") q.fail(taskId, { reason: op.reason as string | undefined });
    else if (name === "retry") q.retry(taskId, { now: op.now as string | undefined });
    else throw new Error(`unknown op: ${name}`);
  }
}

function eventStates(task: Task): string[] {
  return task.events.map((e) => e.state);
}

// --------------------------------------------------------------------------- //
// Vocabulary (golden fixture)                                                  //
// --------------------------------------------------------------------------- //
test("tasks: vocabulary matches the golden fixture", () => {
  assert.deepEqual([...STATES], GOLDEN.vocab.states);
  assert.deepEqual([...TRIGGERS], GOLDEN.vocab.triggers);
  assert.deepEqual([...PRIORITIES], GOLDEN.vocab.priorities);
  assert.deepEqual(DEFAULT_POLICY, GOLDEN.vocab.default_policy);
  assert.deepEqual(DEFAULT_BUDGET, GOLDEN.vocab.default_budget);
  assert.equal(LEASE_S, GOLDEN.vocab.lease_s);
});

test("tasks: tenant is required", () => {
  assert.throws(() => new TaskQueue({ path: path.join(tmpDir(), "tasks.jsonl"), tenant: "" }), TaskError);
});

test("tasks: unknown trigger and priority are rejected", () => {
  const q = queue(tmpDir());
  assert.throws(() => q.enqueue("a", "g", { trigger: "carrier-pigeon" }), TaskError);
  assert.throws(() => q.enqueue("a", "g", { priority: "urgent" }), TaskError);
});

// --------------------------------------------------------------------------- //
// Scenarios (golden fixture)                                                   //
// --------------------------------------------------------------------------- //
for (const sc of GOLDEN.scenarios) {
  test(`tasks: scenario ${sc.name} matches the golden fixture`, () => {
    const q = queue(tmpDir());
    const enq = sc.enqueue;
    q.enqueue(enq.agent, enq.goal, {
      trigger: enq.trigger,
      priority: enq.priority ?? "medium",
      policy: enq.policy ?? null,
      taskId: sc.task_id,
    });
    replay(q, sc.task_id, sc.ops);
    const task = q.get(sc.task_id)!;
    const expect = sc.expect;
    assert.equal(task.state, expect.state);
    assert.equal(task.attempts, expect.attempts);
    assert.equal(task.fencing_token, expect.fencing_token);
    assert.deepEqual(eventStates(task), expect.events);
    for (const key of ["checkpoint", "gate", "failure_reason"]) {
      if (key in expect) assert.deepEqual((task as never as Record<string, unknown>)[key], expect[key]);
    }
  });
}

test("tasks: an enqueued task has the documented shape", () => {
  const task = queue(tmpDir()).enqueue("planner-01", "Summarise this week's incidents", { taskId: "task_2c9a" });
  assert.equal(task.schema, 1);
  assert.equal(task.id, "task_2c9a");
  assert.equal(task.tenant, "bazai");
  assert.equal(task.trigger, "webhook");
  assert.equal(task.state, "queued");
  assert.equal(task.checkpoint, null);
  assert.equal(task.gate, null);
  assert.equal(task.attempts, 0);
  assert.deepEqual(task.policy, DEFAULT_POLICY);
  assert.deepEqual(task.budget, DEFAULT_BUDGET);
  assert.equal(task.events[0].state, "queued");
  assert.equal(task.events[0].actor, "user:bazeed");
});

// --------------------------------------------------------------------------- //
// Rejections (invariant I3 + the state machine)                                //
// --------------------------------------------------------------------------- //
for (const c of GOLDEN.rejections) {
  test(`tasks: rejection ${c.name} matches the golden fixture`, () => {
    const q = queue(tmpDir());
    const task = q.enqueue("a", "g");
    assert.throws(
      () => replay(q, task.id, c.ops),
      (err: unknown) => err instanceof TaskError && String((err as Error).message).includes(c.error),
    );
  });
}

test("tasks: done requires a gate", () => {
  const q = queue(tmpDir());
  const task = q.enqueue("a", "g");
  q.claim(task.id);
  q.start(task.id);
  assert.throws(() => q.complete(task.id, null), TaskError);
  const done = q.complete(task.id, { decision: "promote" });
  assert.equal(done.state, "done");
  assert.deepEqual(done.gate, { decision: "promote" });
});

test("tasks: a stale fencing token is rejected", () => {
  const q = queue(tmpDir());
  const task = q.enqueue("a", "g");
  q.claim(task.id); // fencing_token -> 1
  q.tick({ now: "2030-01-01T00:00:00Z" }); // force a reclaim (lease expired)
  assert.throws(() => q.start(task.id, { fencingToken: 1 }), TaskError);
});

// --------------------------------------------------------------------------- //
// Idempotency                                                                  //
// --------------------------------------------------------------------------- //
test("tasks: an idempotency key prevents duplicates", () => {
  const q = queue(tmpDir());
  const spec = GOLDEN.idempotency;
  const first = q.enqueue("a", "g", { idempotencyKey: spec.key, taskId: spec.first_id });
  const second = q.enqueue("a", "g", { idempotencyKey: spec.key, taskId: spec.second_id });
  assert.equal(first.id, second.id);
  assert.equal(q.list().length, spec.count);
});

// --------------------------------------------------------------------------- //
// Scheduler + leases (B-3.3)                                                    //
// --------------------------------------------------------------------------- //
test("tasks: tick claims in priority order", () => {
  const q = queue(tmpDir());
  q.enqueue("a", "low job", { priority: "low", taskId: "task_low" });
  q.enqueue("a", "high job", { priority: "high", taskId: "task_high" });
  q.enqueue("a", "med job", { priority: "medium", taskId: "task_med" });
  const claimed = q.tick({ now: "2026-01-01T00:00:00Z" });
  assert.deepEqual(claimed.map((c) => c.id), GOLDEN.tick.order);
  assert.ok(claimed.every((c) => c.state === "claimed"));
});

test("tasks: tick reclaims an expired lease", () => {
  const q = queue(tmpDir());
  q.enqueue("a", "long job", { taskId: "task_lease" });
  q.claim("task_lease", { now: "2026-01-01T00:00:00Z", ttlS: 60 });
  const again = q.tick({ now: "2026-01-01T00:05:00Z" });
  const task = q.get("task_lease")!;
  const lease = GOLDEN.lease;
  assert.deepEqual(again.map((c) => c.id), lease.reclaimed_then_claimed);
  assert.equal(task.state, lease.state);
  assert.equal(task.fencing_token, lease.fencing_token);
  assert.deepEqual(eventStates(task), lease.events);
});

test("tasks: all trigger types share one queue", () => {
  const q = queue(tmpDir());
  for (const trigger of TRIGGERS) q.enqueue("a", "g", { trigger });
  assert.deepEqual(new Set(q.list().map((t) => t.trigger)), new Set(TRIGGERS));
  assert.equal(q.list({ state: "queued" }).length, TRIGGERS.length);
});

// --------------------------------------------------------------------------- //
// Durability (B-3.4)                                                           //
// --------------------------------------------------------------------------- //
test("tasks: state survives a new instance", () => {
  const dir = tmpDir();
  const q = queue(dir);
  q.enqueue("a", "g", { taskId: "task_durable" });
  q.claim("task_durable");
  q.start("task_durable");
  q.checkpoint("task_durable", { step: 1, done: ["intent"] });
  const reopened = queue(dir); // simulate a process restart
  const restored = reopened.get("task_durable")!;
  assert.equal(restored.state, "running");
  assert.deepEqual(restored.checkpoint, { step: 1, done: ["intent"] });
  const resumed = reopened.resume("task_durable", { reference: "worker-2" });
  assert.equal(resumed.state, "running");
  assert.equal(resumed.resume_reference, "worker-2");
  assert.deepEqual(resumed.checkpoint, { step: 1, done: ["intent"] });
  assert.equal(eventStates(resumed).at(-1), "running");
});

test("tasks: tasks are tenant isolated", () => {
  const dir = tmpDir();
  queue(dir, "globex").enqueue("a", "g", { taskId: "task_other" });
  assert.equal(queue(dir).get("task_other"), null);
  assert.deepEqual(queue(dir).list(), []);
});
