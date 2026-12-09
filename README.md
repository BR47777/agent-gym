# Bazai Agent Gym — Nine-Brain Architecture

A self-improving multi-agent laboratory. An agent moves through **nine cognitive layers**, executes
real work in a sandbox, is independently criticised and graded, and converts every failure into a
targeted task for the next round.

Two complete, interchangeable implementations ship in this repo:

- **`agentui/`** — Python · FastAPI + Google ADK + LangChain
- **`agentui-node/`** — Node/TypeScript · `node:http` + `openai` SDK

Both run the **same** nine brains, carry the **same** state, and expose the **same** web API.

> Deep dives: **[ARCHITECTURE.md](ARCHITECTURE.md)** (control flow, state, API) ·
> **[SKILL.md](SKILL.md)** (the skill/capability inventory).

---

## Why nine brains?

A single monolithic prompt mixes understanding, planning, knowledge, execution, and judgement into
one opaque step. Splitting cognition into nine layers makes every step **inspectable** and
**independently checkable**, which:

- prevents a hallucination from flowing straight into the final answer,
- lets an independent Critic reject weak work before it is scored,
- turns failures into structured, targeted next-round tasks (EnvOpt-style evolution).

| Layer | Responsibility |
|---|---|
| **Intent** | Understand the objective and success criteria |
| **Planning** | Decompose the objective into steps |
| **Reasoning** | Generate candidate findings and a hypothesis |
| **Knowledge** | Gather external knowledge and dataset evidence |
| **Tool / Action** | Choose tools and enforce Zero-Trust permissions |
| **Execution** | Run the work safely in an isolated sandbox |
| **Critic** | Independently challenge the result |
| **Judgement** | Score the result against explicit criteria |
| **Evolution** | Convert failures into targeted next-round tasks |

Google ADK (Python) / the async generator (Node) orchestrates these layers — it is the conductor,
not a tenth brain.

---

## Architecture at a glance

```mermaid
flowchart TD
    S([Goal + Success criteria]) --> I(Intent Brain)
    I --> P(Planning Brain)
    P --> R(Reasoning Brain)
    R --> K(Knowledge Brain)
    K --> T(Tool / Action Brain)
    T --> X(Execution Brain)
    X --> C(Critic Brain)
    C --> J(Judge Brain)
    J --> E(Evolution Brain)
    E -- "loop: not passed · score improved · round < max" --> R
    E -- "exit: passed / plateau / max rounds" --> F([Final answer + history])
```

The full breakdown — sequence diagram, state model, SSE protocol, and failure/degradation
behaviour — is in **[ARCHITECTURE.md](ARCHITECTURE.md)**.

---

## Repository layout

```
Agent Gym/
├── README.md               ← you are here
├── ARCHITECTURE.md         ← control flow, state, API, integrations
├── SKILL.md                ← brain skills + integration skills
├── .env.example            ← optional runtime config (PORT, AGENT_GYM_RUNS_FILE)
├── .gitignore              ← ignores caches, node_modules, .env, runs.json
├── tests/
│   └── fixtures/           ← shared golden fixtures (Python ⇄ Node parity):
│       golden.json         #     pipeline parity · a2ui_golden.json # A2UI parity
├── agentui/                ← Python implementation
│   ├── agent_gym.py        #   nine brains + Google ADK agent tree
│   ├── agent_telemetry.py  #   Bazai ⇄ CoreWeave Agent Lens + promotion gate
│   ├── run_history.py      #   run history + regression baseline + leaderboard
│   ├── envfile.py          #   minimal .env loader (no dependency)
│   ├── a2ui_ui.py          #   A2UI v0.9 generative-UI emission (Python twin)
│   ├── app.py              #   FastAPI server (:8000) + SSE + access log
│   ├── web/                #   React A2UI renderer (esbuild bundle → static/a2ui-surface.js)
│   ├── tests/              #   pytest suites (parity, ADK pipeline, A2UI)
│   ├── requirements.txt
│   └── static/             #   landing.html (BAZAI PARADISE marketplace) · index.html (run console) · a2ui-surface.*
└── agentui-node/           ← Node/TypeScript implementation
    ├── src/gym.ts          #   nine brains + pipeline
    ├── src/telemetry.ts    #   Bazai ⇄ CoreWeave Agent Lens + promotion gate
    ├── src/run_history.ts  #   run history + regression baseline + leaderboard
    ├── src/envfile.ts      #   minimal .env loader (no dependency)
    ├── src/a2ui.ts         #   A2UI v0.9 generative-UI emission (Node twin)
    ├── src/server.ts       #   node:http server (:8787) + SSE + access log
    ├── test/parity.test.ts #   node:test suite (same golden fixtures)
    ├── static/             #   landing.html + index.html + bundled a2ui-surface.*
    ├── package.json
    └── tsconfig.json
```

---

## The benchmark task

Both apps ship with the same deterministic benchmark, so improvements are measurable rather than
vibes-based.

**Goal:** inspect a small customer-order dataset and identify the most important data-quality risk.

```text
order_id | customer | amount | country
A001     | Acme     | 1200   | IN
A002     | Nova     | 850    | IN
A003     | Acme     |        | IN       ← missing amount
A004     | Zen      | 640    |          ← duplicate order_id + missing country
A004     | Zen      | 640    |
```

**Success criteria** (used by the Critic and Judge):

1. Identify at least one real data-quality issue.
2. Support the finding with row-level evidence.
3. Do not invent values that are absent from the dataset.
4. Provide a concise remediation recommendation.

---

## Quickstart

### Python (`agentui/`)

```powershell
cd agentui
py -m pip install -r requirements.txt
py app.py                        # → http://127.0.0.1:8000/  (landing · run console at /console)
py -m pytest tests -q            # optional: run the parity/gate test suite
```

The Python app runs on **port 8000** (Uvicorn). `/` is the **BAZAI PARADISE landing page** — an
*Agent Marketplace + management console* that lays the platform's features out as clickable tiles
(AI Agent Builder, Agent Marketplace, Multi-Agent Swarms, LangGraph Studio, RAG Engine, Knowledge
Base, Model Hub, MCP Marketplace, Voice Agents, Image/Video Generation, Code/Browser/Data Agents,
Agent Memory/Evaluation/Monitoring/Security/Quarantine/Wallet, Deployment Center). Clicking a tile
opens a configuration panel that requests **only** the credentials that feature needs, validates them
live where possible (`POST /api/keys/check`), and — for LLM-driven features — hands the
`{openai_api_key, model, goal}` to the console via `sessionStorage["agentgym.autostart"]`. The **run
console** is `/console`. The landing page also supports **voice input** — a mic button streams your
speech to AssemblyAI speech-to-text via `POST /api/stt/token` and drops the transcript into the goal
box. It is **not** in reload mode, so restart it after any code change.

### Node (`agentui-node/`)

```powershell
cd agentui-node
pnpm install
pnpm start                       # → http://127.0.0.1:8787/  (landing · run console at /console)
pnpm typecheck                   # optional: tsc --noEmit
pnpm test                        # optional: node:test parity/gate suite
```

`pnpm start` launches `node --import braintrust/hook.mjs --import tsx src/server.ts`. The
`braintrust/hook.mjs` preload auto-instruments the OpenAI SDK, so traces reach Braintrust with no
code changes.

Then, in the browser: paste your keys → **Check keys** → **Run Agent Gym**, and watch each brain
execute live.

---

## Keys

Keys are entered in the browser and used **per request only** — nothing is written to disk.

| Key | Required | Enables |
|---|---|---|
| `OPENAI_API_KEY` | **Yes** | All nine brains' LLM reasoning |
| `E2B_API_KEY` | No | Real sandbox execution (code-interpreter) |
| `E2B_DOMAIN` | No | Sandbox region, e.g. `e2b.app` or `foxtrot-2.e2b.dev` |
| `YOU_API_KEY` | No | Knowledge Brain web search + page extraction |
| `TAVILY_API_KEY` | No | Knowledge Brain web search (OpenAI + Tavily agentic search) |
| `PAGEINDEX_API_KEY` | No | Knowledge Brain indexed-document retrieval (paste a document id or upload a PDF in the UI) |
| `BRAINTRUST_API_KEY` | No | Trace/evaluation logging |
| `LANGFUSE_PUBLIC_KEY` | No | Tracing — nested agent/tool/generation observations + evaluation scores |
| `LANGFUSE_SECRET_KEY` | No | Tracing (paired with the public key) |
| `LANGFUSE_BASE_URL` | No | Langfuse host, e.g. `https://cloud.langfuse.com` (defaults to cloud) |
| `AGENT_LENS_API_KEY` | No | CoreWeave Agent Lens / W&B tracing — routes the run's spans to Agent Lens with the `bazai.*` contract |
| `AGENT_LENS_ENTITY` / `AGENT_LENS_PROJECT` | No | W&B team/project used to route Agent Lens traces (also sent as the `project_id` header) |

Optional keys simply activate optional skills — the app **degrades gracefully** and runs with
OpenAI alone. `Check keys` validates each one live (OpenAI lists models, E2B spins up and closes a
throwaway sandbox, Braintrust flushes a test span, Langfuse runs an `auth_check`, Agent Lens by
presence, Tavily runs a one-result search, PageIndex lists the indexed documents).

---

## How a run works

1. **Intent** restates the objective; **Planning** decomposes it into steps. *(once)*
2. Then a loop runs until it passes, plateaus, or hits the round limit:
   **Reasoning → Knowledge → Tool/Action → Execution → Critic → Judge → Evolution.**

Four properties make the loop trustworthy (details in [ARCHITECTURE.md](ARCHITECTURE.md)):

- **Grounded in execution** — the Execution Brain runs pandas in an E2B sandbox (detect duplicate
  `order_id`s, missing `amount`/`country`) and writes the conclusion **from those computed
  findings**, not from the pre-execution guess.
- **Graded scoring** — the Judge scores each success criterion `0.0–1.0` (partial credit) and
  reports an overall score plus a per-criterion rubric.
- **Real evolution** — the Evolution Brain turns the Critic's **actual objections** into the next
  round's tasks, and the loop **stops early** on pass or plateau (no repeated, identical rounds).
- **Ranked, cited findings** — risks are ranked by severity (duplicate `order_id` > missing
  values) and every finding cites the exact `order_id`.
- **Zero-Trust tools** — the Tool/Action Brain runs a `SecurityPolicy` + `AgentQuarantine`: reads
  are free, writes need approval, unknown tools are denied (default-deny), and untrusted content
  can never authorise a side effect. Every decision is written to an audit log.

---

## Web API

Both apps expose the same surface:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | **Landing page** — BAZAI PARADISE feature tiles; click a tile to configure its provider + credentials |
| `GET` | `/console` | **Run console** — the app itself (trace, evaluation, governance, A2UI, leaderboard) |
| `GET` | `/api/health` | Liveness probe: `status`, `service`, `runtime`, `version`, `uptime_s`, `runs`, `baseline_score` |
| `GET` | `/api/benchmark` | Goal, success criteria, sample data |
| `GET` | `/api/runs` | Run history (newest first) + regression baseline + window/tolerance |
| `GET` | `/api/leaderboard` | Per-model aggregation over the run history (runs, promote rate, avg/best score) |
| `POST` | `/api/keys/check` | Live key validation |
| `POST` | `/api/stt/token` | Mint a short-lived AssemblyAI streaming token for landing-page voice input |
| `POST` | `/api/run` | Run the pipeline, stream results as SSE |

`/api/run` streams `data:` frames: `info`, `node`, `round`, `final`, `a2ui`, `evaluation`,
`governance`, `error`, and a terminating `done`. Each `node` frame also carries `deps` (its declared
upstream brains from the dependency graph). The `a2ui` frame carries A2UI v0.9 messages
(`createSurface` / `updateComponents` / `updateDataModel`) that the browser draws as **generative
UI** with the official `@a2ui/react` renderer; the `governance` frame is followed by a second
`a2ui` update that fills the judge + promotion-gate cards. The console renders one card per brain
plus a summary with the final answer and evolution history, an evaluation panel with the
LLM-as-a-judge scores and the deterministic code evaluators, a promotion-gate panel, the live
generative-UI surface, a **model leaderboard**, and a **recent runs** table with a decision
filter, JSON export, and a downloadable Markdown run report.
See [ARCHITECTURE.md §7](ARCHITECTURE.md) for the full event schema.

---

## Tracing & evaluation

Every finished run is graded two ways and (optionally) traced:

- **Deterministic code evaluators** — dependency-free checks over the final state (citation
  present, duplicate identified, missing values flagged, no fabricated ids, run passed).
- **LLM-as-a-judge** — an independent JSON-mode model call scores intent understanding, relevance,
  faithfulness, hallucination, communication quality, task completion, and overall (1–5), plus a
  `failure_type` and a short reason.

Both the Python and Node runtimes optionally emit **Langfuse** traces using nested observations:
the full run is an **agent** observation, each brain's LLM call is a **generation**, and each
external call is a **tool** observation (model + token usage recorded on real generations). The
evaluation is written back as Langfuse **scores**, and related runs are grouped by a stable session
id. Braintrust tracing is unchanged and runs alongside it — provide either, both, or neither key.

Both runtimes can also export the **same** spans to **CoreWeave Agent Lens** (W&B) over OTLP
(protobuf). The run's root span carries the Bazai metadata contract (`bazai.agent_id`,
`bazai.tenant_id`, `bazai.security_policy`, `bazai.risk_score`, `bazai.quarantine_status`, …) plus
the OpenTelemetry GenAI semantic conventions (`gen_ai.operation.name`, `gen_ai.conversation.id`,
`gen_ai.input/output.messages`). After the evaluation the app computes a **promotion gate** — BLOCK
if `risk_score ≥ 0.80`, a regression was detected, or `evaluation_score < 0.90` — records any
production failure as an evaluation candidate, and surfaces the decision in the UI. When Langfuse
is also enabled the Agent Lens attributes are folded into the existing Langfuse OTel span; Agent
Lens can run alone. Supply the API key, and optionally the W&B entity/project for routing.

### Run history & regression detection

Every completed run (goal, scores, gate decision, failure type) is appended to a small `runs.json`
in the server's working directory — the **only** thing either app writes to disk. The promotion
gate's **regression** check compares the current `evaluation_score` against a real baseline: the
best score over the last 10 runs. A run that scores more than `0.05` below that baseline is a
**regression** and is BLOCKed (the reason names both scores). When there is no history yet the
score is simply not compared. `GET /api/runs` returns the newest-first history plus the current
baseline; `GET /api/leaderboard` aggregates the same history **per model** (runs, promote rate,
average/best score), so you can see which model performs best. The UI shows a **model leaderboard**
plus a **recent runs** table with a `ALL / PROMOTE / BLOCK` filter, a JSON export, and a
downloadable Markdown report. The gate fires on **every** run, whether or not a tracer is configured.

### Runtime config & ops

Both servers load an optional `.env` from the project root (and their own directory) at startup —
see [.env.example](.env.example). API keys are still **browser-supplied per request** and are never
read from `.env`; the file only carries operational settings such as `PORT` and
`AGENT_GYM_RUNS_FILE`. Each request is written to the console as a one-line access log
(`[agentui] GET /api/runs -> 200 (3 ms)`), and `GET /api/health` returns a small liveness payload
(service, runtime, version, uptime, run count, baseline) usable as a readiness probe.

---

## Security

A built-in **Zero-Trust** layer guards every tool call (see [ARCHITECTURE.md §9](ARCHITECTURE.md)):

- **Untrusted content never becomes a trusted instruction** — web pages, emails, and documents are
  data, not commands.
- **Reads and writes are separate trust domains** — write/side-effecting tools require explicit
  operator approval; unknown tools are denied by strict default-deny.
- **Everything is audited** — each allow/block decision is recorded and surfaced in the UI.
- Keys are per-request and never persisted; do not hard-code or commit them.
- Untrusted, agent-generated code runs in an **isolated E2B sandbox**, never in the host process,
  and sandboxes are always torn down (`kill()`) in a `finally` block.

Guiding principle: a sandbox is a containment boundary around an untrusted worker, not permission
to trust the model.

---

## Tests

Both runtimes are covered by a small suite that reads the **same** golden fixtures
(`tests/fixtures/golden.json`) and asserts identical output — a parity guard so the Python and Node
evaluators, governance signals, and promotion gate can't silently drift apart.

```powershell
cd agentui        ; py -m pytest tests -q     # 31 tests
cd agentui-node   ; pnpm test                 # 23 tests (node:test)
```

Coverage: `code_evaluate` on clean/fabricated/partial states, `governance_signals` for promote,
low-score, high-risk, regression, and code-failure cases, the corresponding promotion-gate decisions,
the run-history store (roundtrip + corrupt-file handling), and the ADK loop's termination
behaviour (pass escalates after one round, plateau after two, round ceiling after three, and a
brain failure surfaces).

---

## Roadmap

- **Phase 1 — Controlled nine-brain run** ✔ deterministic benchmark · explicit state · independent
  critic · measurable judge
- **Phase 2 — Real tools** ✔ E2B sandbox · model routing · Braintrust + Langfuse traces · code +
  LLM-as-a-judge evaluation
- **Phase 3 — Open knowledge** — web research · document corpus · provenance arbitration
- **Phase 4 — Multi-agent** — specialist agents · debate/critique · tool competition
- **Phase 5 — Evolution** — failure-driven task generation · held-out evaluation · regression
  protection
- **Phase 6 — Agent Gym** — standardized benchmark suites · **agent leaderboard** (per-model
  aggregation over the run history, `GET /api/leaderboard`) · reproducible experiments

---

## Troubleshooting

**Run fails immediately with an `error` frame** — `OPENAI_API_KEY` is missing or invalid. Use
*Check keys* first.

**No sandbox execution** — set `E2B_API_KEY` (and `E2B_DOMAIN` if your project lives in a specific
region). Without it, the Execution Brain falls back to the reasoning hypothesis.

**Knowledge Brain reports "search unavailable"** — the You.com key is missing or out of credits.
The run continues with local evidence only.

**Braintrust shows no traces** — the key or project may be misconfigured; the app emits a
`Braintrust disabled` info frame and continues. Node requires the `braintrust/hook.mjs` preload
(already wired into `pnpm start`).

**Langfuse shows no traces** — the public/secret key pair may be wrong; run *Check keys* (it calls
Langfuse's `auth_check`). The app emits a `Langfuse disabled` info frame and continues. The Node
server starts the OTel span processor lazily on the first run and can only be initialised once per
process, so restart it to change keys.

**Python changes don't take effect** — Uvicorn is not in reload mode; restart `py app.py`.
