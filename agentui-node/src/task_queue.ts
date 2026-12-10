/**
 * Durable, event-driven task queue (B-3.2 / B-3.3 / B-3.4) — Node twin of
 * `agentui/task_queue.py`. Keep behaviour in sync.
 *
 * A single append-only JSONL ledger that lets an agent run survive a process crash
 * and resume from its last checkpoint instead of restarting. Built natively on the
 * same append + fold discipline as `store.ts` — no external orchestrator.
 *
 * Durability primitives combined here:
 *
 * - **Durable task state** — every transition appends a new revision; reads fold to
 *   the last write (last-write-wins), so a crash mid-write can only lose the record
 *   being written, never the ledger.
 * - **Idempotency keys** — `enqueue(..., { idempotencyKey })` returns the existing
 *   task instead of creating a second one, so a redelivered webhook cannot cause a
 *   duplicate side effect.
 * - **Task leases** — a claim stamps `lease_expires_at`; `tick` reclaims abandoned
 *   executions (worker crash) back to `queued`.
 * - **Fencing tokens** — every claim bumps `fencing_token`; a stale worker holding
 *   an old token is rejected, so a reclaimed task cannot be executed twice.
 * - **Checkpoints** — `checkpoint` records the last completed brain step; `resume`
 *   continues from it.
 * - **Invariant I3** — a task cannot reach `done` without a non-null `gate` decision.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const DEFAULT_FILE = "tasks.jsonl";
export const SCHEMA = 1;
export const STATES = ["queued", "claimed", "running", "done", "paused", "failed", "dead_letter"] as const;
export const TRIGGERS = ["scheduled", "webhook", "agent", "human"] as const;
export const PRIORITIES = ["low", "medium", "high"] as const;
export const PRIORITY_ORDER: Record<string, number> = { high: 0, medium: 1, low: 2 };
export const DEFAULT_POLICY = { max_attempts: 3, backoff_s: 30 };
export const DEFAULT_BUDGET = { max_tokens: 20000 };
export const LEASE_S = 300;

/** Allowed state transitions. `done` is only ever reached through `complete`,
 *  which refuses to run without a gate (invariant I3). */
export const TRANSITIONS: Record<string, readonly string[]> = {
  queued: ["claimed", "paused", "failed"],
  claimed: ["running", "queued", "failed"],
  running: ["done", "paused", "failed"],
  paused: ["running", "queued"],
  failed: ["queued", "dead_letter"],
  done: [],
  dead_letter: ["queued"],
};

/** Invalid trigger/priority/state, an illegal transition, or a missing gate. */
export class TaskError extends Error {}

export interface Task {
  schema: number;
  id: string;
  tenant: string;
  agent: string;
  trigger: string;
  goal: string;
  state: string;
  checkpoint: Record<string, unknown> | null;
  attempts: number;
  priority: string;
  policy: Record<string, number>;
  budget: Record<string, number>;
  events: { ts: string; state: string; actor: string; reason?: string }[];
  gate: Record<string, unknown> | null;
  approval: Record<string, unknown> | null;
  idempotency_key: string | null;
  lease_expires_at: string | null;
  fencing_token: number;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
  failure_reason?: string | null;
  resume_reference?: string;
}

export interface EnqueueOptions {
  trigger?: string;
  priority?: string;
  policy?: Record<string, number> | null;
  budget?: Record<string, number> | null;
  idempotencyKey?: string | null;
  actor?: string | null;
  taskId?: string | null;
  nextRunAt?: string | null;
}

function now(): string {
  return new Date().toISOString().slice(0, 19) + "Z";
}

function plus(ts: string | null | undefined, seconds: number): string {
  const base = ts ? new Date(ts).getTime() : Date.now();
  return new Date(base + seconds * 1000).toISOString().slice(0, 19) + "Z";
}

/** A tenant-scoped, crash-safe task queue on a JSONL ledger. */
export class TaskQueue {
  tenant: string;
  actorId: string;
  filePath: string;

  constructor(opts: { path?: string; tenant?: string; actorId?: string } = {}) {
    const resolved = String(opts.tenant ?? "").trim();
    if (!resolved) throw new TaskError("tenant is required");
    this.tenant = resolved;
    this.actorId = String(opts.actorId ?? "anonymous");
    this.filePath = String(opts.path || process.env.BAZAI_TASKS_FILE || DEFAULT_FILE);
  }

  static forActor(actor: { tenant?: string; actor_id?: string } | null, filePath?: string): TaskQueue {
    const a = actor ?? {};
    return new TaskQueue({ path: filePath, tenant: a.tenant, actorId: a.actor_id });
  }

  // -- storage ------------------------------------------------------------- //

  private rows(): Task[] {
    if (!fs.existsSync(this.filePath)) return [];
    const out: Task[] = [];
    for (const line of fs.readFileSync(this.filePath, "utf-8").split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      try {
        out.push(JSON.parse(text));
      } catch {
        continue;
      }
    }
    return out;
  }

  private write(task: Task): void {
    const line = JSON.stringify(task) + "\n";
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.appendFileSync(this.filePath, line, "utf-8");
  }

  /** Every live task (folded, last write wins). */
  private all(): Task[] {
    const live = new Map<string, Task>();
    const order: string[] = [];
    for (const row of this.rows()) {
      const id = row?.id;
      if (id === undefined || id === null) continue;
      if (!live.has(id)) order.push(id);
      live.set(id, row);
    }
    return order.map((id) => live.get(id)!);
  }

  private mine(): Task[] {
    return this.all().filter((t) => t.tenant === this.tenant);
  }

  get(taskId: string): Task | null {
    const wanted = String(taskId);
    return this.mine().find((t) => t.id === wanted) ?? null;
  }

  list(opts: { state?: string | null } = {}): Task[] {
    const tasks = this.mine();
    return opts.state != null ? tasks.filter((t) => t.state === opts.state) : tasks;
  }

  byIdempotencyKey(key: string): Task | null {
    return this.mine().find((t) => t.idempotency_key === key) ?? null;
  }

  // -- internals ----------------------------------------------------------- //

  private event(state: string, actor: string, reason?: string | null): Task["events"][number] {
    const e: Task["events"][number] = { ts: now(), state, actor };
    if (reason) e.reason = reason;
    return e;
  }

  private require(taskId: string): Task {
    const task = this.get(taskId);
    if (task === null) throw new TaskError(`not found: ${taskId}`);
    return task;
  }

  private transition(task: Task, toState: string, actor: string, reason?: string | null,
                     patch: Partial<Task> = {}): Task {
    const current = task.state;
    if (!(TRANSITIONS[current] ?? []).includes(toState)) {
      throw new TaskError(`illegal transition: ${current} -> ${toState}`);
    }
    task.state = toState;
    Object.assign(task, patch);
    task.updated_at = now();
    task.events = [...(task.events ?? []), this.event(toState, actor, reason)];
    this.write(task);
    return task;
  }

  // -- lifecycle ----------------------------------------------------------- //

  /** Create a queued task (idempotent on `idempotencyKey`). */
  enqueue(agent: string, goal: string, opts: EnqueueOptions = {}): Task {
    const trigger = opts.trigger ?? "webhook";
    const priority = opts.priority ?? "medium";
    if (!TRIGGERS.includes(trigger as never)) throw new TaskError(`unknown trigger: ${trigger}`);
    if (!PRIORITIES.includes(priority as never)) throw new TaskError(`unknown priority: ${priority}`);
    if (opts.idempotencyKey) {
      const existing = this.byIdempotencyKey(opts.idempotencyKey);
      if (existing) return existing;
    }
    const actor = opts.actor ?? `user:${this.actorId}`;
    const ts = now();
    const task: Task = {
      schema: SCHEMA,
      id: String(opts.taskId ?? `task_${crypto.randomBytes(4).toString("hex")}`),
      tenant: this.tenant,
      agent: String(agent),
      trigger,
      goal: String(goal),
      state: "queued",
      checkpoint: null,
      attempts: 0,
      priority,
      policy: { ...DEFAULT_POLICY, ...(opts.policy ?? {}) },
      budget: { ...DEFAULT_BUDGET, ...(opts.budget ?? {}) },
      events: [this.event("queued", actor)],
      gate: null,
      approval: null,
      idempotency_key: opts.idempotencyKey ?? null,
      lease_expires_at: null,
      fencing_token: 0,
      next_run_at: opts.nextRunAt ?? null,
      created_at: ts,
      updated_at: ts,
    };
    this.write(task);
    return task;
  }

  /** queued -> claimed, stamping a lease and bumping the fencing token. */
  claim(taskId: string, opts: { actor?: string; ttlS?: number; now?: string } = {}): Task {
    const task = this.require(taskId);
    const actor = opts.actor ?? `worker:${this.actorId}`;
    const lease = plus(opts.now ?? now(), opts.ttlS ?? LEASE_S);
    return this.transition(task, "claimed", actor, null, {
      lease_expires_at: lease,
      fencing_token: (task.fencing_token ?? 0) + 1,
      next_run_at: null,
    });
  }

  /** claimed -> running. A stale fencing token is rejected (duplicate guard). */
  start(taskId: string, opts: { actor?: string; fencingToken?: number } = {}): Task {
    const task = this.require(taskId);
    if (opts.fencingToken !== undefined && Number(opts.fencingToken) !== Number(task.fencing_token ?? 0)) {
      throw new TaskError("stale fencing token");
    }
    return this.transition(task, "running", opts.actor ?? `worker:${this.actorId}`);
  }

  /** Record the last completed brain step so a resume can continue, not restart. */
  checkpoint(taskId: string, checkpoint: Record<string, unknown>): Task {
    const task = this.require(taskId);
    task.checkpoint = { ...(checkpoint ?? {}) };
    task.updated_at = now();
    this.write(task);
    return task;
  }

  /** running -> done. Refuses without a non-null gate (invariant I3). */
  complete(taskId: string, gate: Record<string, unknown> | null | undefined,
           opts: { actor?: string } = {}): Task {
    if (!gate) throw new TaskError("a gate decision is required before done");
    const task = this.require(taskId);
    task.gate = { ...gate };
    return this.transition(task, "done", opts.actor ?? `gate:${this.actorId}`);
  }

  /** running -> paused, persisting pending approval state (human-in-the-loop). */
  pause(taskId: string, opts: { reason?: string; actor?: string; timeoutS?: number } = {}): Task {
    const task = this.require(taskId);
    const ts = now();
    task.approval = {
      status: "pending",
      reason: opts.reason ?? null,
      approver: null,
      requested_at: ts,
      expires_at: opts.timeoutS ? plus(ts, opts.timeoutS) : null,
    };
    return this.transition(task, "paused", opts.actor ?? `user:${this.actorId}`, opts.reason ?? null);
  }

  /** paused/claimed/running -> running from the last checkpoint (crash recovery). */
  resume(taskId: string, opts: { approver?: string; decision?: string; reference?: string; actor?: string } = {}): Task {
    const task = this.require(taskId);
    const state = task.state;
    if (state === "paused") {
      const approval = { ...(task.approval ?? {}) } as Record<string, unknown>;
      approval.status = opts.decision ?? "approved";
      approval.approver = opts.approver ?? null;
      approval.decided_at = now();
      this.transition(task, "running", opts.actor ?? `user:${this.actorId}`, "approved", { approval } as Partial<Task>);
    } else if (state === "claimed" || state === "running") {
      // Interrupted execution: re-enter `running` without repeating work.
      task.state = "running";
      task.updated_at = now();
      task.events = [...(task.events ?? []), this.event("running", opts.actor ?? `worker:${this.actorId}`, "resumed")];
    } else {
      throw new TaskError(`cannot resume from ${state}`);
    }
    if (opts.reference) task.resume_reference = opts.reference;
    this.write(task);
    return task;
  }

  /** running/claimed -> failed, then -> dead_letter at `max_attempts`. */
  fail(taskId: string, opts: { reason?: string; actor?: string } = {}): Task {
    const task = this.require(taskId);
    const attempts = (task.attempts ?? 0) + 1;
    const maxAttempts = Number(task.policy?.max_attempts ?? DEFAULT_POLICY.max_attempts);
    this.transition(task, "failed", opts.actor ?? `worker:${this.actorId}`, opts.reason ?? null,
                    { attempts, failure_reason: opts.reason ?? null } as Partial<Task>);
    if (attempts >= maxAttempts) {
      this.transition(task, "dead_letter", "scheduler", opts.reason ?? null);
    }
    return task;
  }

  /** failed -> queued, honouring the policy backoff before it is due again. */
  retry(taskId: string, opts: { actor?: string; now?: string } = {}): Task {
    const task = this.require(taskId);
    const backoff = Number(task.policy?.backoff_s ?? DEFAULT_POLICY.backoff_s);
    const due = plus(opts.now ?? now(), backoff);
    this.transition(task, "queued", opts.actor ?? "scheduler", "retry");
    task.next_run_at = backoff > 0 ? due : null;
    this.write(task);
    return task;
  }

  // -- scheduler ----------------------------------------------------------- //

  private due(task: Task, moment: string): boolean {
    const next = task.next_run_at;
    return !next || next <= moment;
  }

  /** One scheduler pass: reclaim abandoned leases, then claim due queued tasks. */
  tick(opts: { now?: string; actor?: string } = {}): Task[] {
    const moment = opts.now ?? now();
    const actor = opts.actor ?? "scheduler";
    for (const task of this.mine()) {
      if (task.state === "claimed" || task.state === "running") {
        const lease = task.lease_expires_at;
        if (lease && lease <= moment) {
          task.state = "queued";
          task.lease_expires_at = null;
          task.updated_at = moment;
          task.events = [...(task.events ?? []), this.event("queued", actor, "lease_expired")];
          this.write(task);
        }
      }
    }
    const queued = this.mine().filter((t) => t.state === "queued" && this.due(t, moment));
    queued.sort((a, b) => {
      const pa = PRIORITY_ORDER[a.priority] ?? 1;
      const pb = PRIORITY_ORDER[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return queued.map((t) => this.claim(t.id, { actor, now: moment }));
  }
}

function pathOf(filePath?: string): string {
  return String(filePath || process.env.BAZAI_TASKS_FILE || DEFAULT_FILE);
}

/** Every tenant that has at least one task on the ledger. */
export function tenants(filePath?: string): string[] {
  const p = pathOf(filePath);
  if (!fs.existsSync(p)) return [];
  const found: string[] = [];
  for (const line of fs.readFileSync(p, "utf-8").split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    let tenant: string | undefined;
    try {
      tenant = JSON.parse(text)?.tenant;
    } catch {
      continue;
    }
    if (tenant && !found.includes(tenant)) found.push(tenant);
  }
  return found;
}

/** One scheduler pass across every tenant — the runtime heartbeat (B-3.3). */
export function sweep(filePath?: string, opts: { now?: string; actor?: string } = {}): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const tenant of tenants(filePath)) {
    const queue = new TaskQueue({ path: filePath, tenant });
    out[tenant] = queue.tick(opts).map((t) => t.id);
  }
  return out;
}
