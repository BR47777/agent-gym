# Bazai Agent Paradise — Engineering Backlog

> **Companion to [AGENT-PARADISE.md](AGENT-PARADISE.md).** That document is the *architecture*; this
> one is the *backlog* — exact files to create or modify in **both** runtimes, API contracts, record
> schemas, test cases and acceptance criteria. Every item is scoped so it can be picked up and
> finished without re-deriving the design.

---

## 0. How to read this backlog

- **Item ids** are `B-<phase>.<n>` (e.g. `B-1.2`). Phases match §11 of the architecture doc.
- **Every item is mirrored.** A Python file always has a Node twin implementing identical behaviour:
  `agentui/<x>.py` ⇄ `agentui-node/src/<x>.ts`. Config/static files (`*.json`, `static/*.html`) are
  **byte-identical** copies.
- **Nothing ships without its test.** New state shapes get a golden fixture; parity tests assert the
  two runtimes produce identical output.
- **Key-gated.** Any new external call is optional and degrades gracefully.

### Definition of done (applies to *every* item)

1. Python + Node implementations behave identically (guarded by a parity test).
2. A golden fixture exists under `tests/fixtures/` for any new state shape.
3. Config/static files copied byte-identical to `agentui-node/`, verified with
   `Get-FileHash -Algorithm MD5` (every pair `Count 2`).
4. `pytest` (from `agentui/`) and `pnpm test` (from `agentui-node/`) are green; `pnpm typecheck`
   clean; `agentui/web` build OK.
5. `DECISIONS.md` records the decision; `SESSION-STATE.md` updated.

### Cross-cutting invariant gates (architecture §12.1)

| # | Invariant | Where it is asserted |
|---|---|---|
| I1 | Python ⇄ Node behaviourally equivalent | `test_parity.py` / `parity.test.ts` over `tests/fixtures/*` |
| I2 | No agent bypasses identity / authz / audit | `test_tenant.py` + `test_agent_registry.py` (bypass attempts) |
| I3 | No task complete until independently verified | `test_tasks.py` (gate decision required on terminal state) |

---

## B-0. Cross-cutting foundations — shipped

> **Status:** B-0.1, B-0.2 and B-0.3 are **shipped** in both runtimes (built first, as the foundation
> everything else blocks on). `store.py` ⇄ `store.ts` with `store_golden.json`; `resolve_actor` ⇄
> `resolveActor` in `wallet_engine` plus a `GET /api/actor` route; tenant isolation (invariant I2)
> guarded by `test_tenant.py` ⇄ `tenant.test.ts` over `tenant_golden.json`. The interface, record
> shapes and acceptance criteria below are the delivered spec.

### B-0.1 — `store` abstraction

**Goal.** One storage interface so the backend (JSONL → PostgreSQL → pgvector → object storage) can
change without touching the runtime.

| | |
|---|---|
| **Create (py)** | `agentui/store.py` |
| **Create (node)** | `agentui-node/src/store.ts` |
| **Tests** | `agentui/tests/test_store.py`, `agentui-node/test/store.test.ts` |
| **Fixture** | `tests/fixtures/store_golden.json` |

**Interface (identical in both runtimes):**

```
Store(backend="jsonl", root=..., tenant=<resolved tenant>)
  append(collection, record) -> record          # atomic: lock + write temp + rename
  read(collection, id) -> record | None
  list(collection, *, filters=None, limit=None) -> [record]
  update(collection, id, patch) -> record
  tombstone(collection, id) -> record
  query_vector(collection, vector, k, filters) -> [(record, score)]   # jsonl: in-process; pg: pgvector
```

- `collection` ∈ `memory | agents | tasks | audit`.
- The tenant comes from the resolved actor (B-0.2) and is applied to **every** read/write — callers
  never pass it, so a feature cannot forget to (§5.1).
- JSONL backend: advisory file lock + `os.replace` (py) / temp+rename (node) so concurrent writers
  never corrupt the ledger.

**Acceptance.** Two concurrent `append`s to the same collection both succeed with no lost line;
`list` with a different tenant returns `[]` (not an error).

### B-0.2 — General actor identity (`resolve_actor`)

**Goal.** Extend the payments-scoped identity in `wallet_engine` to *any* caller (human or agent).

| | |
|---|---|
| **Modify (py)** | `agentui/wallet_engine.py` — reuse `create_signed_identity_token` / `verify_signed_identity_token`; add `resolve_actor(request) -> dict` |
| **Modify (node)** | `agentui-node/src/wallet_engine.ts` — same |
| **Modify (py)** | `agentui/app.py` — add `_actor(request)` helper (next to `_wallet_identity`) |
| **Modify (node)** | `agentui-node/src/server.ts` — same |
| **Tests** | `agentui/tests/test_identity.py`, `agentui-node/test/identity.test.ts` |

**Actor shape:** `{ actor_id, kind: "user"|"agent", tenant, owner, roles: [], scopes: [] }`.
Resolution order: `Authorization: Bearer <token>` → headers `X-Bazai-Agent` + `X-Bazai-Tenant` →
interactive `body.actor` (dev only, key-gated). A missing `tenant` is a **rejected** request.

**Acceptance.** A request with no tenant gets `400`; a valid token yields a fully-populated actor;
the resolved actor is attached to every audit event.

### B-0.3 — Tenant isolation enforcement + tests (invariant I2)

**Create.** `agentui/tests/test_tenant.py`, `agentui-node/test/tenant.test.ts`.
**Fixture.** `tests/fixtures/tenant_golden.json` (two tenants, overlapping ids).

**Acceptance.** Tenant A's actor reading tenant B's memory id returns "not found" (no existence
leak); an `audit_event` with `decision:"deny"` is written for the attempt.

---

## Phase 1 — Company Brain + identity + ACL

**Success criterion:** two agents safely share project knowledge.

### B-1.1 — `memory_engine` core

| | |
|---|---|
| **Create (py)** | `agentui/memory_engine.py` |
| **Create (node)** | `agentui-node/src/memory_engine.ts` |
| **Fixture** | `tests/fixtures/memory_golden.json` |
| **Tests** | `agentui/tests/test_memory.py`, `agentui-node/test/memory.test.ts` |
| **Env** | `BAZAI_MEMORY_FILE` (default `memory/memory.jsonl`) |

**Record shape** (one JSON object per line; `schema` versioned from day one):

```jsonc
{
  "schema": 1,
  "id": "mem_8f2a1c",
  "tenant": "bazai",
  "type": "decision",                     // decision | context | fact | run_ref | task | note
  "scope": "team",                        // personal | team | project | org
  "project": "acme-onboarding",
  "owner": "agent:planner-01",
  "text": "Chose Qwen3-30B for embeddings; rationale + link.",
  "refs": ["run_8f2a", "https://…"],
  "acl": { "read": ["team:growth"], "write": ["agent:planner-01"] },
  "confidence": 0.9,
  "source": { "agent": "planner-01", "run": "run_8f2a", "tool": "web_search" },
  "valid_until": null,
  "supersedes": null,
  "tombstoned": false,
  "ts": "2026-12-10T09:00:00Z"
}
```

**Functions:** `append`, `read`, `list`, `forget` (tombstone), `supersede(old_id, new_id)`,
`conflicts(project, subject)`, `export_okf`.

**Acceptance.** Same ledger file read by both runtimes yields byte-identical normalised records
(field order + `ts` format) asserted by `memory_golden.json`.

### B-1.2 — Permission filter (ACL)

Read/write checked against record `acl` + the actor (B-0.2). Writing `team`/`project`/`org` scope is
a **gated action** → routes through the existing approval path (`wallet_engine.build_approval_card`).

**Acceptance (invariant I2).** A `personal` record is invisible to another agent; a `team` write
without approval returns a pending-approval response **and** writes `decision:"escalate"` to audit.

### B-1.3 — Embedding + top-k retrieval (reuse RAG)

Reuse `rag_engine.embed_texts(client, model, texts)` + the in-process cosine index
(`_l2_normalize` / `CosineIndex.add` / `.search`) over memory records. Embedding model is a
**reference** to a named profile (default Nebius `Qwen/Qwen3-Embedding-8B`), never hard-coded.

**Acceptance.** Retrieval injects only the top-k relevant records; a golden query returns the same
ranked ids in both runtimes within a fixed epsilon.

### B-1.4 — Untrusted-content filter on retrieval

Run `security_gateway.scan_matches` over retrieved text; drop `block`-severity records.

**Acceptance.** A memory record containing a known injection string is excluded from retrieval.

### B-1.5 — Memory API (mirrored)

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/memory/config` | — | `{file, scopes, embedding_profile, schema}` |
| POST | `/api/memory/record` | `{type, scope, project?, text, refs?, confidence?, ttl?, supersedes?}` | `{record}` |
| POST | `/api/memory/query` | `{query, k?, scopes?, project?}` | `{records:[{…,score}], dropped:[…]}` |
| GET | `/api/memory/records` | — | `{records:[…], total}` |
| POST | `/api/memory/forget` | `{id}` | `{id, tombstoned:true}` |
| GET | `/api/memory/export` | — | OKF-style bundle |

**Files.** `agentui/app.py` + `agentui-node/src/server.ts` (routes), following the existing
`@app.post("/api/…")` pattern and `sendJson(res, …)`.

### B-1.6 — Console workspace

**Create (py static)** `agentui/static/memory.html` → **copy byte-identical** to
`agentui-node/static/memory.html`; register the route in both servers (`/memory`). Wire through
`sessionStorage["bazai.memory"]` like the other workspaces. Add a **Company Brain** tile to
`static/landing.html` (both copies).

### B-1.7 — Parity tests + fixture

Extend `agentui/tests/test_parity.py` and `agentui-node/test/parity.test.ts` with a byte-identity
check on the engine's normalisation and a mirrored-`memory.html` check.

**Phase 1 acceptance.** Two agents with different identities share one `team`-scope record; a third
agent cannot read it; both runtimes agree byte-for-byte.

---

## Phase 2 — Agent Control Plane

**Success criterion:** register, discover and authorize agents.

### B-2.1 — Agent registry (`agents.jsonl`)

| | |
|---|---|
| **Create (py)** | `agentui/agent_registry.py` |
| **Create (node)** | `agentui-node/src/agent_registry.ts` |
| **Fixture** | `tests/fixtures/agents_golden.json` |
| **Tests** | `agentui/tests/test_agent_registry.py`, `agentui-node/test/agent_registry.test.ts` |
| **Env** | `BAZAI_AGENTS_FILE` (default `agents.jsonl`) |

**Record shape** (declarative manifest — architecture §3.2):

```jsonc
{
  "schema": 1,
  "id": "planner-01",
  "tenant": "bazai",
  "kind": "personal",                    // personal | team
  "owner": "user:bazeed",
  "harness": "python",                   // python | node
  "modelConfig": "nebius-qwen3-30b",
  "systemMessage": "You decompose goals into verifiable steps…",
  "tools": ["web_search", "sandbox.run"],
  "memoryScopes": ["personal:user:bazeed", "team:growth"],
  "approval": { "requireFor": ["write", "publish", "email"] },
  "priority": "medium",                  // low | medium | high | secure
  "status": "ready",                     // ready | paused | quarantined | retired
  "version": 1
}
```

**Functions:** `register`, `get`, `list`, `retire`, `set_status` (quarantine/recover), `passport(id)`
(record + audit summary + eval scores → §15.1).

### B-2.2 — Capability discovery

`discover(capability, {priority?, within_budget?}) -> [agent]` ranked by priority, budget headroom,
and reputation. Backed by `tools` + `memoryScopes` + `status:"ready"`.

**Acceptance.** Given two ready agents, discovery returns the higher-priority one first; a
`quarantined` agent is never returned.

### B-2.3 — Agent API (mirrored)

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/agents` | — | `{agents:[…]}` |
| POST | `/api/agents` | manifest | `{agent}` |
| GET | `/api/agents/{id}` | — | `{agent, passport}` |
| POST | `/api/agents/{id}/retire` | — | `{agent}` |
| POST | `/api/agents/discover` | `{capability, priority?, within_budget?}` | `{candidates:[…]}` |

### B-2.4 — Authorization enforcement on dispatch (invariant I2)

Every task dispatch checks: agent registered · `status:"ready"` · requested tool ∈ `tools` ·
requested scope ∈ `memoryScopes` · budget headroom (B-2.5). A failed check writes
`decision:"deny"` to audit and refuses the dispatch.

**Acceptance.** An unregistered agent, a tool outside the allow-list, and a scope outside the
manifest each produce a deny + audit event — this is the I2 test for the Control Plane.

### B-2.5 — Resource governor

> **Status:** **shipped** in both runtimes — `resource_governor.py` ⇄ `resource_governor.ts` with
> `governor_golden.json`; `test_resources.py` ⇄ `resources.test.ts`; live at `GET /api/governor/meta`
> and `POST /api/governor/{limits,check,accrue}`.

| | |
|---|---|
| **Create (py)** | `agentui/resource_governor.py` |
| **Create (node)** | `agentui-node/src/resource_governor.ts` |
| **Tests** | `agentui/tests/test_resources.py`, `agentui-node/test/resources.test.ts` |
| **Fixture** | `tests/fixtures/governor_golden.json` |

**Limits per agent/team/tenant:** `max_tokens`, `max_wall_clock_s`, `max_parallel`,
`max_api_spend_usd`, `allowed_models`, `allowed_tools`, `escalation` (`warn|throttle|pause`).
Usage is accumulated from the existing `bazai.*` span stream (token counts already emitted), so
there is no second meter.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/governor/limits` | — | `{limits}` |
| POST | `/api/governor/limits` | limits | `{limits}` |
| GET | `/api/governor/usage` | — | `{usage}` |

**Acceptance.** An agent that exceeds `max_api_spend_usd` degrades (skips optional tools), then
pauses + raises an approval request; counters survive a restart (stored in the data plane).

---

## Phase 3 — Durable execution

**Success criterion:** interrupted tasks resume correctly.

> **Status:** **shipped** in both runtimes. `vault.py` ⇄ `vault.ts` (`vault_golden.json`),
> `task_queue.py` ⇄ `task_queue.ts` (`tasks_golden.json`), with `test_vault` · `test_tasks` ⇄
> `vault.test.ts` · `tasks.test.ts`. Routes are live (`/api/vault/*`, `/api/tasks*`, `/api/events`)
> and each runtime runs a scheduler heartbeat (Python `asyncio` task; Node `setInterval`) that claims
> due tasks and reclaims expired leases. Built **natively** on the tenant-scoped store — no external
> orchestrator (Temporal/Inngest) — so the queue can be swapped later behind the same interface.

### B-3.1 — Encrypted credential vault (prerequisite)

| | |
|---|---|
| **Create (py)** | `agentui/vault.py` |
| **Create (node)** | `agentui-node/src/vault.ts` |
| **Env** | `BAZAI_VAULT_KEY` |
| **Tests** | `agentui/tests/test_vault.py`, `agentui-node/test/vault.test.ts` |

Keys encrypted at rest; **never** returned to the browser (list returns names only). Browser-supplied
per-request keys remain for interactive runs.

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/vault/put` | `{name, value}` | `{name}` |
| GET | `/api/vault/list` | — | `{names:[…]}` (no values) |
| POST | `/api/vault/delete` | `{name}` | `{deleted:true}` |

### B-3.2 — Durable task queue (event-driven)

| | |
|---|---|
| **Create (py)** | `agentui/task_queue.py` |
| **Create (node)** | `agentui-node/src/task_queue.ts` |
| **Fixture** | `tests/fixtures/tasks_golden.json` |
| **Tests** | `agentui/tests/test_tasks.py`, `agentui-node/test/tasks.test.ts` |
| **Env** | `BAZAI_TASKS_FILE` (default `tasks.jsonl`) |

**Record shape:**

```jsonc
{
  "schema": 1,
  "id": "task_2c9a",
  "tenant": "bazai",
  "agent": "planner-01",
  "trigger": "webhook",                  // scheduled | webhook | agent | human
  "goal": "Summarise this week's incidents",
  "state": "queued",                     // queued|claimed|running|done|paused|failed|dead_letter
  "checkpoint": null,
  "attempts": 0,
  "priority": "medium",
  "policy": { "max_attempts": 3, "backoff_s": 30 },
  "budget": { "max_tokens": 20000 },
  "events": [ { "ts": "…", "state": "queued", "actor": "user:bazeed" } ],
  "gate": null                           // promotion-gate decision, required before "done"
}
```

**State machine:** `queued → claimed → running → done | paused | failed → retry → dead_letter`.
Every transition appends to `events` with actor + ts.

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/tasks` | `{agent, goal, trigger, priority?, policy?, budget?}` | `{task}` |
| GET | `/api/tasks` | `?state=` | `{tasks:[…]}` |
| GET | `/api/tasks/{id}` | — | `{task}` |
| POST | `/api/tasks/{id}/resume` | — | `{task}` |
| POST | `/api/events` | `{agent, goal, payload}` | `{task}` (webhook enqueue) |

**Acceptance (invariant I3).** A task cannot reach `done` without a non-null `gate` decision;
retries stop at `max_attempts` and move to `dead_letter` with an alert.

### B-3.3 — Scheduler / heartbeat

One tick loop per runtime (Python `asyncio` task; Node timer loop) claims due tasks and dispatches
them through the pipeline; **all** trigger types funnel into the same queue.

**Acceptance.** A webhook (`POST /api/events`) enqueues and completes a task end-to-end.

### B-3.4 — Checkpoint & resume

Each brain step writes a checkpoint into the task; a resume entrypoint reads it and continues instead
of restarting.

**Acceptance.** Kill the process mid-run, restart, `POST /api/tasks/{id}/resume` → the task completes
from its checkpoint; no duplicated side effects.

**Phase 3 acceptance.** Interrupted tasks resume correctly; the vault holds keys server-side only.

> **Architecture decision (addendum H).** Durable execution is built **into** the existing runtime on
> the tenant-scoped store rather than on an external orchestration engine. **Temporal**/**Inngest**
> are explicitly *not* adopted: they would duplicate the orchestration the nine-brain pipeline and the
> task queue already own, and the addendum itself warns against overlapping orchestration engines. If
> a managed engine is ever needed, the `TaskQueue` interface is the swap point. **LangGraph**/
> **LangChain** keep their existing roles (agent graph / model+tool integrations) and are not
> durability layers.
>
> **Benchmarking (addendum I, forward).** Repeatable scenarios to add to the suite: normal execution,
> worker crash mid-run, process restart, model-API timeout, rate limiting, budget exhaustion,
> credential failure, approval pause, recovery after prolonged interruption, and duplicate-execution
> prevention — measured on recovery success rate, lost state, duplicate side effects, recovery
> latency, cost of failed vs resumed executions, and human-intervention rate.
>
> **Deferred (addendum G).** Execution artifacts (durable generated files + version history linked to
> execution ids) — to land on the same store once artifact storage is needed.

---

## Phase 4 — Multi-agent orchestration

**Success criterion:** coordinator delegates and verifies specialist work.

### B-4.1 — Team agent (coordinator)

| | |
|---|---|
| **Create (py)** | `agentui/team_agent.py` |
| **Create (node)** | `agentui-node/src/team_agent.ts` |
| **Tests** | `agentui/tests/test_team_agent.py`, `agentui-node/test/team_agent.test.ts` |

Reuses the ADK tree (`SequentialAgent` + `LoopAgent`) — a wrapper, not a new engine. A `team` agent
(§3.2) holds member agent ids + a shared memory scope; the coordinator decomposes the goal (Intent +
Planning brains) into roles and delegates.

### B-4.2 — A2A delegation

Delegation messages are A2A-shaped, matching the vendored `wallet-service/protocols/a2a`. Each
delegation records *whose authority* ran the work.

**Acceptance.** A coordinator delegates to a specialist; the specialist's run records the delegated
actor; the coordinator refuses a specialist's result that fails the gate.

### B-4.3 — Gate as stop condition (invariant I3)

The Critic + Judge + promotion gate become the mandatory stop condition for every orchestrated step.

**Phase 4 acceptance.** The coordinator delegates, the specialist works, and the gate independently
verifies the result before the team task reaches `done`.

---

## Phase 5 — Enterprise governance

**Success criterion:** budgets, approvals, audit and tenant isolation.

### B-5.1 — Budgets & escalation wiring
Governor limits (B-2.5) enforced on every dispatch; breach → degrade → pause → approval.

### B-5.2 — Tenant isolation hardening
Storage-level tenant scoping (B-0.1/B-0.3) applied to `agents`, `tasks`, `memory`, `audit`; file
paths `memory/<tenant>/…`.

### B-5.3 — Audit export
`GET /api/audit/export?format=json|csv` over the extended evidence ledger (`audit_event`), including
identity, decision, target and evidence.

**Phase 5 acceptance.** A cross-tenant read is denied + audited; a budget breach pauses an agent; the
audit export reconciles every allow/deny/approve/escalate decision.

---

## Phase 6 — Agent marketplace

**Success criterion:** agents discover and hire other agents.

### B-6.1 — Capability discovery surface
Expose B-2.2 through the console + API; rank by reputation (eval scores, §8.1) and budget headroom.

### B-6.2 — A2A hire
An agent sends an A2A "request service" to a discovered agent; the hire is metered by the governor
and gated by the approval engine.

### B-6.3 — Agent Passport (differentiator §15.1)
`GET /api/agents/{id}` returns a **Passport**: identity, owner, tenant, capabilities, permissions,
reputation (eval score trend), and execution history — the artifact another agent inspects before
trusting it.

**Phase 6 acceptance.** One agent discovers, hires and settles with another agent with no human in
the loop except where the approval gate requires it.

---

## Voice Intelligence — shipped pilot & deferred roadmap

The multilingual voice work is delivered as a **pilot built into the existing console and
Observability surfaces** (no standalone agent, per the review verdict):

| Priority | Capability | Status |
|---|---|---|
| P0 | Voice Agent Evaluation — interruption, turn-taking, latency, accent robustness, conversational quality | **Shipped** — `voice_engine.py` ⇄ `voice_engine.ts`; `/voice` desk + Console panel; `tests/fixtures/voice_golden.json` |
| P0 | Actionable diagnosis — weakest dimension + suggested action (bottleneck-style) | **Shipped** — part of `evaluate` |
| P1 | Telugu/Hindi/Urdu/English conversational benchmark, counting code-switching | **Shipped** — `benchmark`; `POST /api/voice/benchmark` |
| P1 | Consent & provenance registry (per-scope, hash-chained) | **Shipped** — `grant`/`check`/`revoke`; capture gated on `recording` + `transcription` |
| P2 | Speech annotation pipeline (queued → transcribed → diarized → labeled → reviewed → approved) | **Shipped** — pipeline mechanics |
| P2 | Licensed speech-dataset marketplace | **Deferred** — not started until rights/provenance are proven and buyers exist |

**Legal invariant.** Permission to record is **never** permission to sell or to clone a voice:
`training`, `commercial_licensing`, `voice_cloning` and `retention` are separate, explicit opt-ins the
registry enforces (the engine reports `marketplace: false` until they are solved).

**Remaining work.** Real Telugu–Hindi–Urdu collection under the consent registry; ASR diarization
wiring into the pipeline; a reviewer UI over the annotation stages; and a marketplace only after the
rights model and demand are validated.

---

## Music Generation (YuE) — shipped

Reference: [multimodal-art-projection/YuE](https://github.com/multimodal-art-projection/YuE) ·
[Kilo-Loco/runpod-yue2](https://github.com/Kilo-Loco/runpod-yue2). Wiring scope: **local engine +
provider wiring** (no hosted marketplace).

| Item | Status |
|---|---|
| Deterministic song planner (genre, key, tempo, structure, lyrics) + provider payload | **Shipped** — `music_engine.py` ⇄ `music_engine.ts`; `POST /api/music/plan` |
| Generation queue (plan → queued → rendering → rendered → reviewed) | **Shipped** — `POST /api/music/generate`, `GET /api/music/jobs`, `POST /api/music/jobs/{id}/advance` |
| Take evaluation across five music dimensions | **Shipped** — `POST /api/music/evaluate` |
| `/music` workspace + Console panel | **Shipped** — `static/music.html` (both runtimes) |
| Golden fixture + parity tests | **Shipped** — `tests/fixtures/music_golden.json`; `test_music.py` ⇄ `music.test.ts` |

**Runtime state** is `music_store.json` (override `AGENT_GYM_MUSIC_FILE`).
**Remaining work.** A real YuE inference backend behind the provider wiring; audio artifact storage;
and a listening-review UI over the job stages.

---

## Agent-friendly discovery stack — shipped

Implements the *agent-friendly stack* reference (Find me / Read me / Use me / Trust me). Everything is
rendered at request time from **one** source of truth — `agentui/discovery.json`, mirrored
byte-identical to `agentui-node/discovery.json` — by `agentui/discovery.py` ⇄
`agentui-node/src/discovery.ts`.

| Surface | Path | Status |
|---|---|---|
| Catalog (Find me) | `/.well-known/ai-catalog.json` | **Shipped** |
| A2A agent card (Find me) | `/.well-known/agent-card.json` | **Shipped** |
| MCP manifest (Use me) | `/.well-known/mcp.json` | **Shipped** |
| OpenAPI 3.1 (Read me) | `/openapi.json` (61 paths / 64 operations) | **Shipped** |
| LLM index (Read me) | `/llms.txt` | **Shipped** |
| Auth guide (Trust me) | `/auth.md` | **Shipped** |
| OAuth metadata (Trust me) | `/.well-known/oauth-authorization-server` (RFC 8414), `/.well-known/oauth-protected-resource` (RFC 9728) | **Shipped** |
| Vulnerability reporting | `/.well-known/security.txt` (RFC 9116) | **Shipped** |
| Crawler policy | `/robots.txt` (allow agents, block mutating routes) | **Shipped** |
| Discovery index | `/api/discovery` | **Shipped** |
| MCP JSON-RPC endpoint | `POST /mcp` — `initialize` · `ping` · `tools/list` · `tools/call`, protocol `2025-06-18`, 14 read-only tools mapping 1:1 to REST routes | **Shipped** |

**Gotcha (recorded).** FastAPI's built-in spec shadows a custom `/openapi.json`, so the native spec is
parked at `/api/openapi-native.json` via `FastAPI(..., openapi_url="/api/openapi-native.json")`; the
custom route is then authoritative and identical in both runtimes.

**Verified.** `tests/fixtures/discovery_golden.json` + parity tests (`test_parity.py` ⇄
`parity.test.ts`): registry and 4 text templates byte-identical, every JSON/text surface matches the
golden document, interface + route accounting, MCP tools unique/read-only, and the JSON-RPC envelope
(initialize / ping / tools/list / tools/call / unknown-tool `-32602` / notification → 204).

**Remaining work.** Web Bot Auth / `auth.md` signing keys; publishing the MCP server to registries;
and an `ax audit`-style readiness check wired into CI.

---

## Appendix A — Fixture & test inventory

| Fixture | Asserts | Python test | Node test |
|---|---|---|---|
| `store_golden.json` | atomic append + tenant filter | `test_store.py` | `store.test.ts` |
| `tenant_golden.json` | cross-tenant denial (I2) | `test_tenant.py` | `tenant.test.ts` |
| `memory_golden.json` | record normalisation byte-identity | `test_memory.py` | `memory.test.ts` |
| `agents_golden.json` | manifest defaults + discovery order | `test_agent_registry.py` | `agent_registry.test.ts` |
| `governor_golden.json` | limit resolution + breach behaviour | `test_resources.py` | `resources.test.ts` |
| `telemetry_golden.json` | four-bound bottleneck classification | `test_telemetry.py` | `telemetry.test.ts` |
| `voice_golden.json` | voice evaluation + benchmark + consent chain | `test_voice.py` | `voice.test.ts` |
| `music_golden.json` | song plan + job stages + take scoring | `test_music.py` | `music.test.ts` |
| `discovery_golden.json` | every discovery surface + MCP envelope | `test_parity.py` | `parity.test.ts` |
| — | `discovery.json` + `discovery/` text templates byte-identity | `test_parity.py` | `parity.test.ts` |
| — | `integrations.json` byte-identity | `test_parity.py` | `parity.test.ts` |
| `tasks_golden.json` | state machine + gate-required (I3) | `test_tasks.py` | `tasks.test.ts` |
| — | `memory.html` byte-identity | `test_parity.py` | `parity.test.ts` |

## Appendix B — Files created / modified (summary)

**New (Python):** `store.py`, `memory_engine.py`, `agent_registry.py`, `resource_governor.py`,
`vault.py`, `task_queue.py`, `team_agent.py`.
**New (Node):** the seven `*.ts` twins under `agentui-node/src/`.
**New (config/static, mirrored byte-identical):** `static/memory.html`, `static/agents.html`,
`static/tasks.html`.
**New (tests):** `test_store.py`, `test_tenant.py`, `test_memory.py`, `test_agent_registry.py`,
`test_resources.py`, `test_tasks.py`, `test_vault.py`, `test_team_agent.py` + Node twins.
**Modified:** `app.py`, `agentui-node/src/server.ts`, `wallet_engine.py` / `.ts`,
`static/landing.html`, `test_parity.py`, `parity.test.ts`, `DECISIONS.md`, `SESSION-STATE.md`.
**Data plane files (git-ignored):** `memory/memory.jsonl`, `agents.jsonl`, `tasks.jsonl`.
