# Bazai Paradise — Component Ownership Map

> Owned by: **Chief Architect.** Read with [ENGINEERING.md](ENGINEERING.md) §2–§3 and
> [DEPENDENCY_MAP.md](DEPENDENCY_MAP.md). This file is the **gate** for §9 ("ownership rules
> respected"): a change touching a file outside the author's workstream is rejected.

---

## 0. The ownership rule

- **One workstream owns a bounded set of files.** No file has two owners.
- **Mirrored pairs are one unit.** `agentui/<x>.py` and `agentui-node/src/<x>.ts` are owned by the
  **same** workstream — they must stay behaviourally identical (invariant I1).
- **Shared/contended files** (§2) are coordinator-edited or serialized; see the rules there.
- **A workstream never edits another workstream's files** to make its tests pass — it files a blocker.
- New workstreams are added **with their file set** before work starts, never mid-flight.

---

## 1. Workstream → file map

Legend: **py** = Python runtime, **ts** = Node twin (byte-for-byte behaviour), **(planned)** = not yet
built, tracked in [BACKLOG.md](BACKLOG.md).

### WS-1 — Developer platform & packaging

| Path | Notes |
|---|---|
| `dev.ps1`, `docker-compose.yml` | Local dev + compose entry points |
| `agentui/Dockerfile`, `agentui-node/Dockerfile`, `*.dockerignore` | Container builds |
| `.gitignore`, `.env.example` | Repo hygiene + env template |
| `agentui/requirements.txt`, `agentui-node/package.json`, `agentui-node/tsconfig.json` | Dependency pins |
| `agentui/web/build.mjs`, `agentui/web/package.json`, `agentui/web/tsconfig.json` | A2UI web build |
| `agentui/envfile.py` ⇄ `agentui-node/src/envfile.ts` | `.env` loader (no keys in browser) |
| `agentui/discovery.py` ⇄ `agentui-node/src/discovery.ts` | Agent-facing discovery surfaces |
| `agentui/discovery.json`, `agentui/discovery/**` (mirrored to `agentui-node/`) | Discovery source of truth |

### WS-2 — Product frontend (console & workspaces)

| Path | Notes |
|---|---|
| `agentui/static/index.html`, `landing.html` | Main console pages |
| `agentui/static/rag.html`, `security.html`, `decisions.html`, `vision.html`, `voice.html`, `music.html`, `wallet.html`, `observability.html` | Module workspaces |
| `agentui/static/a2ui-surface.css`, `a2ui-surface.js`, `module-chat.js` | Shared UI runtime |
| `agentui/web/src/mount.tsx`, `agentui/web/src/styles.css` | A2UI React/Lit mount |
| ↳ **all of the above mirrored byte-identical into `agentui-node/static/`** | invariant I1 |

### WS-3 — Agent runtime & orchestration

| Path | Notes |
|---|---|
| `agentui/agent_gym.py` ⇄ `agentui-node/src/gym.ts` | Nine-brain pipeline (Intent→Evolution) |
| `agentui/a2ui_ui.py` ⇄ `agentui-node/src/a2ui.ts` | A2UI surface + governance messages |
| `team_agent.*` | **(planned)** coordinator wrapper over ADK `SequentialAgent`/`LoopAgent` |

### WS-4 — Durable runtime & execution

| Path | Notes |
|---|---|
| `agentui/task_queue.py` ⇄ `agentui-node/src/task_queue.ts` | Ledger, leases, fencing, checkpoints, state machine |
| `agentui/vault.py` ⇄ `agentui-node/src/vault.ts` | Encrypted credential vault (B-3.1) |
| `agentui/store.py` ⇄ `agentui-node/src/store.ts` | Tenant-scoped JSONL store (B-0.1) |
| `agentui/run_history.py` ⇄ `agentui-node/src/run_history.ts` | Run outcomes + regression baseline |
| ↳ scheduler loop (in `app.py` / `server.ts`) | 5 s heartbeat; claims due tasks, reclaims leases |

### WS-5 — Agent control plane

| Path | Notes |
|---|---|
| `agent_registry.*` | **(planned)** agent manifests, discovery, quarantine, passport (B-2.1–B-2.4) |

### WS-6 — Memory & knowledge

| Path | Notes |
|---|---|
| `agentui/rag_engine.py` ⇄ `agentui-node/src/rag_engine.ts` | Extract → chunk → embed → hybrid search → OKF |
| `agentui/ocr_engine.py` ⇄ `agentui-node/src/ocr_engine.ts` | OCR backend + document extraction |
| `memory_engine.*` | **(planned)** Company Brain ledger + ACL (B-1.1–B-1.5) |

### WS-7 — Models & tools / integrations

| Path | Notes |
|---|---|
| `agentui/integrations.py` ⇄ `agentui-node/src/integrations.ts` | Registry loader (groups/providers) |
| `agentui/integrations.json` (mirrored to `agentui-node/`) | 55 providers, 12 groups |
| `agentui/model_registry.py` ⇄ `agentui-node/src/model_registry.ts` | Catalog, dig, refresh |

### WS-8 — Identity & security

| Path | Notes |
|---|---|
| `agentui/wallet_engine.py` ⇄ `agentui-node/src/wallet_engine.ts` | Identity JWT, `resolve_actor`, trust fabric, approvals |
| `agentui/security_gateway.py` ⇄ `agentui-node/src/security_gateway.ts` | Zero-trust gate, injection/scan |
| `agentui/decision_engine.py` ⇄ `agentui-node/src/decision_engine.ts` | Decision routing/score/predicate |
| `wallet-service/**` | Vendored payment-trust reference service (standalone; A2A/A2UI protocol sources) |

### WS-9 — Observability & telemetry

| Path | Notes |
|---|---|
| `agentui/agent_telemetry.py` ⇄ `agentui-node/src/telemetry.ts` | `bazai.*` span contract, Agent Lens, governance signals |
| `agentui/telemetry_engine.py` ⇄ `agentui-node/src/telemetry_engine.ts` | Four-bound bottleneck classification |

### WS-10 — Evaluation & reliability

| Path | Notes |
|---|---|
| `agent_gym.py` critic/judge/gate (shared ownership with WS-3 — see §2) | Promotion gate as stop condition |
| `run_history.*` baselines (shared ownership with WS-4) | Regression detection |
| `task_queue.*` invariants (shared ownership with WS-4) | I3 gate-required-before-done |

### WS-11 — Enterprise admin & governance

| Path | Notes |
|---|---|
| `agentui/resource_governor.py` ⇄ `agentui-node/src/resource_governor.ts` | Budgets, allowlists, allow/degrade/pause (B-2.5) |
| tenant isolation in `store.*`, audit collection in `store.*` | Invariant I2, `decision:"deny"` events |
| audit export (planned) | `GET /api/audit/export` (B-5.3) |

### WS-12 — Testing & release engineering

| Path | Notes |
|---|---|
| `.github/workflows/ci.yml` | 3 jobs: Python pytest + smoke, Node typecheck + test + smoke, Web build |
| `agentui/tests/**` (19 suites) | pytest |
| `agentui-node/test/**` (17 suites) | node:test via `tsx` |
| `tests/fixtures/*.json` (11 fixtures) | Shared golden fixtures (parity contract) |
| `agentui/pytest.ini` | pytest config (suite lives in `agentui/`, not repo root) |

---

## 2. Shared / contended files (serialize these)

These files are touched by many workstreams. **Only the coordinator edits them**, or edits are
serialized (one agent at a time, rebased):

| File | Contended because | Rule |
|---|---|---|
| `agentui/app.py` ⇄ `agentui-node/src/server.ts` | Every feature adds routes | One feature at a time; append in its own numbered comment section; rebase before push |
| `agentui/agent_gym.py` ⇄ `gym.ts` | Pipeline + eval both touch it | WS-3 primary; WS-10 proposes changes via the coordinator |
| `README.md`, `API.md`, `BACKLOG.md`, `AGENT-PARADISE.md`, `DECISIONS.md` | Documentation | Coordinator-owned; agents propose text |
| `tests/fixtures/*.json` | Consumed by **both** runtimes | Additive only; regenerating a fixture is a coordinator-approved event |
| `agentui/static/**` ⇄ `agentui-node/static/**` | Must stay byte-identical | Owned by WS-2; MD5-verified after every change |

---

## 3. The mirror contract (applies to every owner)

Every engine owner is responsible for **both** sides of the mirror. For each component:

- `agentui/<x>.py` ⇄ `agentui-node/src/<x>.ts` — identical behaviour, identical constants, identical
  rounding helpers (`floor(v*1000+0.5)/1000` style), identical error text.
- A golden fixture under `tests/fixtures/` for any new state shape, asserted by a pytest suite **and**
  a node:test suite.
- Config/static files copied **byte-identical**, verified with `Get-FileHash -Algorithm MD5`
  (every pair reports `Count 2`).

Failure to hold the mirror breaks invariant I1 and fails the integration gate (§7 of
[ENGINEERING.md](ENGINEERING.md)).
