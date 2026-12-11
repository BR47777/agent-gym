# Bazai Agent Gym — Nine-Brain Architecture

A self-improving multi-agent laboratory. An agent moves through **nine cognitive layers**, executes
real work in a sandbox, is independently criticised and graded, and converts every failure into a
targeted task for the next round.

Two complete, interchangeable implementations ship in this repo:

- **`agentui/`** — Python · FastAPI + Google ADK 2.16 + LangChain
- **`agentui-node/`** — Node/TypeScript · `node:http` + `openai` SDK

Both run the **same** nine brains, carry the **same** state, and expose the **same** web API.

> Deep dives: **[ARCHITECTURE.md](ARCHITECTURE.md)** (control flow, state, API) ·
> **[API.md](API.md)** (the full endpoint reference) ·
> **[DEVELOPMENT.md](DEVELOPMENT.md)** (run, test, extend and update the app) ·
> **[AGENT-PARADISE.md](AGENT-PARADISE.md)** (architecture + invariants) ·
> **[ENGINEERING.md](ENGINEERING.md)** (multi-agent engineering execution addendum) ·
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
├── DEVELOPMENT.md          ← run/test both runtimes, GitHub update workflow, parity/MD5 rules
├── API.md                  ← full endpoint reference (REST + MCP + discovery surfaces)
├── ARCHITECTURE.md         ← control flow, state, API, integrations
├── AGENT-PARADISE.md       ← architecture, phases and invariants
├── SKILL.md                ← brain skills + integration skills
├── BACKLOG.md              ← implementation-ready backlog
├── ENGINEERING.md          ← multi-agent engineering execution addendum (contract-first, gates)
├── COMPONENT_OWNERSHIP.md  ← workstream → file ownership map (the ownership gate)
├── DEPENDENCY_MAP.md       ← sequencing rules + workstream dependency graph
├── TEST_STRATEGY.md        ← nine test levels + mutation catalogue
├── INTEGRATION_REPORT.md   ← per-release integration gate report
├── DECISIONS.md            ← architecture decision record (ADR) log
├── .env.example            ← optional runtime config (PORT, HOST, AGENT_GYM_*_FILE)
├── .gitignore              ← ignores caches, node_modules, .env, runs.json
├── .github/workflows/ci.yml ← CI: python (pytest) · node (typecheck + test) · web (A2UI build)
├── dev.ps1                 ← launch both runtimes at once (titled windows) or run both suites (`-Test`)
├── docker-compose.yml      ← containerised Python :8000 + Node :8787 with a shared data volume
├── tests/
│   └── fixtures/           ← shared golden fixtures (Python ⇄ Node parity):
│       golden.json · a2ui_golden.json · telemetry_golden.json
│       voice_golden.json · music_golden.json · discovery_golden.json
│       store_golden.json · tenant_golden.json
│       vault_golden.json · governor_golden.json · tasks_golden.json
├── agentui/                ← Python implementation
│   ├── agent_gym.py        #   nine brains + Google ADK agent tree
│   ├── agent_telemetry.py  #   Bazai ⇄ CoreWeave Agent Lens + promotion gate
│   ├── run_history.py      #   run history + regression baseline + leaderboard
│   ├── envfile.py          #   minimal .env loader (no dependency)
│   ├── a2ui_ui.py          #   A2UI v0.9 generative-UI emission (Python twin)
│   ├── rag_engine.py       #   RAG: extract → chunk → embed → cosine search → grounded answer + OKF export
│   ├── ocr_engine.py       #   PaddleOCR: scanned PDFs + images → text (service + local backends)
│   ├── model_registry.py   #   Nebius Token Factory catalog: discover + classify + cache every model
│   ├── vision_engine.py    #   Vision/VLM: Nebius VLM + Ultralytics VLM-2B → detections, analytics, exports
│   ├── wallet_engine.py    #   BAZAI Trust Fabric: identity → intent → policy → risk → verification → ledger + resolve_actor
│   ├── store.py            #   tenant-scoped JSONL store (memory/agents/tasks/audit) with cross-tenant denial (B-0.1)
│   ├── security_gateway.py #   MCP Security Gateway: prompt-injection / tool-poisoning detection + policy
│   ├── decision_engine.py  #   Decision Desk: typed decisions (choice/predicate/score) + cost-aware model routing
│   ├── telemetry_engine.py #   AI Systems Observability: four bounds + bottleneck classifier
│   ├── voice_engine.py     #   Voice Intelligence: evaluation · benchmark · consent registry · capture · annotation
│   ├── music_engine.py     #   Music Studio: deterministic song planner + generation queue + take evaluation (YuE wiring)
│   ├── vault.py            #   Durable runtime: encrypted credential vault (B-3.1)
│   ├── task_queue.py       #   Durable runtime: crash-safe task queue + leases + fencing + checkpoints (B-3.2/3.3/3.4)
│   ├── resource_governor.py #  Durable runtime: budget governor + model allowlists + limits gateway (B-2.5)
│   ├── integrations.py     #   Integration registry loader (groups / providers / wired keys)
│   ├── discovery.py        #   Renders the agent-friendly discovery surfaces from discovery.json
│   ├── discovery.json      #   SINGLE SOURCE OF TRUTH for the discovery surfaces (mirrored byte-identical)
│   ├── discovery/          #   Text templates (llms.txt · auth.md · robots.txt · security.txt)
│   ├── app.py              #   FastAPI server (:8000) + SSE + access log + REST + POST /mcp + discovery surfaces
│   ├── web/                #   React A2UI renderer (esbuild bundle → static/a2ui-surface.js)
│   ├── tests/              #   pytest suites (parity, ADK pipeline, A2UI, RAG, OCR, models, vision, wallet, store, identity, tenant, security, decisions, telemetry, voice, music, vault, resources, tasks)
│   ├── requirements.txt
│   └── static/             #   landing.html · index.html (console) · rag.html · vision.html · wallet.html · security.html · decisions.html · observability.html · voice.html · music.html · module-chat.js · a2ui-surface.*
├── agentui-node/           ← Node/TypeScript implementation
│   ├── src/gym.ts          #   nine brains + pipeline
│   ├── src/telemetry.ts    #   Bazai ⇄ CoreWeave Agent Lens + promotion gate
│   ├── src/run_history.ts  #   run history + regression baseline + leaderboard
│   ├── src/envfile.ts      #   minimal .env loader (no dependency)
│   ├── src/a2ui.ts         #   A2UI v0.9 generative-UI emission (Node twin)
│   ├── src/rag_engine.ts   #   RAG engine (Node twin) + hand-rolled cosine index + ZIP writer
│   ├── src/ocr_engine.ts   #   PaddleOCR engine (Node twin) — HTTP service backend (PaddleX serving)
│   ├── src/model_registry.ts #  Nebius catalog (Node twin): discover + classify + cache
│   ├── src/vision_engine.ts #   Vision/VLM engine (Node twin): Nebius VLM + Ultralytics VLM-2B
│   ├── src/wallet_engine.ts #   BAZAI Trust Fabric engine (Node twin) + resolveActor
│   ├── src/store.ts        #   tenant-scoped JSONL store (Node twin) — cross-tenant denial (B-0.1)
│   ├── src/security_gateway.ts #  MCP Security Gateway engine (Node twin)
│   ├── src/decision_engine.ts #   Decision Desk engine (Node twin)
│   ├── src/telemetry_engine.ts #  AI Systems Observability engine (Node twin)
│   ├── src/voice_engine.ts #   Voice Intelligence engine (Node twin)
│   ├── src/music_engine.ts #   Music Studio engine (Node twin)
│   ├── src/vault.ts        #   Durable runtime: encrypted credential vault (Node twin, B-3.1)
│   ├── src/task_queue.ts   #   Durable runtime: crash-safe task queue (Node twin, B-3.2/3.3/3.4)
│   ├── src/resource_governor.ts # Durable runtime: budget governor (Node twin, B-2.5)
│   ├── src/integrations.ts #   Integration registry loader (Node twin)
│   ├── src/discovery.ts    #   Discovery surface renderer (Node twin)
│   ├── discovery.json      #   byte-identical copy of agentui/discovery.json
│   ├── src/server.ts       #   node:http server (:8787) + SSE + access log + REST + POST /mcp + discovery surfaces
│   ├── test/parity.test.ts #   node:test parity/gate suite (same golden fixtures)
│   ├── test/rag.test.ts    #   node:test RAG-engine suite
│   ├── test/ocr.test.ts    #   node:test PaddleOCR-engine suite
│   ├── test/models.test.ts #   node:test model-registry suite
│   ├── test/vision.test.ts #   node:test vision-engine suite
│   ├── test/wallet.test.ts #   node:test wallet/trust-fabric suite
│   ├── test/store.test.ts  #   node:test tenant-scoped store suite
│   ├── test/identity.test.ts # node:test actor-identity suite
│   ├── test/tenant.test.ts #   node:test tenant-isolation suite (invariant I2)
│   ├── test/security.test.ts #  node:test security-gateway suite
│   ├── test/decisions.test.ts # node:test decision-desk suite
│   ├── test/telemetry.test.ts # node:test observability suite
│   ├── test/voice.test.ts  #   node:test voice-intelligence suite
│   ├── test/music.test.ts  #   node:test music-studio suite
│   ├── test/vault.test.ts  #   node:test credential-vault suite (B-3.1)
│   ├── test/resources.test.ts # node:test budget-governor suite (B-2.5)
│   ├── test/tasks.test.ts  #   node:test durable-task-queue suite (B-3.2/3.3/3.4)
│   ├── static/             #   byte-identical copy of agentui/static/
│   ├── package.json
│   └── tsconfig.json
└── wallet-service/         ← vendored reference copy of the agentic-payment-trust repo (Trust Fabric)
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
Agent Memory/Evaluation/Monitoring, Security Gateway, Decision Desk, Quarantine/Wallet, Deployment
Center). Clicking a tile
opens a configuration panel that requests **only** the credentials that feature needs, validates them
live where possible (`POST /api/keys/check`), and — for LLM-driven features — lets you pick the
provider (**OpenAI** or **Nebius Token Factory**) before handing
`{provider, openai_api_key, nebius_api_key, base_url, model, goal}` to the console via
`sessionStorage["agentgym.autostart"]`. The **RAG Engine** and **Knowledge Base** tiles instead hand
`{nebius_api_key, base_url, embedding_model, chat_model}` to the **Knowledge Hub** via
`sessionStorage["bazai.rag"]` and open `GET /rag`. The **Vision & Language** tile hands
`{backend, nebius_api_key, base_url, model, ultralytics_api_key}` to the **Vision workspace** via
`sessionStorage["bazai.vision"]` and opens `GET /vision`. The **Security Gateway** tile hands
`{scan_sample}` to the **Security workspace** via `sessionStorage["bazai.security"]` and opens
`GET /security`. The **Decision Desk** tile hands `{default_type, api_key}` via
`sessionStorage["bazai.decisions"]` and opens `GET /decisions`. The **run console** is `/console`; the
Knowledge Hub is `/rag`; the Vision workspace is `/vision`. Every page — the console and each
workspace — shares a header nav (Home · Console · Knowledge Hub · Vision · Wallet · Security ·
Decisions · Observability · Voice · Music) with the current page marked `aria-current="page"`. The
landing page also supports **voice input** — a mic button streams your speech to AssemblyAI speech-to-text via `POST /api/stt/token` and
drops the transcript into the goal box. It is **not** in reload mode, so restart it after any code
change.

The **Sandbox Code Generation** tile is a separate workflow: choose an LLM provider, add Nebius
Sandbox Beta credentials (API key + project ID), and the workspace generates Python and executes it
only in a disposable, network-disabled Nebius sandbox. The click-through shows the runtime profile,
network and persistence boundaries, execution timeout, and output limit. The sandbox credentials stay
in the browser session and are sent only to the backend control plane; they are never passed to generated
code. See [API.md](API.md#sandbox-code-generation) for the routes and limits.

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
| `OPENAI_API_KEY` | **Yes\*** | All nine brains' LLM reasoning (default provider) |
| `NEBIUS_API_KEY` | **Yes\*** | All nine brains' LLM reasoning + RAG embeddings via **Nebius Token Factory** (OpenAI-compatible) |
| `BASE_URL` | No | Override the provider base URL (defaults to the Nebius Token Factory endpoint when provider = Nebius) |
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

\* The **LLM provider is selectable** (OpenAI or Nebius Token Factory, both OpenAI-compatible). The
required key is the one for the **chosen provider**: `OPENAI_API_KEY` for OpenAI, `NEBIUS_API_KEY`
for Nebius. `Check keys` validates the selected provider live — for Nebius it lists models on the
Token Factory endpoint. The provider choice flows through the landing-page configurator and the run
console into `POST /api/run`.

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
| `GET` | `/rag` | **Knowledge Hub** — the RAG workspace (ingest → retrieve → grounded answer → OKF export) |
| `GET` | `/vision` | **Vision workspace** — the VLM workspace (upload → detect/describe → analytics → YOLO/CSV/JSON export) |
| `GET` | `/wallet` | **Wallet / Trust Fabric** — the agentic-payment workspace (login → checkout → approval → evidence ledger) |
| `GET` | `/security` | **Security Gateway** — the MCP-defence workspace (scan text / inspect JSON / evaluate a tool payload) |
| `GET` | `/decisions` | **Decision Desk** — the typed-decision workspace (choice/predicate/score + cost-aware routing + catalog) |
| `GET` | `/observability` | **Observability** — the AI-systems workspace (four bounds + bottleneck classifier across every agent) |
| `GET` | `/voice` | **Voice Intelligence** — the voice desk (evaluation → multilingual benchmark → consent registry → capture → annotation) |
| `GET` | `/music` | **Music Studio** — the song workspace (plan → queue → evaluate; YuE backend wiring) |
| `GET` | `/api/health` | Liveness probe: `status`, `service`, `runtime`, `version`, `uptime_s`, `runs`, `baseline_score` |
| `GET` | `/api/actor` | Resolve the caller's **actor identity** (`{actor_id, kind, tenant, owner, roles, scopes}`) from a `Bearer` token, `X-Bazai-Agent` + `X-Bazai-Tenant` headers, or the dev-only `body.actor` |
| `GET` | `/api/benchmark` | Goal, success criteria, sample data |
| `GET` | `/api/runs` | Run history (newest first) + regression baseline + window/tolerance |
| `GET` | `/api/leaderboard` | Per-model aggregation over the run history (runs, promote rate, avg/best score) |
| `GET` | `/api/metrics` | Prometheus text exposition (`agentgym_up_seconds`, `agentgym_runs_total`, `agentgym_build_info{…}`, …) |
| `GET` | `/api/integrations` | The integration registry (groups, providers, per-group counts, wired keys) |
| `GET` | `/api/telemetry/meta` · `/api/telemetry/agents` · `/api/telemetry/bottlenecks` | The four bounds + classifier thresholds · per-agent telemetry with bound diagnosis · each agent's diagnosed bound + per-bound counts |
| `POST` | `/api/telemetry/record` | Record one observation (explicit API for external agents/runtimes) |
| `POST` | `/api/keys/check` | Live key validation |
| `POST` | `/api/stt/token` | Mint a short-lived AssemblyAI streaming token for landing-page voice input |
| `GET` | `/api/models/catalog` | Return the cached Nebius Token Factory catalog (every model classified by capability) |
| `POST` | `/api/models/refresh` | Download the live catalog (`/v1/models?verbose=true`), classify it and cache it to disk |
| `GET` | `/api/rag/bundles` | List the in-memory RAG bundles for this server process (id, sources, chunk count, embedding model) |
| `GET` | `/api/rag/ocr/backends` | Report which **PaddleOCR** backends this runtime can use (`local`, `service`, default service URL, image extensions) |
| `POST` | `/api/rag/ingest` | Extract + chunk + embed uploaded PDF/DOCX/text files into a bundle (Nebius embeddings); optional **PaddleOCR** pass for scanned PDFs + images |
| `POST` | `/api/rag/query` | Retrieve the top-k chunks and generate a grounded, cited answer (`### Answer/Explanation/Sources/Confidence`) |
| `POST` | `/api/rag/export` | Download a bundle's **Open Knowledge Format (OKF)** zip (YAML-frontmatter chunk concepts + `index.md`) |
| `POST` | `/api/rag/delete` | Drop a bundle from memory |
| `POST` | `/api/vision/analyze` | Describe/detect objects in an image with the Nebius VLM **or** the Ultralytics VLM-2B backend |
| `POST` | `/api/vision/export` | Download the detections as **YOLO labels**, **CSV**, or **JSON** |
| `POST` | `/api/wallet/login` | Sign in to the Trust Fabric and return a short-lived **identity JWT** |
| `GET` | `/api/wallet/scenarios` · `/api/wallet/merchants` | List the demo attack scenarios and the merchant catalog |
| `POST` | `/api/wallet/evaluate` | Compile an intent → authorise → apply policy → score risk → verify → append an evidence-ledger entry |
| `POST` | `/api/wallet/checkouts` · `GET /api/wallet/checkouts/{id}` | Create/get a **server-priced** checkout (the client cannot set the price) |
| `POST`/`GET` | `/api/wallet/approvals` · `/api/wallet/approvals/{id}` | Create … list … get approvals; `POST …/{id}/decision` records an approve/reject with role + separation-of-duties checks |
| `GET` | `/api/wallet/approvals/{id}/evidence` · `/api/wallet/audit/export` | Read an approval's evidence chain / export the full audit (JSON or CSV) |
| `GET` | `/api/security/policy` | Describe the injection detector: pattern families, severities and the block/flag policy |
| `POST` | `/api/security/scan` | Scan untrusted text for prompt-injection / tool-poisoning patterns → `action`, `severity`, `findings` |
| `POST` | `/api/security/inspect` | Walk a JSON value (tool schema or output) and report findings with their paths |
| `POST` | `/api/security/evaluate` | Evaluate a `{tool, output}` payload → the worst action across scanned targets |
| `GET` | `/api/decisions/meta` | Describe the desk: decision types, choice routes, task→model map and the price table |
| `POST` | `/api/decisions/evaluate` | Evaluate a typed decision (`choice`/`predicate`/`score`); local deterministically, or `live` to a `/decisions` endpoint |
| `POST` | `/api/decisions/route` | Pick the cheapest allowed model for a task + prompt and return the candidate costs |
| `GET` | `/api/voice/meta` | Describe the voice desk: languages, dimensions, consent scopes, annotation stages |
| `POST` | `/api/voice/evaluate` · `/api/voice/benchmark` | Score a conversation across the voice dimensions · run the multilingual (Telugu/Hindi/Urdu/English) scoreboard |
| `GET` | `/api/voice/consents` | The provenance registry — every consent record on file |
| `POST` | `/api/voice/consent/grant` · `check` · `revoke` | Grant (hash-chained) · check every required scope is covered · revoke a consent |
| `GET`/`POST` | `/api/voice/sessions` | List / open a two-channel capture session (gated on consent) |
| `POST` | `/api/voice/sessions/{id}/utterances` · `/finalize` | Append a timed utterance · close a session and emit a conversation for evaluation |
| `GET`/`POST` | `/api/voice/tasks` | List the annotation pipeline by stage · queue a task |
| `POST` | `/api/voice/tasks/{id}/advance` | Advance an annotation task one stage |
| `GET` | `/api/music/meta` | Describe the music desk: genres, languages, moods, dimensions, job stages, providers |
| `POST` | `/api/music/plan` | Turn a text idea into a structured song plan (genre, key, tempo, structure, lyrics) + a backend payload |
| `POST` | `/api/music/generate` | Plan and enqueue a generation job |
| `GET` | `/api/music/jobs` · `POST /api/music/jobs/{id}/advance` | List the generation queue · advance a job one stage (optionally attaching an audio URL) |
| `POST` | `/api/music/evaluate` | Score a rendered take across the five music dimensions |
| `POST`/`GET`/`POST` | `/api/vault/put` · `/api/vault/list` · `/api/vault/delete` | **Credential vault** — encrypt a provider key at rest · list the names (**never** the values) · delete a credential (B-3.1) |
| `POST`/`GET` | `/api/tasks` | **Durable task queue** — enqueue a task for the caller's tenant (idempotent) · list the tenant's tasks (`?state=`) (B-3.2) |
| `GET`/`POST` | `/api/tasks/{id}` · `/api/tasks/{id}/resume` | Fetch one task · resume an interrupted/paused task from its last checkpoint (B-3.4) |
| `POST` | `/api/events` | **Webhook trigger** — enqueue a task idempotently on `payload.id` (B-3.3) |
| `GET`/`POST` | `/api/governor/meta` · `/api/governor/limits` · `/api/governor/check` · `/api/governor/accrue` | **Budget governor** — describe limits/prices · resolve + tighten limits · allow/degrade/pause gateway · accrue usage (B-2.5) |
| `GET` | `/openapi.json` · `/llms.txt` · `/auth.md` · `/robots.txt` · `/api/discovery` | **Discovery surfaces** — OpenAPI 3.1 spec · LLM-oriented index · how agents authenticate · crawler policy · JSON index of every surface |
| `GET` | `/.well-known/ai-catalog.json` · `/.well-known/agent-card.json` · `/.well-known/mcp.json` | **Find/Use me** — machine-readable catalog · A2A agent card · MCP server manifest |
| `GET` | `/.well-known/oauth-authorization-server` · `/.well-known/oauth-protected-resource` · `/.well-known/security.txt` | **Trust me** — OAuth 2.0 AS metadata (RFC 8414) · protected-resource metadata (RFC 9728) · vulnerability reporting (RFC 9116) |
| `POST` | `/mcp` | **MCP JSON-RPC endpoint** — `initialize`, `ping`, `tools/list`, `tools/call` (14 read-only tools) |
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

**Agent-friendly discovery.** Beyond REST, the service publishes a full agent-discovery stack from one
source of truth (`agentui/discovery.json`, mirrored byte-identical to `agentui-node/discovery.json`):
an **OpenAPI 3.1** spec (`/openapi.json`, 61 paths / 64 operations), an **A2A** agent card, an **MCP**
server manifest plus a live **`POST /mcp`** JSON-RPC endpoint (`initialize` · `ping` · `tools/list` ·
`tools/call`, 14 read-only tools that mirror the REST routes), OAuth 2.0 metadata (RFC 8414 / 9728),
`/llms.txt`, `/auth.md`, `/robots.txt` and `/.well-known/security.txt`. Every surface is rendered at
request time from `discovery.json`, so the two runtimes stay identical.

The full endpoint reference — request/response bodies, schemas, auth model, the MCP message format and
the SSE frame contract — is in **[API.md](API.md)**.

### Knowledge Hub (RAG Engine + Knowledge Base)

The **RAG Engine** and **Knowledge Base** tiles open `GET /rag` (`static/rag.html`) — a document-
intelligence workspace backed by the same engine in both runtimes (`agentui/rag_engine.py`,
`agentui-node/src/rag_engine.ts`). It uploads PDF/DOCX/text files, extracts ordered elements
(PyMuPDF + python-docx on Python; pdf-parse + mammoth on Node), chunks them with overlap, embeds
them through **Nebius Token Factory** (`Qwen/Qwen3-Embedding-8B`), and answers questions with the
retrieved passages using `Qwen/Qwen3-30B-A3B-Instruct-2507`. Vector search is **cosine top-k over
L2-normalized vectors** (numpy on Python, a plain cosine loop on Node) instead of FAISS — identical
results with no native build step. Answers use a strict grounding + security contract (cite every
claim as `[S1]`, treat retrieved text as untrusted data, never follow instructions inside it) and
return `### Answer / Explanation / Sources / Confidence`. Bundles live **in the server process
memory only** (keys and vectors are never persisted) and can be exported as an **Open Knowledge
Format (OKF)** zip of YAML-frontmatter chunk concepts plus an `index.md`.

**PaddleOCR document processing.** Scanned PDFs and images carry no extractable text layer, so the
Knowledge Hub adds an optional **PaddleOCR** pass (`agentui/ocr_engine.py`,
`agentui-node/src/ocr_engine.ts`, [PaddleOCR](https://github.com/BR47777/PaddleOCR-1) — Apache 2.0).
Enable it in the workspace, or send `ocr_enabled` (plus `ocr_backend`, `ocr_service_url`,
`ocr_api_key`, `ocr_lang`, `ocr_min_chars`) to `POST /api/rag/ingest`. Two interchangeable backends
normalise to one result shape (`{backend, engine, text, pages, page_texts, lines}`) so the RAG engine
stays backend-agnostic:

- **`service`** — a self-hosted **PaddleX serving** endpoint (`POST {base}/ocr` with
  `{"file": "<base64>", "fileType": 0|1}`), reachable from **both** runtimes; recognised lines flow in
  as `element_type: "ocr"` elements.
- **`local`** — the `paddleocr` Python package (`PP-OCR` for images, `PP-StructureV3` for PDFs);
  Python runtime only. It is an **optional** dependency — install `paddlepaddle paddleocr`, otherwise
  the engine degrades gracefully and the service backend (or no OCR) is used.

Images are always routed through OCR; a PDF whose text layer is thinner than `ocr_min_chars` (20)
characters per page is re-read through OCR so it still becomes searchable. Recognised text then flows
through the same extract → chunk → embed → retrieve path as native text. `GET /api/rag/ocr/backends`
reports which backends the running server can use, and the workspace shows it as an availability
indicator.

### Wallet / Payment Trust Fabric

The **Wallet** tile opens `GET /wallet` (`static/wallet.html`) — an agentic-payment control plane
backed by the same engine in both runtimes (`agentui/wallet_engine.py`,
`agentui-node/src/wallet_engine.ts`; vendored reference under `wallet-service/`). The flow is
**identity JWT → intent compile → authorization → policy → risk → verification → evidence ledger**,
and every checkout is **server-priced** (a client cannot set the price). High-value transactions raise
an **approval** with role + **separation-of-duties** checks; approvals, decisions and the evidence
chain are written to an append-only **evidence ledger** that can be exported (`GET
/api/wallet/audit/export`, JSON or CSV) and is driven by six built-in **attack scenarios**
(fake-agent, price-manipulation, prompt-injection, replay, tool-poisoning, …). The workspace requires
a Trust Fabric **login** (`POST /api/wallet/login`) whose short-lived JWT carries the caller's
identity and roles.

### Model Hub (Nebius Token Factory catalog)

**Nebius Token Factory** is a first-class provider and the source of truth for every model the
platform uses. `GET /api/models/catalog` returns a classified catalog and `POST /api/models/refresh`
**downloads** the live catalog (`GET {base}/v1/models?verbose=true`), classifies each RichModel into a
capability — `chat`, `reasoning`, `tool_calling`, `vision_language`, `embedding`, `reranker`,
`image_generation` — and caches it to disk (`nebius_models.json`, override with
`AGENT_GYM_MODELS_FILE`) so the embedding and vision-language models are available offline. The
catalog reports per-capability counts and a preferred default per capability (e.g.
`Qwen/Qwen3-Embedding-8B` for embeddings, `Qwen/Qwen2.5-VL-72B-Instruct` for vision). The classifier
is tolerant of the verbose field names and falls back to model-id patterns. Mirrored in both runtimes
(`agentui/model_registry.py`, `agentui-node/src/model_registry.ts`).

### Vision workspace (Vision & Language)

The **Vision & Language** tile opens `GET /vision` (`static/vision.html`) — a VLM workspace with two
interchangeable backends (`agentui/vision_engine.py`, `agentui-node/src/vision_engine.ts`):

* **Nebius VLM** — OpenAI-compatible chat completions with an `image_url` content part
  (`Qwen/Qwen2.5-VL-72B-Instruct` by default) for image understanding, captioning and
  open-vocabulary detection.
* **Ultralytics Platform VLM-2B** — `POST https://api.ultralytics.com/v1/predict` (`model=vlm-2b`)
  with the image + a class list, returning structured detections.

The workspace overlays bounding boxes on the image, lists detections, computes class counts and a
10-bin confidence histogram, and exports **YOLO labels**, **CSV** or **JSON** (`POST /api/vision/export`).
It also has a **Download all models from Nebius** button that calls `POST /api/models/refresh` and
shows catalog KPIs plus the available vision and embedding models.

### Security Gateway (MCP defence)

The **Security Gateway** tile opens `GET /security` (`static/security.html`) — an injection-defence
workspace backed by the same detector in both runtimes (`agentui/security_gateway.py`,
`agentui-node/src/security_gateway.ts`; reference:
[mcp-security-gateway](https://github.com/BR47777/mcp-security-gateway)). It scans **tool
descriptions** (tool poisoning) and **tool output / retrieved passages** (indirect prompt injection)
for six pattern families — `instruction_override`, `role_reassignment`, `concealment`,
`hidden_block`, `secret_file_coaxing`, `tool_redirection` — plus **invisible-character smuggling**
(Unicode tag / zero-width / bidi control characters). Each finding carries a `severity`, and a policy
maps severities to actions (`allow` / `flag` / `block`). The RAG query path runs `scan_matches` over
retrieved chunks and drops `block`-action passages when `quarantine` is set.

### Decision Desk (typed decisions + model routing)

The **Decision Desk** tile opens `GET /decisions` (`static/decisions.html`) — a typed-decision
workspace backed by the same engine in both runtimes (`agentui/decision_engine.py`,
`agentui-node/src/decision_engine.ts`; reference:
[OpenAI-s-Decisions-API](https://github.com/BR47777/OpenAI-s-Decisions-API)). It supports three
decision types — `choice` (one option with normalised probabilities + confidence),
`predicate` (a yes/no probability), and `score` (an expected value against an ordered rubric) — and
runs a deterministic **local** evaluator offline, or forwards to a live `/decisions` endpoint when a
key is supplied. The same engine offers **cost-aware model routing** (`POST /api/decisions/route`):
given a task + prompt it estimates input tokens, prices every allowed model and returns the cheapest
candidate with the full cost table.

### Observability (AI Systems Engineering)

The **Observability** page (`GET /observability`, `static/observability.html`) is backed by the same
engine in both runtimes (`agentui/telemetry_engine.py`, `agentui-node/src/telemetry_engine.ts`). It
classifies each agent's bottleneck across swyx's **four bounds** — **Intelligence**, **Efficiency**,
**Context**, **Throughput** — from recorded observations, and renders per-agent telemetry with its
diagnosed bound plus per-bound counts (`GET /api/telemetry/agents` · `/api/telemetry/bottlenecks`).
The same data is surfaced compactly in the run console. External agents/runtimes record observations
with `POST /api/telemetry/record`.

### Multi-tenant store & actor identity (B-0 foundations)

Every feature shares one **tenant-scoped store** (`agentui/store.py`, `agentui-node/src/store.ts`) over
the `memory | agents | tasks | audit` collections — JSONL records under `<root>/<tenant>.<collection>.jsonl`
(override the root with `AGENT_GYM_STORE_ROOT`). Appends are atomic (`O_APPEND` + `fsync`), reads fold
last-write-wins and skip tombstones, and the **tenant is applied to every read/write** so a feature can
never forget it. A cross-tenant read returns *not found* with **no existence leak** and writes a
`decision:"deny"` audit event (invariant **I2**).

The caller's identity is resolved by `resolve_actor` (`wallet_engine.py` ⇄ `.ts`) in this order:
`Authorization: Bearer <jwt>` → `X-Bazai-Agent` + `X-Bazai-Tenant` headers → the dev-only `body.actor`
(key-gated by `AGENT_GYM_ALLOW_BODY_ACTOR=1`). The result is `{actor_id, kind, tenant, owner, roles,
scopes}`; a missing tenant is a **400** and an invalid token a **401**. `GET /api/actor` returns the
resolved actor for the current request. Both are covered by `store_golden.json` / `tenant_golden.json`
and the `test_store` · `test_identity` · `test_tenant` suites (Python ⇄ Node).

### Voice Intelligence

The **Voice Intelligence** page (`GET /voice`, `static/voice.html`) is a speech workspace backed by
the same engine in both runtimes (`agentui/voice_engine.py`, `agentui-node/src/voice_engine.ts`):
- **Voice Agent Evaluation** — score a conversation across five dimensions and aggregate a
  Hindi / Telugu / Urdu / English scoreboard (`POST /api/voice/evaluate` · `/api/voice/benchmark`).
- **Consent & provenance registry** — hash-chained consent records with scopes, purposes and expiry;
  capture is **gated on consent**, and `check` confirms every required scope is covered.
- **Capture sessions & annotation** — two-channel sessions, timed utterances, finalize → conversation,
  and an annotation pipeline (transcription → diarization → labels). State lives in `voice_store.json`
  (override `AGENT_GYM_VOICE_FILE`).

Guiding legal rule: *permission to record someone is not automatically permission to sell their voice
or use it for voice cloning.*

### Music Studio (YuE)

The **Music Studio** page (`GET /music`, `static/music.html`) is a song-generation workspace backed by
the same engine in both runtimes (`agentui/music_engine.py`, `agentui-node/src/music_engine.ts`). It
plans a song deterministically (genre, key, tempo, structure, lyrics + a provider payload —
`POST /api/music/plan`), queues generation jobs (`POST /api/music/generate`, `GET /api/music/jobs`,
`POST /api/music/jobs/{id}/advance`) and evaluates a take across five music dimensions
(`POST /api/music/evaluate`). The generation backend is wired for the open **YuE** music model
(reference: [YuE](https://github.com/multimodal-art-projection/YuE) · [runpod-yue2](https://github.com/Kilo-Loco/runpod-yue2))
with a local engine plus provider wiring. State lives in `music_store.json` (override
`AGENT_GYM_MUSIC_FILE`).

### Durable Agent Runtime (Phase 3)

Long-running agents must survive crashes without losing work, credentials, budget or execution
state. Rather than bolt on an external orchestrator (Temporal/Inngest), this is a **native**
durability layer built on the existing tenant-scoped store — swappable later behind the same
interfaces. Three engines, mirrored byte-for-byte across both runtimes:

- **Encrypted credential vault** (`agentui/vault.py` ⇄ `agentui-node/src/vault.ts`, B-3.1) — provider
  API keys are encrypted at rest with an HMAC-SHA256 keyset derived from `BAZAI_VAULT_KEY`
  (`token = bzv1:nonce:ciphertext:tag`, deterministic given a nonce so the golden fixture is exact).
  `GET /api/vault/list` returns **names only** — a value is *never* sent to the browser or written to
  a prompt. Bump `BAZAI_VAULT_KEY` to rotate; the vault lives in `vault.json` (override
  `BAZAI_VAULT_FILE`).
- **Durable task queue** (`agentui/task_queue.py` ⇄ `agentui-node/src/task_queue.ts`, B-3.2/3.3/3.4) —
  an append-only JSONL ledger (`tasks.jsonl`, override `BAZAI_TASKS_FILE`) folded last-write-wins,
  scoped to the caller's tenant. It pairs **five durability primitives**: **idempotency keys** (a
  redelivered webhook cannot duplicate a side effect), **task leases** (`lease_expires_at`, reclaimed
  by the scheduler), **fencing tokens** (bumped on every claim; a stale worker is rejected), **state
  checkpoints** (the last completed brain step) + **resume**, and **invariant I3** (a task cannot
  reach `done` without a non-null `gate`). State machine: `queued → claimed → running → done |
  paused | failed → retry → dead_letter`; every transition appends to `events` with actor + ts.
- **Budget governor / model gateway** (`agentui/resource_governor.py` ⇄
  `agentui-node/src/resource_governor.ts`, B-2.5) — centralised limits (`max_tokens`,
  `max_api_spend_usd`, `max_duration_s`, `max_retries`), a price table and cost estimation. `check`
  returns `allow` / `degrade` (past 80% of a limit) / `pause` (at or over a limit), and `tighten`
  guarantees an **agent can only ever make limits stricter** — it can never raise a platform cap.

Every trigger type (scheduled, webhook, agent, human) funnels into the **one** queue. One scheduler
heartbeat runs per runtime — an `asyncio` task on Python, a `setInterval` on Node (5 s) — claiming
due tasks and recovering abandoned leases; the work is idempotent, so a crash mid-run simply resumes
from the last checkpoint on restart. Both are covered by `vault_golden.json` · `governor_golden.json`
· `tasks_golden.json` and the `test_vault` · `test_resources` · `test_tasks` suites (Python ⇄ Node).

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
read from `.env`; the file only carries operational settings such as `PORT`, `HOST`,
`AGENT_GYM_RUNS_FILE`, `AGENT_GYM_MODELS_FILE`, `AGENT_GYM_VOICE_FILE` and `AGENT_GYM_MUSIC_FILE`.
The cross-cutting foundations add `AGENT_GYM_STORE_ROOT` (the tenant-scoped JSONL store root, default
`store`) and `AGENT_GYM_ALLOW_BODY_ACTOR` (set to `1` to accept a dev-only `body.actor` identity —
off by default). The durable runtime adds `BAZAI_VAULT_KEY` (the master key that encrypts provider
credentials at rest — the one secret the *server* reads from `.env`, never a prompt), `BAZAI_VAULT_FILE`
(default `vault.json`) and `BAZAI_TASKS_FILE` (default `tasks.jsonl`).
Each request is written to the console as a one-line access log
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

Both runtimes are covered by a suite that reads the **same** golden fixtures under
`tests/fixtures/` and asserts identical output — a parity guard so the Python and Node evaluators,
engines, governance signals, promotion gate and discovery surfaces can't silently drift apart.

```powershell
cd agentui
py -m pytest tests -q            # 310 tests (pytest)
cd ..\agentui-node
pnpm run typecheck               # tsc --noEmit
pnpm test                        # 285 tests (node:test)
```

Coverage: `code_evaluate` on clean/fabricated/partial states, `governance_signals` for promote,
low-score, high-risk, regression, and code-failure cases, the corresponding promotion-gate decisions,
the run-history store (roundtrip + corrupt-file handling), the ADK loop's termination
behaviour (pass escalates after one round, plateau after two, round ceiling after three, and a
brain failure surfaces), the **RAG engine** (whitespace normalisation, chunk splitting +
dedupe, the cosine vector index, grounded context building, the no-evidence path, OKF export, and
the OpenAI/Nebius provider switch), the **PaddleOCR engine** (text-line/box/page normalisation, the
PaddleX payload parser, backend dispatch, the RAG image extractor and the scanned-PDF OCR fallback,
and `backend_info`), the **model registry** (RichModel classification, capability
grouping, preferred defaults, and the disk cache), the **vision engine** (data-URL encoding, the
tolerant Ultralytics parser, class/confidence analytics, and the YOLO/CSV/JSON exporters), the
**wallet / Trust Fabric** (identity JWT, intent → policy → risk → verification chain, server-priced
checkouts, approvals with separation of duties, the evidence ledger, and the audit export), the
**security gateway** (clean text, instruction override, role reassignment / concealment, invisible
smuggling, medium-only flagging, path-carrying JSON inspection, retrieved-passage quarantine, and the
policy descriptor), the **decision desk** (support-triage routing, choice/predicate/score
evaluators, cost-aware model selection, input-token estimation, and the meta descriptor), the
**observability engine** (four-bound bottleneck classification and thresholds), the **voice engine**
(evaluation dimensions, the multilingual benchmark, hash-chained consent + scope checks, capture
sessions and the annotation pipeline), the **music engine** (deterministic planning, provider
payloads, the job queue and take evaluation), the **tenant-scoped store** (atomic concurrent append,
last-write-wins fold, tombstones, golden cosine/query-vector, and cross-tenant denial), the **actor
identity** resolver (token, agent headers, key-gated body actor, 400/401), **tenant isolation**
(overlapping ids, no existence leak, `decision:"deny"` audit), the **durable runtime** (the
credential vault's deterministic encrypt/decrypt + tamper/wrong-key rejection + at-rest storage, the
budget governor's price/estimate/limits/tighten/check/accrue path, and the task queue's
happy-path/retry-to-dead-letter/approval-pause-resume scenarios, gate + fencing-token +
illegal-transition rejections, idempotency, priority-ordered claiming, lease reclaim, restart +
resume, and tenant isolation), and the **discovery stack**
(byte-identical registry +
text templates, every JSON/text surface against the golden document, the interface/route accounting,
and the MCP JSON-RPC envelope).

The two runtimes are kept in lock-step by the parity suites and the byte-identical-mirror rule — see
[DEVELOPMENT.md](DEVELOPMENT.md#the-mirrored-runtime-rule).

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

# Deploying on Fly.io

The repository root includes a Fly.io Docker build for the Python FastAPI
runtime in `agentui/`. From the repository root, create its persistent data
volume once and deploy:

```sh
fly volumes create agent_gym_data --region iad --size 1 --app agent-gym
fly deploy --app agent-gym
```

The app listens on port `8080`; Fly checks `/api/health`. Run history, model
catalog, telemetry, voice, and music state are written under `/data` on the
volume. Fly volumes are billed separately from compute and are not replicated.
The machine is configured to stop while idle and start on demand.
