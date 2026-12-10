# Bazai Paradise — Dependency Map

> Owned by: **Chief Architect.** Read with [ENGINEERING.md](ENGINEERING.md) §10 (execution strategy),
> [COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md) and [AGENT-PARADISE.md](AGENT-PARADISE.md) §11.
> This map answers one question before parallel work starts: **what must exist before this can be
> built?**

---

## 1. Hard sequencing rules (non-negotiable)

These are ordering constraints, not preferences. Violating them produces rework or, worse,
cross-tenant data exposure.

| # | Rule | Reason |
|---|---|---|
| S1 | `store` (WS-4) **before** anything durable | Every durable component writes through the tenant-scoped store |
| S2 | Identity/tenant (WS-8 + WS-4) **before** shared-memory access (WS-6) | The Company Brain may be built first but serves owner-scoped reads only until authorization is live |
| S3 | `vault` (WS-4) **before** unattended execution | Per-request browser keys cannot back a background runtime |
| S4 | `task_queue` + checkpoint (WS-4) **before** orchestration (WS-3 team agent) | A coordinator's delegated steps must be resumable |
| S5 | Control plane (WS-5) **before** marketplace (Phase 6) | Agents must be registered, discoverable and authorized before they can hire |
| S6 | Contracts frozen **before** parallel implementation (WS-12 gate) | The single largest source of integration failure |

---

## 2. Workstream dependency graph

```mermaid
flowchart TD
    WS8["WS-8 Identity & Security<br/>wallet_engine · security_gateway"]
    WS4["WS-4 Durable runtime<br/>store · vault · task_queue · run_history"]
    WS9["WS-9 Observability<br/>telemetry · agent_telemetry"]
    WS11["WS-11 Governance<br/>resource_governor · tenant · audit"]
    WS6["WS-6 Memory & Knowledge<br/>rag_engine · memory_engine"]
    WS5["WS-5 Control plane<br/>agent_registry"]
    WS3["WS-3 Runtime & orchestration<br/>agent_gym · team_agent"]
    WS7["WS-7 Models & tools<br/>integrations · model_registry"]
    WS10["WS-10 Evaluation<br/>critic · judge · gate"]
    WS2["WS-2 Frontend<br/>static/** · web/**"]
    WS1["WS-1 Developer platform<br/>packaging · discovery"]

    WS4 --> WS8
    WS4 --> WS9
    WS4 --> WS11
    WS8 --> WS6
    WS4 --> WS6
    WS8 --> WS5
    WS6 --> WS5
    WS5 --> WS3
    WS7 --> WS3
    WS4 --> WS3
    WS9 --> WS10
    WS3 --> WS10
    WS1 --> WS2
    WS3 --> WS2
    WS5 --> WS2
    WS6 --> WS2
```

Solid arrows = **build dependency** (the target needs the source to exist first).

---

## 3. Phase → workstream critical path

Derived from [AGENT-PARADISE.md](AGENT-PARADISE.md) §11 and the build order in
[BACKLOG.md](BACKLOG.md).

| Phase | Deliverable | Workstreams | Depends on |
|---|---|---|---|
| B-0 | Cross-cutting foundations | WS-4 (`store`), WS-8 (`resolve_actor`) | — |
| 1 | Company Brain + identity + ACL | WS-6, WS-8 | B-0 (S1, S2) |
| 2 | Agent control plane | WS-5, WS-11 (`resource_governor`) | Phase 1 |
| 3 | Durable execution | WS-4 (`vault`, `task_queue`) | B-0 (S3) |
| 4 | Multi-agent orchestration | WS-3 (`team_agent`), WS-10 | Phases 2–3 (S4) |
| 5 | Enterprise governance | WS-11 (limits, tenant, audit export) | Phases 2–4 |
| 6 | Agent marketplace | WS-5 (discovery), WS-3 (A2A hire) | Phase 5 (S5) |

**Critical path:** `store` → `resolve_actor`/tenant → `vault` → `task_queue`/checkpoint →
control plane → orchestration → governance → marketplace.

---

## 4. What can run in parallel

Given the graph above, these workstreams are **independent of each other** and can be developed
concurrently once their upstream (if any) is frozen:

| Track | Workstreams | Shared dependency to freeze first |
|---|---|---|
| A | WS-9 (observability), WS-11 (governor) | `store` (WS-4) |
| B | WS-6 (rag/memory), WS-7 (integrations/models) | `store` + identity (WS-8/WS-4) |
| C | WS-1 (packaging), WS-2 (frontend) | API contracts in [API.md](API.md) |
| D | WS-12 (test harness, fixtures) | Nothing — starts first |

**Must be sequential:** WS-3 team agent depends on WS-5 control plane, which depends on WS-6 + WS-8.

---

## 5. Current status (baseline)

Shipped (from [BACKLOG.md](BACKLOG.md)):

- **WS-4** — `store`, `vault`, `task_queue`, `run_history` ✅
- **WS-8** — `wallet_engine` (`resolve_actor`), `security_gateway`, `decision_engine` ✅
- **WS-11** — `resource_governor` ✅ (tenant isolation via `store` ✅)
- **WS-6/7/9** — `rag_engine`, `ocr_engine`, `integrations`, `model_registry`, `telemetry_engine` ✅
- **WS-1/2** — discovery surfaces, console workspaces, packaging, CI ✅

Not yet built (blockers for later phases):

- **WS-5** — `agent_registry.*` (Phase 2) — blocks orchestration & marketplace
- **WS-6** — `memory_engine.*` (Phase 1) — waits on identity/tenant (S2)
- **WS-3** — `team_agent.*` (Phase 4) — waits on control plane (S4/S5)
- **WS-11** — audit export (Phase 5)

---

## 6. Blocker protocol

When a workstream is blocked (a dependency is not yet built):

1. The agent **stops at its ownership boundary** — it does not implement the dependency.
2. It records the blocker: workstream, missing artifact, expected interface, and the test it cannot
   write yet.
3. The coordinator either reorders the work, or assigns the dependency to its owner.
4. **Never** stub a dependency by editing another workstream's files (§5 of
   [ENGINEERING.md](ENGINEERING.md)).
