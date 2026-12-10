# Bazai Agent Paradise — Architecture & Roadmap

> **What this document is.** A concrete, implementation-first architecture for turning the current
> nine-brain runtime into a **multi-agent operating system** — a shared, trusted context where
> personal agents, team agents, humans, and tools work together — plus a phased roadmap. Every box
> below is anchored to a real file in this repo; the sections marked **NEW** are the only genuinely
> new subsystems.
>
> **Guiding principle (from the review that prompted this):** *don't build another agent builder,
> build the operating system.* Shared context, durable execution, identity, and independent
> verification are the product — not the ability to register more agents.

---

## 1. Where we are today

The runtime already implements four of the five capabilities in some form. This is the honest
baseline the roadmap is built on — nothing below is aspirational hand-waving.

| Capability | Exists today | File(s) | Honest limitation |
|---|---|---|---|
| **Shared memory / context** | RAG Knowledge Hub: extract → chunk → embed → cosine search → grounded, cited answer; **OKF** knowledge-bundle export | `agentui/rag_engine.py`, `agentui-node/src/rag_engine.ts`, `static/rag.html` | Bundles are **in-process memory only**, single-tenant, no ACL, not shared across agents or sessions |
| **Personal / team agents** | One nine-brain agent per run; a 21-tile marketplace landing page | `agentui/agent_gym.py`, `static/landing.html` | No agent registry, no per-user scope, no shared workspace |
| **Always-on execution** | Each run's outcome persisted + regression baseline + leaderboard | `agentui/run_history.py`, `agentui-node/src/run_history.ts` | **No scheduler, heartbeat, event triggers, or resumable runs** |
| **Identity / permissions / trust** | Trust Fabric: identity JWT → intent → authorization → policy → risk → verification → **evidence ledger**; approvals with separation of duties. Zero-trust tool gate + injection detection | `agentui/wallet_engine.py`, `agentui/security_gateway.py`, `agentui-node/src/*` | Trust is scoped to **payments**; not a general **agent identity + permission** registry |
| **Independent verification** | Critic + Judgement brains, promotion gate, deterministic code evaluators + LLM-as-judge | `agentui/agent_gym.py`, `agentui/agent_telemetry.py` | Done — needs to become the **gate** for every orchestrated agent, not just a single run |
| **Multi-tenant isolation** | **none** — single tenant | *n/a* | No tenant boundary anywhere: files, memory, runs and keys are all global (§5.1) |

**Non-negotiables already established** (inherited by everything below):

- **Two mirrored runtimes.** Python (`agentui/`) and Node (`agentui-node/`) implement the *same*
  control flow, state, and API. Config/static files are **byte-identical**; behaviour is guarded by
  `tests/fixtures/golden.json` + `test_parity.py` / `parity.test.ts`.
- **Key-gated, graceful degradation.** Every external service is optional; the app runs on one LLM
  key. Discovered via the integration registry (`integrations.json`).
- **Nothing is fabricated.** A service with no verifiable endpoint ships `base_url: null` and the
  user supplies it. Same rule applies to every new subsystem here.
- **Governance is foundational.** The `agent-session-governance` lifecycle (`RULES.md`,
  `DECISIONS.md`, `SESSION-STATE.md`) binds any long-running work.
- **Engineering execution is contract-first.** Parallel work follows **[ENGINEERING.md](ENGINEERING.md)**
  — the *multi-agent engineering execution addendum* to this blueprint: bounded ownership
  ([COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md)), frozen contracts ([API.md](API.md)), isolated
  worktrees, independent verification ([TEST_STRATEGY.md](TEST_STRATEGY.md)) and an integration gate
  ([INTEGRATION_REPORT.md](INTEGRATION_REPORT.md)). It is *internal methodology*, not a customer
  feature — see [DECISIONS.md](DECISIONS.md) ADR-008.
- **Secrets never touch the browser.** Keys are per-request today; a durable runtime requires an
  **encrypted server-side vault** (§6) — never `localStorage`.

---

## 2. Target architecture

The proposal's diagram, mapped onto this repo. **Bold = new**; the rest extends existing seams.

```mermaid
flowchart TD
    H([Humans: owner · team · approver]) --> APP["Paradise Console<br/>landing + console + workspaces"]
    APP --> CP["**Agent Control Plane**<br/>registry · identity · authorization<br/>delegation · discovery · **resource governor**"]
    CP --> ORCH["**Orchestration**<br/>coordinator → specialist agents<br/>(extends Intent + Planning brains)"]
    ORCH --> MEM
    ORCH --> RT
    CP --> MEM
    CP --> RT

    subgraph CORE["Trusted context & execution"]
      MEM["**Shared Memory / Company Brain**<br/>decisions · context · history · knowledge<br/>permissioned · durable · searchable<br/>governed: confidence · freshness · supersede"]
      RT["**Execution Engine**<br/>event-driven queue · scheduler · checkpoints<br/>retry + dead-letter · resumable"]
    end

    MEM --> GW["MCP & API Gateway<br/>integrations.json registry"]
    RT --> GW
    GW --> EXT[(GitHub · Slack · Email · DB · Cloud · MCP)]
    ORCH --> EVAL["Evaluation Engine<br/>Critic · Judge · promotion gate"]
    ORCH --> OBS["Observability<br/>Braintrust · Langfuse · Agent Lens (bazai.*)"]
    CP --> EVAL

    DATA[("**Data plane**<br/>store abstraction → PostgreSQL + pgvector<br/>+ object storage")]
    MEM -.-> DATA
    RT -.-> DATA

    classDef new fill:#1f6feb22,stroke:#1f6feb,stroke-width:2px;
    class CP,MEM,RT,ORCH,DATA new;
```

**Layer → code mapping**

| Layer | Today | Where it lives | Change |
|---|---|---|---|
| Personal / Team agents | one agent/run | `agent_gym.py` / `gym.ts` | **Agent registry** (`agents.jsonl`) + per-agent identity + memory scope |
| **Agent Control Plane** | *absent* | *new* `agent_registry.py` / `agent_registry.ts` | **NEW** — registration, identity, authorization, delegation, discovery, quarantine, resource governor (§5) |
| Shared Context & Memory | RAG bundles (in-memory) | `rag_engine.py` / `rag_engine.ts` | **Company Brain** store (§4) — durable, permissioned, governed, shared |
| Orchestration | Intent + Planning brains | `agent_gym.py` | Coordinator that delegates to specialist agents (reuse ADK `SequentialAgent`/`LoopAgent`) |
| Execution Engine | `run_history` (outcomes) | `run_history.py` | **Event-driven queue + scheduler + checkpoints** (§6) |
| MCP & API Gateway | registry + per-feature adapters | `integrations.json`, `app.py` | Registry-driven tool binding |
| Identity & Security | Trust Fabric (payments) | `wallet_engine.py`, `security_gateway.py` | Generalise to all agent actions; no action bypasses it (§5) |
| Evaluation Engine | Critic · Judge · gate | `agent_telemetry.py` | Apply as the **stop condition** for orchestrated teams |
| Observability | Agent Lens spans | `agent_telemetry.py` | Already carries `bazai.agent_id` / `risk_score` / `quarantine_status` |
| **Data plane** | files (`runs.json`, JSONL) | *new* store abstraction | **NEW** — one interface; JSONL today → PostgreSQL + pgvector → object storage (§14) |
| Enterprise Integrations | 55 providers | `integrations.json` | Add tool bindings as endpoints are verified |

### 2.1 The Agent Control Plane (the missing abstraction, made explicit)

Today there is no single place that owns *agents as first-class entities* — they exist only as a
configurator choice. The Control Plane is the new subsystem that owns the lifecycle
(`agent_registry.py` / `agent_registry.ts`, §5):

- **Registration & lifecycle** — create/retire agents; version their manifests (§3.2).
- **Identity & permissions** — every agent has a verifiable identity + least-privilege scopes.
- **Discovery & capability matching** — "which ready agent can do X, at priority Y, within budget?"
- **Task assignment & delegation** — hand a goal to the best agent; record *whose authority* ran it.
- **Resource allocation** — the **resource governor** (budgets, concurrency) gates every dispatch.
- **Quarantine & recovery** — isolate a misbehaving agent; resume or roll back its work.

*Invariant:* **no agent action bypasses the Control Plane** — identity, authorization and audit are
enforced in one place, not per feature.

### 2.2 The data plane (storage abstraction)

One storage interface (`store.py` / `store.ts`) backs agents, tasks, memory and ACLs, so the backend
can change without touching the agent runtime. Progression in §14.

### 2.3 The resource governor (cost & concurrency)

Every dispatch through the Control Plane is gated by a per-agent budget, so thousands of concurrent
agents cannot exhaust tokens, spend, or compute (the review's change **E**):

- **Configurable limits per agent** (and per team / per tenant): max token budget, max wall-clock
  execution time, max parallel agents, max API spend, **allowed models**, **allowed tools**, and
  **escalation thresholds** (warn → throttle → pause → require approval).
- **Enforced centrally** in the Control Plane — the same place as identity and authorization
  (§2.1) — so a feature cannot bypass it.
- **Accounting.** Every LLM / tool call writes usage against the run's budget; the span contract
  (`bazai.*`) already carries token counts, so the governor reuses that stream rather than adding a
  second meter.
- **Behaviour on breach.** Degrade first (skip optional tools, downgrade to a cheaper *allowed*
  model), then pause the agent and raise an approval request — never a silent overrun.
- **Durable state.** Governor counters live in the data plane (§2.2) and survive a restart.

---

## 3. The five capabilities, concretely

### 3.1 Shared Memory — *"Company Brain"* (P0, and the first build)

**Problem.** Knowledge dies with each chat/run. Decisions, project context, and reusable knowledge
should outlive the session and be shared — but **permission-controlled**.

**Design.**

- **Source of truth: an append-only ledger** at `memory/memory.jsonl` (path overridable via
  `BAZAI_MEMORY_FILE`), mirroring the `run_history` JSONL approach — **no native build step**, works
  identically in both runtimes.
- **Typed records.** Each line is one artifact:
  `decision` · `context` · `fact` · `run_ref` · `task` · `note`.
- **Every record carries provenance and scope:**

  ```jsonc
  {
    "id": "mem_...",
    "type": "decision",
    "scope": "team",                     // personal | team | project | org
    "project": "acme-onboarding",
    "owner": "agent:planner-01",         // agent identity (§5)
    "tenant": "bazai",
    "text": "Chose Qwen3-30B for embeddings; rationale + link.",
    "refs": ["run_8f2a", "https://…"],   // links to runs, sources
    "acl": { "read": ["team:growth"], "write": ["agent:planner-01"] },
    "ts": "2026-12-10T09:00:00Z",
    "supersedes": null
  }
  ```

- **Retrieval = existing RAG path.** Records are embedded with the **Nebius** embedding model and
  searched with the same cosine top-k index (`rag_engine.py`). **Only the top-k *relevant* records
  are injected into a prompt — never the whole ledger** (this directly answers the "don't archive
  everything into every prompt" caution).
- **Safety reuse.** Retrieved content is untrusted data: run `security_gateway.scan_matches` over it
  and drop `block`-severity records, exactly as the RAG query path already does.
- **Permissioning.** Read/write are checked against the record `acl` and the caller's identity
  (§5). Writing to `team`/`org` scope is a **gated action** → routes through the existing
  **approval** + **evidence ledger** pattern in `wallet_engine.py`.
- **API (both runtimes, mirrored):** `GET /api/memory/config` · `POST /api/memory/record` ·
  `POST /api/memory/query` · `GET /api/memory/records` · `POST /api/memory/forget` (tombstone) ·
  `GET /api/memory/export` (OKF-style bundle, reusing the exporter).
- **The embedding model is a reference, not a hard-coded model** (a *ModelConfig* pattern — see
  §13, borrowed from kagent). The memory layer points at a named model profile (default: Nebius
  `Qwen/Qwen3-Embedding-8B`), so the embedding provider can change without rewriting records.
- **Compaction, not accumulation.** Long-running agents summarise older context on a cadence (every
  *N* turns, with a summariser model) so the ledger stays complete while the injected window stays
  small. This is the concrete mechanism behind the "record everything, load only relevant" rule.
- **Memory governance — not just storage.** Storage alone rots. Every record additionally carries:
  - **confidence** (`0.0–1.0`) and **source provenance** (which agent/run/tool produced it);
  - **expiry / freshness** — a `ttl` or `valid_until`; stale records are down-ranked, not injected;
  - **conflict detection** — two live records asserting incompatible facts for the same
    `(project, subject)` are flagged for review, never silently merged;
  - **human-approved promotion** — a `personal`/`team` record becomes `org` knowledge **only** through
    the approval engine (§3.4);
  - **supersede** — a newer decision tombstones the older one via `supersedes` (old id → new id);
  - **retention & deletion** — tombstones + a tenant-scoped purge (`POST /api/memory/forget`).
- **Tenant boundary precedes shared access.** The memory engine may be *built* first, but it must
  **not expose shared (`team`/`project`/`org`) records until identity + authorization are enforced**
  (§5). Until then only owner-scoped (`personal`) reads are served. This is a hard sequencing rule.
- **Wiring.** Knowledge brain *reads* memory before search; Critic *reads* it for prior objections;
  Evolution *writes* `decision`/`fact` records. `run_history` is untouched; a `run_ref` record points
  at each run id.
- **Parity.** A `memory_golden.json` fixture asserts both runtimes normalise a record *identically*
  (field order, ts format, acl defaults). A new `test_memory.py` / `memory.test.ts` pair.

**Acceptance:** same ledger file read by both runtimes yields byte-identical `query` results for the
same input; a `personal`-scope record is invisible to another agent's query.

### 3.2 Personal agents + team agents (P0)

- **Agents are declarative records, not code** (borrowed from kagent's `Agent` CRD — see §13).
  `agents.jsonl` holds one manifest-shape record per agent:

  ```jsonc
  {
    "id": "planner-01",
    "kind": "personal",                 // personal | team
    "owner": "user:bazeed",
    "harness": "python",                // python | node  (our two mirrored runtimes)
    "modelConfig": "nebius-qwen3-30b",  // a named profile in the model registry (§2)
    "systemMessage": "You decompose goals into verifiable steps…",
    "tools": ["web_search", "sandbox.run"],   // least privilege; enforced by the zero-trust gate
    "memoryScopes": ["personal:user:bazeed", "team:growth"],
    "approval": { "requireFor": ["write", "publish", "email"] },  // the approval gate, per agent
    "priority": "medium",               // low | medium | high | secure → drives the scheduler queue
    "status": "ready"
  }
  ```

- Each agent has an **identity** (§5) it acts under; a run records *whose authority* it used.
- A **team agent** is a coordinator (§7) with member agents and a shared memory scope.

### 3.3 Always-on, event-driven execution (P0/P1)

Execution is **event-driven**, not a bare timer loop (the review's change **C**). One durable task
queue with a small scheduler sits behind every trigger type:

- **Task queue** `tasks.jsonl` — durable, resumable work items:
  `{ id, agent, trigger, goal, state, checkpoint, attempts, priority, policy, budget, events }`.
- **Trigger sources** — all funnel into the same queue, so retry / resume / audit are written once:
  - **Scheduled** — a cron / heartbeat tick claims due tasks (Python `asyncio` task; Node timer loop).
  - **Webhook** — `POST /api/events` accepts an external event and enqueues a task.
  - **Agent-to-agent** — a coordinator or peer agent delegates a goal via an A2A-shaped message (§7).
  - **Human** — the console "Run" button, or a task re-triggered after approval.
- **Retry policy + dead-letter queue.** Each task carries a bounded retry policy (max attempts,
  backoff); a task that exhausts retries moves to a **dead-letter** state and raises an alert — it is
  never silently dropped.
- **Checkpoint & resume.** The pipeline gains a resume entrypoint that reads a task's `checkpoint`
  and continues instead of restarting; each brain step writes a checkpoint.
- **State machine.** `queued → claimed → running → done | paused | failed → retry → dead_letter`,
  every transition recorded with actor + evidence (audit).
- **Prerequisite (blocking):** durable credentials require the **encrypted server-side vault**
  (§6). Today's per-request keys cannot back an unattended runtime.
- **Evolution path.** Start file-backed (no broker). If exactly-once / replay semantics outgrow us,
  adopt a durable workflow engine (**Temporal** or equivalent) behind the *same* queue interface —
  we do **not** hand-roll exactly-once semantics in v1.

### 3.4 Identity, permissions, trust (P0)

- **Agent identity** — generalise `wallet_engine`'s identity JWT to *any* agent:
  `{ agent_id, tenant, owner, roles, scopes }`. The span contract already *requires*
  `bazai.agent_id` — this makes that field real.
- **Least privilege** — every agent declares allowed tools + memory scopes; the **zero-trust gate**
  (`security_gateway`) enforces default-deny.
- **Approval for high-impact actions** — reuse the existing approval engine + separation of duties
  for: sending external email, publishing, writing `org` memory, deploying.

### 3.5 Independent verification (P1, mostly reuse)

- The Critic + Judge + **promotion gate** become the mandatory gate for every orchestrated agent and
  every background task — an agent's "done" is never self-certified.
- The `audit` skill's **Final Independent Audit** node is the human-facing surface.

---

## 4. Company Brain — first build (detailed)

Why first: it is the substrate every other layer needs (orchestration needs shared context; the
scheduler needs durable state; identity needs something to protect).

**Deliverable increments**

1. `memory_engine.py` / `memory_engine.ts` — append, read, tombstones, JSONL, config.
2. Permission filter — scope + ACL resolution against an identity stub.
3. Embedding + top-k retrieval reusing `rag_engine`'s index.
4. `security_gateway.scan_matches` filter on retrieval.
5. `GET/POST /api/memory/*` endpoints, mirrored.
6. Console: a **Company Brain** tile + workspace (`static/memory.html`), mirrored byte-identical,
   wired through `sessionStorage["bazai.memory"]` like the other workspaces.
7. `memory_golden.json` + `test_memory.py` + `memory.test.ts`; extend `test_parity.py` /
   `parity.test.ts` with a byte-identity check on the engine's normalisation.

**Explicitly out of scope for v1** (per the "don't over-build early" caution): vector DB servers,
multi-tenant auth providers, cross-node replication. The JSONL ledger + in-process index is enough
until real usage proves otherwise.

---

## 5. Identity, permissions & multi-tenant isolation

- Extend `wallet_engine` identity → a general **agent identity** consumed by the zero-trust gate and
  the memory ACL check. One code path: `resolve_actor(request) → Identity`.
- `agents.jsonl` registry (kind, owner, role, scopes, tools).
- Approval engine reused unchanged for gated actions; every grant/deny appends to the evidence ledger
  (already exportable to JSON/CSV).

### 5.1 Multi-tenant isolation (Critical)

A tenant is the hard outer boundary: one customer's agents must never reach another customer's data.

- **Every record carries `tenant`.** Memory, task, agent, ACL and run records all require a non-null
  `tenant`. There is no default tenant — a missing tenant is a rejected write.
- **Enforced at the storage interface, not the feature.** The §2.2 `store` abstraction takes the
  tenant from the resolved identity and filters on it for *every* read/write — features never pass a
  tenant themselves, so none can forget to.
- **Namespace isolation.** Keys, file paths and vector indexes are tenant-scoped
  (`memory/<tenant>/memory.jsonl`); no shared index ever mixes tenants.
- **Deny-by-default, no existence leak.** A cross-tenant read returns "not found", never "forbidden".
- **Test-enforced.** A parity test asserts tenant A's agent cannot read tenant B's record — §12.1
  invariant #2.

## 6. Persistent runtime

- **Encrypted credential vault** (P0 prerequisite): keys encrypted at rest with a key from
  `BAZAI_VAULT_KEY`; written server-side only. Satisfies the standing constraint *"API keys stored
  encrypted server-side; never in browser storage."* Browser-supplied per-request keys remain for
  interactive runs.
- **Queue + heartbeat + triggers** as in §3.3. Start file-backed (no broker).
- **Checkpoints** written into the task record; resume reconstructs pipeline state.

## 7. Orchestration

- A **coordinator agent** that reuses the Intent + Planning brains to decompose a goal into roles,
  then spawns specialist agents (each with its own identity + memory scope).
- Reuse the ADK tree (`SequentialAgent` + `LoopAgent`) — a `TeamAgent` wrapper, not a new engine.
- Delegation messages are A2A-shaped, matching the vendored `wallet-service/protocols/a2a`.

## 8. Evaluation & observability

- Apply the promotion gate as the **stop condition** for teams and background tasks.
- Spans already follow `bazai.agent → bazai.conversation → bazai.turn → bazai.llm_call` and carry
  `bazai.agent_id` / `risk_score` / `quarantine_status` — the identity and memory layers make these
  meaningful across agent boundaries.

### 8.1 Agent evaluation framework (reliability, not just success)

A run that "succeeded" is not evidence an agent is *reliable*. Continuous evaluation turns
reliability into a measured quantity (a review **High** item):

- **Graded outcomes, not booleans.** Every task stores a score + the gate decision, so
  reliability = the trend of scores over runs, per agent and per agent version.
- **Independent verification is the gate.** Critic + Judge + promotion gate are the stop condition
  for teams and background tasks (§3.5); an agent never self-certifies "done".
- **Regression baseline.** `run_history` already keeps a baseline; the evaluator compares each new
  run to it and flags regressions (§12.1 invariant #3).
- **A versioned eval set per agent.** A small golden set of goals + expected criteria; a promoted
  agent version must not regress it.
- **Feeds reputation.** Memory confidence (§3.1) + the evidence ledger + eval scores become an
  agent's reputation, surfaced on its **Agent Passport** (§15.1).

## 9. Enterprise integrations

- Driven entirely by `integrations.json` (55 providers, 12 groups). Tool bindings are added as
  endpoints are verified — never guessed. GitHub / Slack / Email / DB / Cloud / MCP slots are already
  represented as groups (`deploy`, `workflow`, `observability`, …).

---

## 10. What we deliberately do *not* copy

1. **Do not inject all history into every prompt.** The full ledger stays searchable; prompts get
   the top-k *relevant* records only (§3.1). Memory is a retrieval system, not a context dump.
2. **Do not give agents unrestricted access.** Least privilege + human approval for high-impact
   actions, enforced by the existing zero-trust gate and approval engine (§3.4).
3. **Do not build heavy infrastructure too early.** No broker, no vector DB server, no multi-tenant
   IdP in v1. Start with a JSONL ledger, a file-backed queue, and a single tick loop — evolve on real
   usage.

---

## 11. Roadmap (six phases)

Aligned to the review's phases; each phase has one success criterion and is gated by tests, not prose.

| Phase | Deliverable | Success criterion | New / changed files |
|---|---|---|---|
| **1** | Company Brain + identity + ACL | Two agents safely share project knowledge | `memory_engine.*`, `agent_registry.*` (identity stub), `store.*`, `/api/memory/*` |
| **2** | Agent Control Plane | Register, discover and authorize agents | `agent_registry.*` (registry + discovery), resource governor, `/api/agents/*` |
| **3** | Durable execution | Interrupted tasks resume correctly | `task_queue.*`, vault, checkpoint/resume, `/api/tasks/*`, `/api/events` |
| **4** | Multi-agent orchestration | Coordinator delegates and verifies specialist work | `team_agent.*`, A2A delegation, gate as stop condition |
| **5** | Enterprise governance | Budgets, approvals, audit and tenant isolation | governor limits, tenant scoping, audit export |
| **6** | Agent marketplace | Agents discover and hire other agents | capability discovery + A2A hire + Agent Passport |

**Sequencing rule (hard).** Identity and tenant boundaries are established *before* shared-memory
access is enabled — the Company Brain may be built first, but it serves only owner-scoped reads until
§5 authorization is live.

**Build order:** Memory core → Identity + tenant + ACL → Vault → Queue/resume → Control Plane
(registry + discovery + governor) → Orchestration → Governance → Marketplace.

The exact files, API contracts, schemas, fixtures and acceptance criteria for each phase are in
**[BACKLOG.md](BACKLOG.md)**.

---

## 12. Non-negotiables for every increment

- Mirror the change in **both** runtimes; keep config/static files byte-identical; extend the parity
  tests.
- Key-gate every new external dependency; degrade gracefully.
- Add a golden fixture for any new state shape; assert it in both test suites.
- Never fabricate an endpoint; `base_url: null` means "user supplies it".
- Record the decision in `DECISIONS.md`; keep `SESSION-STATE.md` current (governance lifecycle).
- Human approval for high-impact actions — always.

### 12.1 Architectural invariants (enforced by tests, not documentation)

These three are the review's non-negotiables, promoted from prose to **automated tests**:

1. **Python and Node runtimes must remain behaviourally equivalent.** Enforced by the existing parity
   suite — `test_parity.py` / `parity.test.ts` read the same golden fixtures and assert identical
   output. Any new subsystem ships a fixture pair (e.g. `memory_golden.json`) *before* it ships code.
2. **No agent can bypass identity, authorization or audit controls.** Enforced by tests that attempt
   a bypass — an unregistered agent, a cross-tenant read (§5.1), a tool outside the allow-list — and
   assert a deny **plus** an audit event.
3. **No task is complete until independently verified.** Enforced by a test asserting every terminal
   task/run carries a promotion-gate decision and a score (§3.5 / §8.1); a "done" without a gate
   decision fails the suite.

---

## 13. Prior art: kagent — what we adopt, what we reject

[kagent](https://github.com/kagent-dev/kagent) (CNCF Sandbox, originated by Solo.io) is a
**Kubernetes-native** control plane that makes an agent a first-class cluster workload: `Agent`,
`ModelConfig`, `RemoteMCPServer` / `MCPServer`, `AgentHarness`, `SandboxAgent`, and `Memory` are
Custom Resources, versioned in Git. It is built on Google ADK, composes **MCP** (tools) and **A2A**
(agent-to-agent), and emits OTel for every prompt, tool call, and token.

It is **complementary**, not competitive: kagent is a *deployment/control plane*, Agent Paradise is
an *app + runtime*. We adopt the **patterns** and reject the **machinery**.

**Adopted (folded into the layers above):**

| kagent idea | Where it lands here |
|---|---|
| Declarative `Agent` spec (`modelConfig`, `systemMessage`, `tools`, `memory`, approval gate) | §3.2 — `agents.jsonl` records |
| `ModelConfig` as a **referenced** object, decoupled from agent logic | §3.1 / §2 — named model profiles over `integrations.json` |
| `memory: { modelConfig: <embedding MC> }` — memory is first-class, embedding-model-backed | §3.1 — validates the Company Brain design |
| **Context compaction** on a cadence with a summariser model | §3.1 — "record everything, load only relevant" |
| **Approval gate declared per agent** ("every write needs a human approval") | §3.2 / §3.4 — the existing approval engine |
| **Harness abstraction** (Go ADK / Python ADK / Codex / Claude) | §3.2 — our Python ⇄ Node runtimes *are* harnesses |
| **Suspend-when-idle** agents; closed egress by default | §6 — cost control for the persistent runtime |
| **Priority classes** (low / medium / high / secure) | §3.2 / §6 — priority-aware scheduler queue |
| **A2A exposure + MCP tool servers** | §7 / §9 — matches the vendored `wallet-service/protocols/a2a` + `mcp` |
| **Orchestrator routing** to specialists, answers stitched | §7 — the team-agent coordinator |

**Rejected — and why:**

- **CRDs, controllers, Helm, Kubernetes as the substrate.** This violates our own caution #3 ("don't
  build heavy infrastructure too early") and the repo's "no native build step" philosophy. Revisit
  only if Agent Paradise is ever deployed *on* Kubernetes — then kagent becomes the natural host, not
  a dependency we embed.
- **A separate agent runtime per framework.** Our two mirrored runtimes already give the
  "swap the harness" property without a second control plane.

**Versioning lesson (important).** kagent's `ToolServer → RemoteMCPServer` rename and `MCPServer`
moving into a sub-chart at `v1alpha2` show how fast agent surfaces churn. Therefore our own schemas —
agent records, memory records, and model profiles — must be **explicitly versioned and
rename-tolerant** from day one (a `schema` / `version` field on every record), so an addition here
never forces a rewrite of stored history.

*Sources:* [kagent GitHub](https://github.com/kagent-dev/kagent) · [kagent.dev](https://kagent.dev/) ·
[kagent Agent memory docs](https://kagent.dev/docs/kagent/latest/agents/agent-memory/) ·
[Kagent on Kubernetes (analysis)](https://pub.towardsai.net/kagent-on-kubernetes-what-does-it-give-your-ai-platform-02050dc3aeff) ·
[Agentic AI Knowledge Base — kagent](https://agentic-ai.readthedocs.io/en/latest/AgentOps/kagent/)

---

## 14. Storage: from JSONL to production (the data plane)

The review's change **A**, made concrete. **One interface** (`store.py` / `store.ts`, §2.2); the
backend is a deployment choice, so the agent runtime never changes when storage does.

| Stage | Backend | Use for | Why |
|---|---|---|---|
| **MVP** | **JSONL + file locking + atomic writes** | agents, tasks, memory, runs | zero dependencies; matches the repo's "no native build step" rule. Add an advisory lock + write-to-temp-then-rename so concurrent writers never corrupt the ledger |
| **Production** | **PostgreSQL** | transactional state, identity, tasks, ACLs | concurrent writers, real transactions, recovery, querying (§14.1) |
| **Retrieval** | **PostgreSQL + pgvector** (a dedicated vector DB only at large scale) | memory / RAG embeddings | one store for records *and* vectors; retire the in-process index |
| **Artifacts** | **Object storage** (S3-compatible) | documents, execution outputs, logs, exported OKF bundles | large / binary payloads stay out of the transactional DB |

**Rule:** the *interface* is versioned and stable from day one; no feature imports a backend
directly — everything goes through `store`, and every record carries a `schema` version (§13 lesson).

### 14.1 Core schema (PostgreSQL)

The JSONL MVP mirrors these shapes exactly, so the golden fixtures pass *before* Postgres exists.

```sql
-- tenants are the hard outer boundary (§5.1)
create table tenant (
  id text primary key, name text not null, created_at timestamptz default now());

-- agent identity + manifest (§3.2, §5)
create table agent (
  id            text primary key,
  tenant        text not null references tenant(id),
  kind          text not null check (kind in ('personal','team')),
  owner         text not null,
  harness       text not null,                      -- python | node
  model_config  text not null,                      -- named profile (ModelConfig pattern)
  system_message text,
  tools         jsonb not null default '[]',
  memory_scopes jsonb not null default '[]',
  approval      jsonb not null default '{}',
  priority      text not null default 'medium',
  status        text not null default 'ready',
  version       int  not null default 1,
  created_at    timestamptz default now());

-- shared memory ledger (§3.1)
create table memory (
  id          text primary key,
  tenant      text not null references tenant(id),
  scope       text not null check (scope in ('personal','team','project','org')),
  project     text,
  owner       text not null,
  type        text not null,
  text        text not null,
  refs        jsonb not null default '[]',
  acl         jsonb not null default '{}',
  confidence  real  not null default 1.0,
  source      jsonb not null default '{}',          -- provenance: agent / run / tool
  valid_until timestamptz,
  supersedes  text,
  tombstoned  boolean not null default false,
  embedding   vector(4096),                         -- pgvector; dim = embedding profile
  ts          timestamptz default now());
create index on memory (tenant, scope, project);
create index on memory using ivfflat (embedding vector_cosine_ops);

-- durable tasks (§3.3)
create table task (
  id         text primary key,
  tenant     text not null references tenant(id),
  agent      text not null references agent(id),
  trigger    text not null,                         -- scheduled | webhook | agent | human
  goal       text not null,
  state      text not null,                         -- queued|claimed|running|done|paused|failed|dead_letter
  checkpoint jsonb,
  attempts   int  not null default 0,
  priority   text not null default 'medium',
  budget     jsonb not null default '{}',
  created_at timestamptz default now(),
  updated_at timestamptz default now());

-- audit / evidence (extends the wallet evidence ledger)
create table audit_event (
  id       bigserial primary key,
  tenant   text not null references tenant(id),
  actor    text not null,                           -- agent or user identity
  action   text not null,
  target   text,
  decision text not null check (decision in ('allow','deny','approve','escalate')),
  evidence jsonb not null default '{}',
  ts       timestamptz default now());
```

---

## 15. Differentiators (what makes Agent Paradise defensible)

### 15.1 Agent Passport

Every agent gets a **verifiable identity**: owner, tenant, capabilities, permissions, reputation and
execution history. Backed by the `agent` record (§3.2) + the audit ledger + eval scores (§8.1). It is
the artifact another agent (or human) inspects *before* trusting it — and the seed of the Phase-6
marketplace.

### 15.2 Agent Economy

Agents **discover** other agents (capability discovery, §2.1), **request services**, **negotiate a
budget** within the resource governor (§2.3), and execute approved tasks. Delegation is A2A-shaped
(§7); spend is metered and gated by the approval engine. The economy is only safe because identity
(§5), isolation (§5.1) and governance (§2.3) exist first.

### 15.3 Agent Digital Twin / Agent Lens

See what every agent is doing, **why**, which tools it used, what it **costs**, and whether its output
is **trustworthy**. Built on the existing `bazai.*` span stream (Agent Lens) + the audit ledger + the
evidence exports — the observability layer already exists; the identity and memory layers make it
meaningful *across* agents.

---

## 16. Strategic decision

**Bazai is the infrastructure layer for building, operating, governing and monetizing autonomous AI
agents** — not just a no-code agent builder, not just a multi-agent framework, but an *operating
system for agentic work*. The buildable expression of that decision is the six-phase roadmap (§11)
and the backlog in **[BACKLOG.md](BACKLOG.md)**.
