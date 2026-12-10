# Bazai Paradise — Engineering Execution (Multi-Agent Development)

> **Addendum to the master blueprint [AGENT-PARADISE.md](AGENT-PARADISE.md).** That document defines
> *what* we build; this one defines *how we build it* with a coordinated team of coding agents.
>
> **Scope note (important).** The parallel coding-agent workflow is our **internal engineering
> methodology**. It is deliberately **not** a customer-facing Bazai feature (see
> [DECISIONS.md](DECISIONS.md) ADR-008). The product stays the product; this is the factory.

---

## 0. Why this exists

An experiment in multi-agent development found that three coding agents **missed 31 of 52
deliberately introduced bugs** in their own tests. The merged result only became trustworthy after 26
extra tests were written to cover the gaps. The lesson is blunt:

> **Never trust an agent because it reports "implementation complete."**
> Trust only verified, independently tested integration.

Everything below exists to make that verification mechanical: bounded ownership, frozen contracts,
isolated worktrees, independent tests, mutation testing, and a gate that merges.

---

## 1. Chief Architect and Engineering Coordinator

One role — the **Chief Architect** — owns consistency across every workstream. It is the only role
allowed to change a shared contract.

**The coordinator must:**

- Understand the complete repository (both runtimes + `wallet-service` + `tests/fixtures`).
- Maintain the master architecture ([AGENT-PARADISE.md](AGENT-PARADISE.md)) and the runtime map
  ([ARCHITECTURE.md](ARCHITECTURE.md)).
- Break work into **bounded** engineering assignments (§2).
- Define and freeze file/component ownership before parallel work starts
  ([COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md)).
- Establish shared interfaces **before** implementation (§4, [API.md](API.md)).
- Track dependencies and blockers ([DEPENDENCY_MAP.md](DEPENDENCY_MAP.md)).
- Review implementation plans and diffs; reject unapproved file changes.
- Coordinate merges and run the integration gate (§7).

**The coordinator must not** allow two agents to independently redesign a shared contract. A silent
contract change is the single highest-severity integration defect.

---

## 2. Workstream ownership

Work is divided into twelve logical workstreams, each with an explicit owner and file boundary:

| # | Workstream | Owns (see [COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md)) |
|---|---|---|
| WS-1 | Developer platform & packaging | `dev.ps1`, `docker-compose.yml`, Dockerfiles, discovery surfaces |
| WS-2 | Product frontend (console & workspaces) | `agentui/static/**`, `agentui/web/**` |
| WS-3 | Agent runtime & orchestration | `agent_gym.*`, `a2ui_*`, `team_agent.*` |
| WS-4 | Durable runtime & execution | `task_queue.*`, `vault.*`, `store.*`, `run_history.*` |
| WS-5 | Agent control plane | `agent_registry.*` |
| WS-6 | Memory & knowledge | `rag_engine.*`, `ocr_engine.*`, `memory_engine.*` |
| WS-7 | Models & tools / integrations | `integrations.*`, `model_registry.*`, `integrations.json` |
| WS-8 | Identity & security | `wallet_engine.*`, `security_gateway.*`, `decision_engine.*` |
| WS-9 | Observability & telemetry | `agent_telemetry.py` / `telemetry.ts`, `telemetry_engine.*` |
| WS-10 | Evaluation & reliability | critic/judge/gate, `run_history.*` baselines |
| WS-11 | Enterprise admin & governance | `resource_governor.*`, tenant isolation, audit |
| WS-12 | Testing & release engineering | `tests/**`, `.github/workflows/ci.yml` |

These are **logical responsibilities, not eight processes running at once.** Parallelize only when
dependencies and file ownership allow it (§10).

---

## 3. Git isolation

Parallel work uses **separate branches and worktrees** so no two agents share a working directory.
One agent works in one worktree, on one bounded assignment.

```bash
git worktree add ../bazai-runtime       -b feature/runtime
git worktree add ../bazai-security      -b feature/security
git worktree add ../bazai-observability -b feature/observability
```

**Rules:**

- An agent works **only** inside its assigned worktree.
- Two agents **never** modify the same file concurrently (§9 quality gate).
- Mirrored pairs (`agentui/<x>.py` ⇄ `agentui-node/src/<x>.ts`) and shared config/static files are a
  single unit of ownership — one agent owns *both* sides, because they must stay byte-identical
  (invariant I1).
- `main` is protected: it only advances through the integration gate (§7).

---

## 4. Contract-first development — *"Contract First, Code Second"*

Before any agent writes implementation code, the coordinator freezes the interface. For the durable
runtime, for example, the runtime workstream and the orchestration workstream must agree on the
shape of a dispatch **before** either implements it:

```python
def execute_agent(agent_id: str, task_id: str, input_data: dict) -> ExecutionResult: ...
```

**Freeze before coding:**

- Function signatures · API names
- Input and output schemas
- Event schemas (see `POST /api/events`)
- Database / record ownership
- Shared domain models
- Error contracts
- Authentication requirements
- Versioning rules (every record carries a `schema` version)

**Source of truth:** the API contracts already live in **[API.md](API.md)**; the record shapes and
acceptance criteria live in **[BACKLOG.md](BACKLOG.md)**. Those two files are the contract. Agents
**preserve them** unless the coordinator approves a change — and an approved change updates the
contract doc **in the same change** as the code.

---

## 5. Independent verification

Every agent, for every assignment, submits a **numbered plan first**, then implements it, then proves
it. The required submission protocol:

1. Submit a numbered implementation plan.
2. Identify **every** file it intends to modify.
3. Confirm those files fall inside its assigned ownership (§2).
4. Implement only the assigned functionality.
5. Run its component-specific tests.
6. Identify tests **blocked** by unfinished dependencies (do not fake them green).
7. Perform mutation testing where appropriate (§6).
8. Add tests for uncovered failure conditions.
9. Report the **exact commands and results** (no summaries like "tests pass").
10. Submit the change for review.

**Hard rule.** An agent must **never** modify another workstream's files to make its own tests pass.
If a dependency is missing, the agent reports a blocker instead of editing across the boundary.

---

## 6. Mutation testing

For every important business rule, deliberately introduce a controlled defect in an isolated
environment and confirm the suite **fails**. If it does not fail, the test was never real.

The catalogue of deliberate defects (grounded in this repo) is in
[TEST_STRATEGY.md](TEST_STRATEGY.md) — e.g. remove a permission check, remove a model id from a cache
key, disable lease expiry, break checkpoint persistence, allow duplicate task execution, bypass a
budget limit.

**Rules:** mutate in an isolated worktree or a scratch copy; **revert every deliberate defect**; and
record the mutation + observed failure in the change's verification report.

---

## 7. Integration process

The integration coordinator (Chief Architect) runs this gate for every merge:

1. Review each agent's plan.
2. Inspect all code diffs.
3. Review new and modified tests.
4. Reject unapproved file changes.
5. Merge compatible branches.
6. Resolve contract inconsistencies (and update the contract doc).
7. Run **all** tests against the merged implementation.
8. Run integration and end-to-end tests (boot + discovery + MCP smoke).
9. Run security and dependency checks.
10. Produce an integration report ([INTEGRATION_REPORT.md](INTEGRATION_REPORT.md)).

> **A component passing independently does not prove that the platform works.** Only the merged,
> fully-tested tree passing the gate does.

---

## 8. Shared test strategy

Maintain nine levels of tests (details, homes and commands in [TEST_STRATEGY.md](TEST_STRATEGY.md)):

unit · component · contract · integration · end-to-end · regression · security · performance ·
mutation.

**Requirement-to-test mapping.** Every important requirement maps to at least one executable test.
A requirement with no test is not done — it is a draft.

---

## 9. Engineering quality gates

A change **cannot** be merged unless **all** of these hold:

- [ ] Ownership rules respected (`COMPONENT_OWNERSHIP.md`).
- [ ] Existing tests remain intact (unless the coordinator approves a change).
- [ ] New tests cover new behaviour **and** failure conditions.
- [ ] Relevant tests pass — and the exact commands are reported.
- [ ] API contracts remain compatible (or the contract doc was updated in the same change).
- [ ] Security checks pass; no secret reaches the browser or a prompt.
- [ ] Parity holds: Python ⇄ Node behave identically; config/static byte-identical (invariant I1).
- [ ] Documentation updated (README / API / BACKLOG / DECISIONS as applicable).
- [ ] The integration coordinator approves the change.

---

## 10. Execution strategy

- **Parallel** development for independent components (see [DEPENDENCY_MAP.md](DEPENDENCY_MAP.md)).
- **Sequential** development when one component requires another's implementation to exist first.
- **Hard sequencing rule:** identity and tenant boundaries are established **before** shared-memory
  access is enabled (AGENT-PARADISE.md §11).

> **Do not maximize the number of coding agents. Maximize verified engineering throughput.**
> More agents in parallel against shared contracts produces more integration failures, not more
> product.

---

## 11. Required deliverables — where each one lives

The methodology calls for eight standing artifacts. To avoid duplicating the docs this repo already
has, they are **consolidated** (see [DECISIONS.md](DECISIONS.md) ADR-011):

| Newsletter deliverable | Home in this repo | Status |
|---|---|---|
| Master architecture | [AGENT-PARADISE.md](AGENT-PARADISE.md) (+ [ARCHITECTURE.md](ARCHITECTURE.md)) | exists |
| API contracts | [API.md](API.md) | exists |
| Implementation backlog | [BACKLOG.md](BACKLOG.md) | exists |
| Architecture decisions | [DECISIONS.md](DECISIONS.md) | **new — ADR log** |
| Component ownership | [COMPONENT_OWNERSHIP.md](COMPONENT_OWNERSHIP.md) | **new** |
| Dependency map | [DEPENDENCY_MAP.md](DEPENDENCY_MAP.md) | **new** |
| Test strategy | [TEST_STRATEGY.md](TEST_STRATEGY.md) | **new** |
| Integration report | [INTEGRATION_REPORT.md](INTEGRATION_REPORT.md) | **new — per release** |

**Standing rule:** the platform must remain architecturally consistent throughout development. The
contracts in [API.md](API.md) and the record shapes in [BACKLOG.md](BACKLOG.md) are frozen per
assignment; changing one is a coordinator-approved event recorded in [DECISIONS.md](DECISIONS.md).
