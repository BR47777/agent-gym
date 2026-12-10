# Bazai Paradise — Integration Report

> Owned by: **Chief Architect** / integration coordinator. Produced at step 10 of the integration gate
> in [ENGINEERING.md](ENGINEERING.md) §7. Cross-checked against [TEST_STRATEGY.md](TEST_STRATEGY.md)
> §6 and [COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md).
>
> **Why this exists.** *A component passing independently does not prove the platform works.* This
> report records the evidence that the **merged** tree passed the gate — not that a workstream said
> its branch was done.

**Status legend:** `PASS` · `FAIL` · `N/A` · `BLOCKED`.

---

## 1. Template (one block per release)

```
## Release <version> — <name>

- **Date:** <yyyy-mm-dd>
- **Coordinator:** <name/role>
- **Branches merged:** <branch …>  (worktree → feature branch)
- **Contract changes:** none | ADR-<n> (doc updated in the same change)
- **Verdict:** PASS | FAIL

| Gate step (ENGINEERING §7)        | Result | Evidence |
|---|---|---|
| 1. Agent plans reviewed           |        |          |
| 2. Code diffs inspected           |        |          |
| 3. New/modified tests reviewed    |        |          |
| 4. Unapproved file changes        | none   |          |
| 5. Branches merged                |        |          |
| 6. Contract inconsistencies       | none   |          |
| 7. All tests on merged tree       |        | counts   |
| 8. Integration + e2e smoke        |        |          |
| 9. Security + dependency checks   |        |          |
| 10. This report                   | PASS   | —        |

| Ownership | File | Owner (WS) | Touched by other WS? |
|---|---|---|---|
|           |      |            | no                  |

- **Parity (I1):** MD5 pairs `Count 2` — <n>/<n> · parity suites green
- **I2 (no bypass):** PASS   **I3 (verified-only terminal):** PASS
- **Mutation (relevant rows):** M… verified
- **Sign-off:** <coordinator> — <date>
```

---

## 2. Instance — Release 1.7.0, Durable Agent Runtime (Phase 3)

- **Date:** 2026-12-10
- **Coordinator:** Chief Architect
- **Branches merged:** `feature/runtime` (WS-4) — vault · task queue · resource governor
- **Contract changes:** none to existing interfaces; **new** routes added per [API.md](API.md)
  "Durable Agent Runtime" and [BACKLOG.md](BACKLOG.md) Phase 3 (native durability — ADR-003)
- **Verdict:** **PASS**

| Gate step (ENGINEERING §7) | Result | Evidence |
|---|---|---|
| 1. Agent plans reviewed | PASS | Phase-3 plan: `vault.*`, `task_queue.*`, `resource_governor.*` + routes |
| 2. Code diffs inspected | PASS | 3 new mirrored engines (py ⇄ ts) + server routes + docs |
| 3. New/modified tests reviewed | PASS | new `test_vault/store/tasks/resources.py` ⇄ `vault/store/tasks/resources.ts` |
| 4. Unapproved file changes | none | only WS-4 files + coordinator-owned docs |
| 5. Branches merged | PASS | into `main` |
| 6. Contract inconsistencies | none | routes match the API.md tables |
| 7. All tests on merged tree | PASS | Python **310 passed**; Node **285 passed / 0 fail**; `tsc --noEmit` clean |
| 8. Integration + e2e smoke | PASS | both runtimes boot; 11 discovery surfaces + `POST /mcp tools/list` OK |
| 9. Security + dependency checks | PASS | no secret to browser; `grep` of live responses clean |
| 10. This report | PASS | this section |

**New engines & ownership (all WS-4):**

| File (Python ⇄ Node) | Golden fixture | Owner |
|---|---|---|
| `vault.py` ⇄ `vault.ts` | `vault_golden.json` | WS-4 |
| `task_queue.py` ⇄ `task_queue.ts` | `tasks_golden.json` | WS-4 |
| `resource_governor.py` ⇄ `resource_governor.ts` | `governor_golden.json` | WS-4 |
| `store.py` ⇄ `store.ts` (extended) | `store_golden.json` | WS-4 |

**Routes (mirrored, both runtimes):** `POST/GET /api/vault/{put,list,delete}` ·
`POST/GET /api/tasks` · `POST|GET /api/tasks/:id` (+ `/resume`) · `POST /api/events` ·
`GET /api/governor/meta` · `POST /api/governor/{limits,check,accrue}`.

**Live smoke (isolated ports + temp store):** vault put/list with **no secret leaked**; governor
clamp `99999999 → 200000`; `POST /api/tasks` → **400** without a tenant; webhook redelivery of
`evt-1` returns the **same** task id (idempotent); scheduler heartbeat auto-claimed a queued task as
`actor: scheduler`.

**Invariants:**

- **I1 (parity):** all mirrored config/static pairs MD5-identical (`Count 2`); `test_parity.py` ⇄
  `parity.test.ts` green over all 11 fixtures.
- **I2 (no bypass):** task create/claim/read all require a resolved actor; missing tenant → 400
  (`WalletError`), never a silent 500.
- **I3 (verified-only terminal):** `test_tasks.py` ⇄ `tasks.test.ts` assert every terminal state
  carries a gate decision; the state machine is
  `queued → claimed → running → done|paused|failed → retry → dead_letter`.

**Mutation (relevant rows verified):** M3 (disable lease expiry) → `tasks` suite red; M5 (ignore
idempotency key) → duplicate-execution test red; M6 (bypass budget limit) → `resources` suite red;
all reverted.

**Sign-off:** Chief Architect — 2026-12-10. Verdict **PASS**; `main` advanced.
