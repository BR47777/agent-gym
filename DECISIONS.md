# Bazai Paradise — Architecture Decision Record (ADR) Log

> **Companion to [AGENT-PARADISE.md](AGENT-PARADISE.md).** The master blueprint references a
> `DECISIONS.md` governance file (see its §1 and §12, and the Definition of done in
> [BACKLOG.md](BACKLOG.md)); this is that file. Every durable, cross-cutting decision lands here as a
> numbered ADR so the rationale is traceable and a contract change is never silent.
>
> **Owned by the Chief Architect** (see [ENGINEERING.md](ENGINEERING.md) §1). Agents may propose an
> ADR; only the coordinator accepts it. See [COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md) §2.

---

## 0. How to record a decision

- **Id:** `ADR-<n>`, numbered in the order decisions were made. **Ids are permanent** — never reuse
  or renumber; a superseded ADR stays in the log with `Status: Superseded by ADR-<m>`.
- **Status:** `Accepted` · `Superseded by ADR-<m>` · `Deprecated`.
- **Every accepted decision** states its context, the decision, and the consequences.
- **A contract change is an ADR event.** Changing a frozen interface
  ([API.md](API.md)) or a record shape ([BACKLOG.md](BACKLOG.md)) requires an ADR **and** an update to
  the contract doc **in the same change** (see [ENGINEERING.md](ENGINEERING.md) §4 and §9).
- The **companion progress log** is `SESSION-STATE.md` (per-session state, per the governance
  lifecycle in AGENT-PARADISE.md §1/§12). *Known gap:* that file is not yet created; decisions are
  currently captured here only.

---

## ADR-001 — Python and Node are co-equal runtimes

**Status:** Accepted

**Context.** The product ships two identical runtimes — Python (`agentui/`, FastAPI :8000) and
Node/TS (`agentui-node/`, `node:http` :8787 via `tsx`). Users may run either.

**Decision.** The two runtimes are **twins**: identical control flow, identical state, identical SSE
protocol, identical constants and rounding. Config/static files are **byte-identical** and verified
with `Get-FileHash -Algorithm MD5` (every mirrored pair `Count 2`). A Python change always ships its
Node twin in the same change.

**Consequences.** Invariant **I1** (Python ⇄ Node behaviourally equivalent) is test-enforced by the
parity suites over the shared golden fixtures. Mirrored pairs (`agentui/<x>.py` ⇄
`agentui-node/src/<x>.ts`) are one unit of ownership (see COMPONENT_OWNERSHIP.md §3).

---

## ADR-002 — The nine-brain pipeline is the execution model

**Status:** Accepted

**Context.** The agent loop is the nine-brain pipeline: Intent → Planning → (Reasoning → Knowledge →
Tool/Action → Execution → Critic → Judgement → Evolution), with loop optimizations (dependency graph
+ upstream revalidation, layered memory compaction, pre-stop verification — see [SKILL.md](SKILL.md)
§1.1).

**Decision.** Keep all nine brains and their order intact. New capabilities are added as **brains,
skills or engines around the pipeline**, not by replacing or short-circuiting it. The pipeline is
mirrored per ADR-001.

**Consequences.** `agent_gym.py` ⇄ `gym.ts` stay the orchestration core (WS-3). Deterministic
pre-stop verification is the seed of invariant **I3**.

---

## ADR-003 — Durable execution is built natively; no external orchestrator

**Status:** Accepted

**Context.** Durable agent execution (checkpoints, resume, task leases) could be built on an external
orchestration engine (Temporal, Inngest) or natively on the existing store.

**Decision.** Build durability **natively on the existing tenant-scoped JSONL store** — `task_queue.*`,
`vault.*`, `resource_governor.*`, plus the append-only run ledger. **Do not** adopt Temporal, Inngest
or any overlapping orchestration engine. Rationale: keep the twin-runtime contract (ADR-001) simple,
avoid mirroring a third-party engine in two languages, and reuse the store already in the tree.

**Consequences.** Durable primitives ship as first-class engines with golden fixtures
(`tasks_golden.json`, `vault_golden.json`, `governor_golden.json`) asserted in both suites. Recorded
as the Phase-3 architecture decision in [BACKLOG.md](BACKLOG.md).

---

## ADR-004 — Identity and tenant isolation precede shared-memory access

**Status:** Accepted

**Context.** The Company Brain (shared memory) is a P0 build, but multi-tenant isolation (§5.1) is
critical.

**Decision.** Establish **identity + tenant boundaries before** shared-memory access is enabled. The
Company Brain may be built first, but it serves only **owner-scoped** reads until authorization is
live. This is a **hard sequencing rule** (S1/S2 in [DEPENDENCY_MAP.md](DEPENDENCY_MAP.md)).

**Consequences.** Invariant **I2** (no agent bypasses identity/authz/audit) is test-enforced by
bypass attempts (unregistered agent, cross-tenant read, tool outside the allow-list) that must yield a
deny **plus** an audit event.

---

## ADR-005 — Enterprise governance/observability lives inside Agent Lens & Agent Telemetry

**Status:** Accepted

**Context.** The enterprise-agent-quality material (governance, observability, the four bounds)
could become a new standalone agent or be folded into existing surfaces.

**Decision.** Fold it **into Agent Lens and Agent Telemetry** — not a separate agent. Adopt the four
bounds and a bottleneck classifier with P0–P2 priorities. UI surface = both (console + standalone).

**Consequences.** `telemetry_engine.*` / `agent_telemetry.*` (WS-9) own the four-bound classification;
`telemetry_golden.json` pins it in both suites.

---

## ADR-006 — Voice intelligence: evaluation first, data later

**Status:** Accepted

**Context.** Voice work spans evaluation (now) and a speech-data business (later).

**Decision.** **Evaluation now, data later** — build the Voice Agent Evaluation Engine and the
Speech Annotation Platform as a full-stack pilot; defer the multimodal speech-dataset business.
Legal rule recorded: *permission to record someone is not automatically permission to sell their
voice or use it for voice cloning.*

**Consequences.** `voice_golden.json` asserts voice evaluation + benchmark + consent chain in both
suites (WS-6/WS-8 boundary).

---

## ADR-007 — Music generation: local resource engine + provider wiring

**Status:** Accepted

**Context.** Music generation references (`Kilo-Loco/runpod-yue2`, `multimodal-art-projection/YuE`)
could be a fully hosted engine or a local engine with provider wiring.

**Decision.** Ship a **local resource engine + provider wiring**: a song-plan/job-stage/take-scoring
engine that runs locally and wires to a provider when keys are present (key-gated, per the
non-negotiables).

**Consequences.** `music_golden.json` pins song plan + job stages + take scoring in both suites.

---

## ADR-008 — The parallel coding-agent workflow is internal engineering methodology

**Status:** Accepted

**Context.** The multi-agent development newsletter describes coordinating many coding agents
(worktrees, frozen contracts, independent verification). It could be exposed as a customer-facing
Bazai feature.

**Decision.** The parallel coding-agent workflow is our **internal engineering methodology** — it is
**not** a customer-facing Bazai feature. The product stays the product; this is the factory.
Documented as [ENGINEERING.md](ENGINEERING.md).

**Consequences.** No product surface, API or UI is created for the multi-agent workflow. It governs
*how* WS-1…WS-12 are staffed and merged, nothing else. (Cited from ENGINEERING.md §0.)

---

## ADR-009 — Agent-friendly discovery stack on both runtimes

**Status:** Accepted

**Context.** External agents need machine-readable entry points.

**Decision.** Ship the discovery stack on **both** runtimes: `/.well-known/ai-catalog.json`,
`agent-card.json`, `mcp.json`, `oauth-authorization-server`, `oauth-protected-resource`,
`security.txt`, `robots.txt`, `/llms.txt`, `/auth.md`, custom `/openapi.json` (native spec parked at
`/api/openapi-native.json`) and `/api/discovery`, plus a JSON-RPC `/mcp` endpoint (14 read-only
tools). Every surface is byte-identical across runtimes.

**Consequences.** `discovery_golden.json` + parity suites assert every surface and the MCP envelope.
CI smoke-tests boot + all 11 discovery surfaces + `POST /mcp tools/list` on both runtimes.

---

## ADR-010 — CI enforces the invariants on every push

**Status:** Accepted

**Context.** The invariants I1/I2/I3 must be enforced mechanically, not by convention.

**Decision.** CI (`.github/workflows/ci.yml`) runs three jobs — `python` (pytest + boot/discovery/MCP
smoke), `node` (typecheck + test + the same smoke), and `web` (A2UI build). `main` only advances
through the integration gate ([ENGINEERING.md](ENGINEERING.md) §7).

**Consequences.** A red job blocks merge. The smoke doubles as the end-to-end check that both
runtimes boot and serve identical surfaces.

---

## ADR-011 — Consolidated the multi-agent deliverables onto the existing docs

**Status:** Accepted

**Context.** The newsletter names eight standing artifacts (MASTER_ARCHITECTURE, API_CONTRACTS,
COMPONENT_OWNERSHIP, DEPENDENCY_MAP, IMPLEMENTATION_BACKLOG, TEST_STRATEGY, INTEGRATION_REPORT,
ARCHITECTURE_DECISIONS). Several already exist in this repo under different names.

**Decision.** **Consolidate** — create only the genuinely-new maps and cross-link the rest, with no
duplicate docs:

| Newsletter deliverable | Home in this repo | Status |
|---|---|---|
| Master architecture | [AGENT-PARADISE.md](AGENT-PARADISE.md) (+ [ARCHITECTURE.md](ARCHITECTURE.md)) | exists |
| API contracts | [API.md](API.md) | exists |
| Implementation backlog | [BACKLOG.md](BACKLOG.md) | exists |
| Architecture decisions | [DECISIONS.md](DECISIONS.md) | **new — this ADR log** |
| Component ownership | [COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md) | **new** |
| Dependency map | [DEPENDENCY_MAP.md](DEPENDENCY_MAP.md) | **new** |
| Test strategy | [TEST_STRATEGY.md](TEST_STRATEGY.md) | **new** |
| Integration report | [INTEGRATION_REPORT.md](INTEGRATION_REPORT.md) | **new — per release** |

**Consequences.** The methodology addendum lives in [ENGINEERING.md](ENGINEERING.md); its §11 points
at exactly the homes above. (Cited from ENGINEERING.md §11.)
