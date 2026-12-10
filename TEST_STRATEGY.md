# Bazai Paradise — Test Strategy

> Owned by: **Chief Architect.** Read with [ENGINEERING.md](ENGINEERING.md) §6 (mutation testing) and
> §8 (shared test strategy), [BACKLOG.md](BACKLOG.md) (definition of done + Appendix A inventory) and
> [COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md) (WS-12 owns `tests/**` and CI).
>
> **Rule (ENGINEERING.md §8).** Every important requirement maps to at least one **executable** test.
> A requirement with no test is not done — it is a draft. "The agent said it passes" is not evidence.

---

## 0. Where the tests live

| Kind | Home | Run from | Command |
|---|---|---|---|
| Python suite (19 files) | `agentui/tests/` | `agentui/` | `py -3 -m pytest tests -q` |
| Python config | `agentui/pytest.ini` | `agentui/` | (auto-loaded) |
| Node suite (17 files) | `agentui-node/test/` | `agentui-node/` | `pnpm test` |
| Node typecheck | — | `agentui-node/` | `pnpm run typecheck` |
| Web build | `agentui/web/` | `agentui/web/` | `npm run build` |
| Golden fixtures (11) | `tests/fixtures/` | both suites | read by parity tests |
| CI | `.github/workflows/ci.yml` | repo root | 3 jobs: `python` · `node` · `web` |

**Gotcha (recorded).** The Python suite is `agentui/tests/` with `agentui/pytest.ini`. Running
`pytest tests` from the **repo root** collects nothing (exit code 5). Always run Python tests from
`agentui/`.

**Node test runner.** `node --import tsx --test test/<name>.test.ts`; the explicit suite list is in
`agentui-node/package.json` `scripts.test` — add a new suite there or it will not run.

**Mirror rule.** Every Python test file has a Node twin that asserts the **same** behaviour over the
**same** fixture. A test added on one side without its twin breaks invariant I1.

---

## 1. The nine levels

| # | Level | What it proves | Home in this repo |
|---|---|---|---|
| 1 | **Unit** | One function/engine behaves correctly in isolation | `test_vault.py`, `test_store.py`, `vault.test.ts`, `store.test.ts` … |
| 2 | **Component** | A whole engine (vault, governor, task queue, telemetry, voice, music) is correct over its golden fixture | per-engine suite + its `*_golden.json` |
| 3 | **Contract** | Record shapes / API schemas match the frozen contracts | assertions over [API.md](API.md) shapes & [BACKLOG.md](BACKLOG.md) record schemas |
| 4 | **Integration** | The two runtimes agree (parity) and shared config is byte-identical | `test_parity.py` ⇄ `parity.test.ts`; MD5 check |
| 5 | **End-to-end** | Both runtimes boot and serve every surface + MCP | CI smoke: boot + 11 discovery surfaces + `POST /mcp tools/list` |
| 6 | **Regression** | Previously-passing behaviour stays pinned | golden fixtures under `tests/fixtures/` |
| 7 | **Security** | No bypass of identity/authz/audit (invariant I2) | `test_tenant.py`, `test_security_gateway.py`, `test_decision_engine.py` (+ Node twins) |
| 8 | **Performance** | Budget/latency/scenario targets hold | benchmarking plan (10 scenarios · 7 metrics) — **forward** (see §4) |
| 9 | **Mutation** | The suite actually detects deliberate defects | catalogue in §3 |

---

## 2. The three invariant gates (enforced by tests, not documentation)

Promoted from prose in AGENT-PARADISE.md §12.1 to automated tests:

| # | Invariant | Asserted by |
|---|---|---|
| **I1** | Python ⇄ Node behaviourally equivalent | `test_parity.py` ⇄ `parity.test.ts` over `tests/fixtures/*`, plus MD5 byte-identity of mirrored config/static |
| **I2** | No agent bypasses identity / authz / audit | bypass attempts (unregistered agent, cross-tenant read, tool outside allow-list) must yield a **deny + audit event** — `test_tenant.py`, `test_security_gateway.py` |
| **I3** | No task complete until independently verified | every terminal task/run carries a gate decision + score; a "done" without a gate decision fails — `test_tasks.py` ⇄ `tasks.test.ts` |

---

## 3. Mutation-testing catalogue

Procedure (ENGINEERING.md §6): introduce **one** controlled defect in an isolated worktree or scratch
copy, confirm the named suite **fails**, then **revert every deliberate defect**. A defect that does
not turn a test red means that test was never real. Record the mutation + observed failure in the
change's verification report.

| # | Deliberate defect | Must be caught by |
|---|---|---|
| M1 | Remove a permission check in the security gateway / decision engine | `test_security_gateway.py` / `test_decision_engine.py` (+ Node twins) |
| M2 | Remove a model identifier from a cache key | `test_model_registry.py` ⇄ `models.test.ts` |
| M3 | Disable task lease expiration (`lease_expires_at`) | `test_tasks.py` ⇄ `tasks.test.ts` |
| M4 | Break checkpoint persistence (drop the checkpoint record) | `test_tasks.py` ⇄ `tasks.test.ts` |
| M5 | Allow duplicate task execution (ignore the idempotency key) | `test_tasks.py` ⇄ `tasks.test.ts` (redelivered `POST /api/events`) |
| M6 | Bypass a budget limit in the resource governor | `test_resources.py` ⇄ `resources.test.ts` |
| M7 | Drop the actor/tenant from a task claim | `test_tenant.py` ⇄ `tenant.test.ts` (I2) |
| M8 | Corrupt the vault auth tag / reuse a nonce | `test_vault.py` ⇄ `vault.test.ts` |

**Rules.** Mutate in an isolated worktree or scratch copy; **never** mutate a shared `main` checkout;
revert before submitting; a mutation test is not merged — only its recorded result is.

---

## 4. Performance (forward — not yet shipped)

Benchmarking is a **deferred** plan (BACKLOG.md, addendum I): **10 scenarios** and **7 metrics**
(e.g. resume latency, checkpoint durability, cost per task, throughput under lease contention).
Marked forward because the durable runtime ships first (ADR-003). When implemented, these run in a
non-blocking CI job and post a report, never blocking a correctness merge.

---

## 5. Shared test strategy — the level → owner map

Each level has one owning workstream and one home; ownership follows
[COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md):

| Level | Owning workstream |
|---|---|
| Unit · Component | the workstream that owns the engine (WS-3…WS-11) |
| Contract | WS-3 (runtime contracts) + coordinator (frozen interfaces) |
| Integration (parity) · End-to-end · Regression | **WS-12** (Testing & release engineering) |
| Security | **WS-8** (Identity & security) |
| Performance (forward) · Mutation | **WS-12** with the owning workstream |

---

## 6. Quality gate (must pass to merge)

A change merges only when, on the **merged** tree:

- [ ] `py -3 -m pytest tests -q` (from `agentui/`) green.
- [ ] `pnpm test` (from `agentui-node/`) green; `pnpm run typecheck` clean.
- [ ] `npm run build` (from `agentui/web/`) OK.
- [ ] Parity holds (I1): all mirrored config/static byte-identical (`Get-FileHash -Algorithm MD5`,
      every pair `Count 2`).
- [ ] Invariants I2 and I3 hold.
- [ ] New behaviour has new tests **and** new failure-condition tests; a new state shape has a golden
      fixture.
- [ ] Mutation catalogue (relevant rows) verified.
- [ ] Exact commands and results reported (never "tests pass").
- [ ] Integration coordinator approves (see [INTEGRATION_REPORT.md](INTEGRATION_REPORT.md)).
