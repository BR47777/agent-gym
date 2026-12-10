# Architecture — Nine-Brain Agent Gym

This document explains **how the system is put together and why**, from the browser down to the
sandbox. It is intentionally implementation-first: every box below maps to a real function or
endpoint in `agentui/agent_gym.py` (Python) and `agentui-node/src/gym.ts` (Node).

Both runtimes implement the **same** control flow, the **same** state, and the **same** SSE
protocol. They are twins — pick whichever language you prefer.

---

## 1. System context

The browser is the only client. It talks to one small app server, which drives the nine-brain
pipeline. The pipeline calls OpenAI for every LLM step and optionally reaches out to several
external services.

```mermaid
flowchart LR
    User([Browser · AgentUI]) -->|"POST /api/run · SSE stream"| Server["App server<br/>FastAPI :8000 · node:http :8787"]
    Server --> Pipeline["Nine-Brain pipeline<br/>agent_gym.py · gym.ts"]
    Pipeline -->|"chat.completions (JSON mode)"| OpenAI[(OpenAI API)]
    Pipeline -->|"search + extract"| You[(You.com)]
    Pipeline -->|"search"| Tavily[(Tavily)]
    Pipeline -->|"doc text"| PI[(PageIndex)]
    Pipeline -->|"create sandbox · runCode · files"| E2B[(E2B code-interpreter)]
    Pipeline -->|"spans · traces"| BT[(Braintrust)]
    Pipeline -->|"OTLP spans · scores"| LF[(Langfuse)]
    Pipeline -->|"OTLP/protobuf spans · bazai.* + governance"| AL[(CoreWeave Agent Lens)]
```

| Service | Required? | Role | If missing |
|---|---|---|---|
| **OpenAI** | **Yes** | Every brain's reasoning step (JSON-mode chat completions) | Pipeline cannot run; key-check reports `ok:false` |
| **E2B** | Optional | Isolated code-interpreter sandbox that actually computes the findings | Execution runs "locally" with no sandbox; the answer falls back to the reasoning hypothesis |
| **You.com** | Optional | Knowledge Brain web search + page extraction | Knowledge Brain uses only the local `sample_data` evidence |
| **Tavily** | Optional | Knowledge Brain agentic web search (answer + results) | Tavily evidence step is skipped; other evidence still gathered |
| **PageIndex** | Optional | Knowledge Brain indexed-document retrieval (`GET /doc/{id}/text`) | PageIndex evidence step is skipped; other evidence still gathered |
| **Braintrust** | Optional | Trace/evaluation logging | Tracing events are skipped; the run completes normally |
| **Langfuse** | Optional | Nested agent/tool/generation traces + evaluation scores | Tracing events are skipped; the run completes normally |
| **CoreWeave Agent Lens** | Optional | OTLP/protobuf spans carrying the `bazai.*` contract + a promotion-gate decision | Agent Lens export is skipped; the run completes normally |

---

## 2. The nine-brain control flow

Two brains run **once** (Intent, Planning). The other seven run **per round** and form the
self-improving loop.

In Python the conductor is **Google ADK** (pinned to **2.16.0**): Intent and Planning, plus a
`LoopAgent`, are combined in a `SequentialAgent` (`_build_tree`), and each brain is an ADK agent
(`_BrainAgent`) that runs the original brain function and emits its partial state as an
`EventActions(state_delta=…)`. The `LoopAgent` (`max_iterations = rounds`) runs the seven per-round
brains and its Evolution agent **escalates** to exit early on pass or plateau. The tree is executed by
ADK's `Runner` over an `InMemorySessionService`; each brain's `Event` is mapped back to an SSE
`node`/`round` frame. ADK 2.16 deprecates `SequentialAgent`/`LoopAgent` in favour of the graph-based
`Workflow`, but the migration is deferred until `Workflow` can host `LlmAgent` sub-agents (ADK still
warns that it cannot).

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
    E -- "exit: passed / plateau / max rounds" --> F([Final answer + evolution history])
```

### Stage-by-stage

| # | Brain | Runs | Reads | Writes (state) | Purpose |
|---|-------|------|-------|----------------|---------|
| 1 | **Intent** | once | `goal`, `success_criteria` | `intent` | Restate the objective; surface constraints & ambiguities |
| 2 | **Planning** | once | `intent.objective` | `plan` | Decompose into 3–6 ordered steps |
| 3 | **Reasoning** | per round | `plan`, dataset, `failures` | `reasoning` | Candidate findings + one `selected_hypothesis`; prior critic objections are injected so the next round can fix them |
| 4 | **Knowledge** | per round | You.com / Tavily / PageIndex key | `evidence` | Web search → extract top pages + indexed-document context; always appends local dataset facts |
| 5 | **Tool / Action** | per round | key presence | `selected_tools`, `tool_permissions`, `security` | Grants tools through a **Zero-Trust policy + quarantine** (see §9); only authorised tools are permitted |
| 6 | **Execution** | per round | `reasoning`, keys | `execution` | Run the real computation in a sandbox, then **synthesize the grounded answer** (see §4) |
| 7 | **Critic** | per round | `execution.result`, `evidence` | `critic` | Independently challenge the conclusion; strict `passed` (false if any objection) |
| 8 | **Judge** | per round | `execution`, `critic` | `evaluation`, `status` | Grade each criterion 0–1 and derive the overall score |
| 9 | **Evolution** | per round | `critic`, `evaluation` | `next_tasks`, `failures`, `prev_score`, `improved` | Turn objections into concrete next tasks; decide whether to loop |

> Note: node names carry a `_brain` suffix (e.g. `reasoning_brain`). An ADK agent name may not
> equal a state key, so the suffix keeps the agent tree and the state unambiguous.

---

## 3. Sequence of a full run

```mermaid
sequenceDiagram
    participant U as Browser
    participant S as App server
    participant P as Pipeline
    participant O as OpenAI
    participant Y as You.com
    participant TV as Tavily
    participant PI as PageIndex
    participant E as E2B
    participant B as Braintrust
    participant LF as Langfuse

    U->>S: POST /api/run (keys, model, rounds)
    S-->>U: SSE info "tracing enabled" (if Braintrust / Langfuse key)
    S->>P: run_pipeline(...) / runPipeline(...)

    P->>O: intent + planning (JSON)
    P-->>U: SSE node events

    loop each round (≤ max_rounds)
        P->>O: reasoning (prior objections injected)
        P->>Y: search + extract (optional)
        P->>TV: search (optional)
        P->>PI: doc text (optional)
        P->>E: create sandbox → write CSV → runCode → read summary → kill
        P->>O: synthesize grounded answer from sandbox findings
        P->>O: critic
        P->>O: judge (graded rubric)
        P->>O: evolution (next tasks)
        P-->>U: SSE node + round events
    end

    P-->>U: SSE final
    S->>P: run_evaluation / runEvaluation (code evaluators + LLM-as-a-judge)
    P->>LF: nested agent/tool/generation spans + scores (optional)
    P-->>U: SSE evaluation
    S->>B: flush()
    S->>LF: flush()
    S-->>U: SSE done
```

---

## 4. The four quality properties

These are the behaviours that make the loop trustworthy. Each maps to specific code.

**1 — Grounded in execution.**
The Execution Brain writes the CSV into the sandbox, runs pandas, reads the JSON summary back, and
then asks the LLM to write the final conclusion **from those computed findings**, not from the
pre-execution hypothesis. If the sandbox is unavailable, it degrades to the hypothesis.
`parseSandboxFindings` / `_parse_sandbox_findings` extract the JSON block from stdout.

**2 — Graded scoring.**
The Judge scores **each** success criterion `0.0–1.0` (partial credit) and returns an `overall`
plus a `rubric`. `passed = score ≥ 0.8 AND critic.passed`. Partial progress shows up as a real
number instead of a flat `0`/`1`.

**3 — Real evolution loop.**
The Evolution Brain builds `next_tasks` from the Critic's **actual** objections (not a hardcoded
string) and records `prev_score` + `improved`.

**4 — Ranked, cited findings.**
The synthesis prompt ranks risks by severity (duplicate `order_id` = high, missing values =
medium) and requires the exact `order_id` (e.g. `A004`) for every finding.

### Loop termination

The loop stops as soon as any of these is true (checked **after** the Evolution Brain):

```
status == "passed"                     # the objective was met
score did not improve vs. prev_score   # plateau — no point repeating
iteration >= max_rounds                # user-configured ceiling
```

This is what prevents the "three identical rounds, score stuck at 0" failure mode.

---

## 5. State model

The same logical state is carried through every node. In Python it is a `TypedDict`
(`AgentState`); in Node it is a plain object.

| Field | Meaning |
|---|---|
| `goal`, `success_criteria` | The objective and its explicit tests (from the benchmark or the UI) |
| `intent`, `plan` | Intent Brain and Planning Brain output |
| `reasoning` | `candidate_findings[]` + `selected_hypothesis` |
| `evidence` | You.com / Tavily results and extracts + PageIndex document context + local dataset facts |
| `selected_tools`, `tool_permissions` | Which tools are available and permitted |
| `security` | Zero-Trust posture: `rules`, `audit_log`, `blocked` (§9) |
| `execution` | `{ status, result, risks[], remediation, sandbox_stdout, sandbox_id }` |
| `critic` | `{ objections[], passed }` |
| `evaluation` | `{ score, passed, criteria_checked, rubric }` |
| `next_tasks`, `failures` | Evolution output and the objections carried into the next round |
| `prev_score`, `improved` | Loop-termination bookkeeping |
| `iteration`, `max_rounds`, `status` | Round counter, ceiling, and the verdict |

---

## 6. Two runtimes, one design

| Concern | Python (`agentui/`) | Node (`agentui-node/`) |
|---|---|---|
| Orchestration | Google ADK agent tree — `SequentialAgent` + `LoopAgent` + `Runner` (`_build_tree`, `_BrainAgent`) | Custom async generator (`runPipeline`) |
| LLM calls | `langchain-openai` `ChatOpenAI` bound to `response_format=json_object` | `openai` SDK `chat.completions` with `response_format: {type:"json_object"}` |
| Streaming | `runner.run(...)` → map each brain `Event` to an SSE frame | `for await (const ev of runPipeline(...))` |
| Sandbox | `e2b_code_interpreter.Sandbox` | `@e2b/code-interpreter` `Sandbox` |
| Braintrust tracing | `braintrust` logger + `BraintrustCallbackHandler` | `braintrust` `initLogger` + `braintrust/hook.mjs` preload (auto-instruments the OpenAI SDK) |
| Langfuse tracing | `langfuse` SDK + `LangfuseCallbackHandler`, `start_as_current_observation`, `propagate_attributes` | `@langfuse/tracing` `startActiveObservation` + `@langfuse/otel` `LangfuseSpanProcessor` |
| Agent Lens tracing | `agent_telemetry.py` — OTLP/protobuf `BatchSpanProcessor` on the shared provider, `bazai_span`, `promotion_gate`, `record_failure` | `telemetry.ts` — OTLPTraceExporter (proto) `BatchSpanProcessor`, `governanceSignals`, `promotionGate`, `recordFailure` |
| Evaluation | `code_evaluate` + `run_evaluation` (LangChain judge call) | `codeEvaluate` + `runEvaluation` (OpenAI SDK judge call) |
| Run history / regression | `run_history.py` — JSON store, `baseline_score` over the last 10 runs, `leaderboard()` per model | `run_history.ts` — same store + semantics |
| Runtime config | `envfile.py` — dependency-free `.env` loader, called before `app.py` imports the app | `envfile.ts` — same loader, imported for its side effect first in `server.ts` |
| Tests | `agentui/tests/test_parity.py` (pytest) | `agentui-node/test/parity.test.ts` (node:test) — both read `tests/fixtures/golden.json` |
| Server | FastAPI + Uvicorn (`app.py`, port 8000) | `node:http` (`server.ts`, port 8787) |
| Static UI | `agentui/static/landing.html` (BAZAI PARADISE marketplace) + `agentui/static/index.html` (run console) | `agentui-node/static/landing.html` + `agentui-node/static/index.html` |
| Generative UI | `agentui/a2ui_ui.py` — A2UI v0.9 messages (`createSurface`/`updateComponents`/`updateDataModel`) | `agentui-node/src/a2ui.ts` — byte-identical A2UI messages |
| A2UI renderer | `agentui/web/` — React source; `build.mjs` (esbuild) → `static/a2ui-surface.js` + `.css` | identical bundle output in `agentui-node/static/a2ui-surface.js` + `.css` |
| A2UI tests | `agentui/tests/test_a2ui.py` | `agentui-node/test/parity.test.ts` — both read `tests/fixtures/a2ui_golden.json` |

Both expose the identical HTTP surface (see §7) so the two front-ends are interchangeable.

---

## 7. Web API & SSE protocol

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Serve `landing.html` — the BAZAI PARADISE feature-tile marketplace; clicking a tile opens a configurator that requests only that feature's credentials |
| `GET` | `/console` | Serve `index.html` — the run console (the app itself), reached after a model is chosen |
| `GET` | `/rag` | Serve `rag.html` — the **Knowledge Hub** (RAG engine workspace): ingest → retrieve → grounded answer → OKF export |
| `GET` | `/vision` | Serve `vision.html` — the **Vision workspace** (VLM): upload → detect/describe → analytics → YOLO/CSV/JSON export |
| `GET` | `/wallet` | Serve `wallet.html` — the **Wallet / Trust Fabric** workspace: login → checkout → approval → evidence ledger |
| `GET` | `/security` | Serve `security.html` — the **Security Gateway** workspace: scan text / inspect a JSON value / evaluate a tool payload for prompt injection |
| `GET` | `/decisions` | Serve `decisions.html` — the **Decision Desk** workspace: typed decisions (choice/predicate/score) + cost-aware model routing + catalog |
| `GET` | `/api/health` | Liveness probe: `{status, service, runtime, version, uptime_s, runs, baseline_score}` |
| `GET` | `/api/benchmark` | Return `goal`, `success_criteria`, `sample_data` |
| `GET` | `/api/runs` | Return the newest-first run history + the regression baseline (`baseline_score`, `regression_window`, `regression_tolerance`) |
| `GET` | `/api/leaderboard` | Return the run history aggregated **per model** (`runs`, `promoted`, `blocked`, `avg_score`, `best_score`, `promote_rate`), best score first |
| `POST` | `/api/keys/check` | Validate keys live (the selected provider — OpenAI, Nebius, or any other OpenAI-compatible provider in the integration registry — plus E2B by creating a sandbox; Braintrust by flushing a test span; Langfuse by `auth_check`; Agent Lens by presence; Tavily by a one-result search; PageIndex by listing documents; You.com by presence) |
| `GET` | `/api/integrations` | Return the integration registry (`integrations.json`): groups, every provider (`key`, `label`, `group`, `openai_compatible`, `base_url`, `default_model`, `env`, `docs`, `wired`), per-group counts, and the list of wired keys. Drives the console's provider picker. |
| `POST` | `/api/pageindex/upload` | Upload a PDF to PageIndex Cloud (`POST /doc`) and return its document id |
| `POST` | `/api/stt/token` | Mint a short-lived AssemblyAI streaming token (`GET https://streaming.assemblyai.com/v3/token`) so the voice key never rides in a client WebSocket URL |
| `GET` | `/api/rag/bundles` | List the in-process RAG bundles (`id`, sources, chunk count, embedding model) |
| `GET` | `/api/rag/ocr/backends` | Report which **PaddleOCR** backends this runtime can use (`local`, `service`, default service URL, image extensions) |
| `POST` | `/api/rag/ingest` | Extract + chunk + embed uploaded PDF/DOCX/text files into a bundle (Nebius embeddings); optional **PaddleOCR** pass (`ocr_enabled` + `ocr_backend`/`ocr_service_url`/`ocr_api_key`/`ocr_lang`/`ocr_min_chars`) for scanned PDFs + images |
| `POST` | `/api/rag/query` | Retrieve the top-k chunks and generate a grounded, cited answer |
| `POST` | `/api/rag/export` | Return a bundle's **Open Knowledge Format (OKF)** zip (YAML-frontmatter chunk concepts + `index.md`) |
| `POST` | `/api/rag/delete` | Drop a bundle from process memory |
| `GET` | `/api/models/catalog` | Return the cached Nebius Token Factory catalog (every model classified by capability) |
| `POST` | `/api/models/refresh` | Download the live catalog (`GET {base}/v1/models?verbose=true`), classify it and cache it to disk (`nebius_models.json`) |
| `POST` | `/api/vision/analyze` | Describe/detect objects in an image with the Nebius VLM (OpenAI-compatible `image_url` part) **or** the Ultralytics Platform VLM-2B backend |
| `POST` | `/api/vision/export` | Return the detections as **YOLO labels**, **CSV**, or **JSON** |
| `POST` | `/api/wallet/login` | Sign in to the **Trust Fabric** and return a short-lived identity JWT (`{token, expires_in_seconds}`) |
| `GET` | `/api/wallet/scenarios` · `/api/wallet/merchants` | List the demo attack scenarios and the merchant catalog |
| `POST` | `/api/wallet/evaluate` | Compile an intent → authorise → apply policy → score risk → verify → append an evidence-ledger entry |
| `POST` | `/api/wallet/checkouts` · `GET /api/wallet/checkouts/{id}` | Create/get a **server-priced** checkout (Bearer identity JWT) |
| `POST` | `/api/wallet/approvals` · `GET /api/wallet/approvals` · `GET /api/wallet/approvals/{id}` | Create/list/get approvals (role + separation-of-duties enforced); `POST /api/wallet/approvals/{id}/decision` records approve/reject |
| `GET` | `/api/wallet/approvals/{id}/evidence` · `/api/wallet/audit/export` | Read an approval's evidence chain / export the full audit as JSON or CSV |
| `GET` | `/api/security/policy` | Describe the injection detector: pattern families, severities and the block/flag policy |
| `POST` | `/api/security/scan` | Scan untrusted text for prompt-injection / tool-poisoning patterns → `action`, `severity`, `findings` |
| `POST` | `/api/security/inspect` | Walk a JSON value (tool schema or output) and report findings with their paths |
| `POST` | `/api/security/evaluate` | Evaluate a `{tool, output}` payload → the worst action across scanned targets |
| `GET` | `/api/decisions/meta` | Describe the desk: decision types, choice routes, task→model map and the price table |
| `POST` | `/api/decisions/evaluate` | Evaluate a typed decision (`choice`/`predicate`/`score`); local deterministically, or `live` to a `/decisions` endpoint |
| `POST` | `/api/decisions/route` | Pick the cheapest allowed model for a task + prompt and return the candidate costs |
| `POST` | `/api/run` | Run the pipeline and stream results as Server-Sent Events (the request names the `provider`, so OpenAI or Nebius Token Factory drives the brains) |

Every response is also written to the server console as a one-line access log
(`[agentui] GET /api/runs -> 200 (3 ms)`), added as a FastAPI `@app.middleware("http")` on the
Python side and as a `res.on("finish")` hook in `createServer` on the Node side.

`/api/run` emits newline-delimited `data:` SSE frames:

```jsonc
{"type":"info",  "message":"Braintrust / Langfuse tracing enabled …"}
{"type":"node",  "round":1, "node":"reasoning_brain", "name":"Reasoning Brain", "summary":{…}, "deps":["planning_brain"]}
{"type":"round", "round":1, "history":{"round":1,"status":"passed","score":0.9,"next_task":"…"}}
{"type":"final", "status":"passed", "score":0.9, "critic":{…}, "execution":{…}, "history":[…], "state":{…}}
{"type":"a2ui", "surface_id":"agent-run", "messages":[{"version":"v0.9","createSurface":…},{"version":"v0.9","updateComponents":…},{"version":"v0.9","updateDataModel":…}]}
{"type":"evaluation", "code":{"citation_present":1.0,…}, "judge":{…}, "overall":4, "failure_type":"none"}
{"type":"governance", "runtime":"python|node", "gate":{"decision":"PROMOTE|BLOCK","reasons":[…],"release":"…"}, "risk_score":0.1, "evaluation_score":0.8, "code_passed":true, "regression_passed":true, "score_regressed":false, "baseline_score":0.9, "delta":-0.1, "failure_type":"none", "regression_reason":null, "quarantine_status":"active|quarantined"}
{"type":"a2ui", "surface_id":"agent-run", "messages":[{"version":"v0.9","updateDataModel":…}]}   // fills the judge + gate cards
{"type":"error", "message":"…"}     // only if the run throws
{"type":"done"}                     // always last
```

The UI renders one card per `node` event, a summary (status, score, final result, evolution
history) from the `final` event, an evaluation panel (LLM-as-a-judge dimensions 1–5 + the
deterministic code evaluators) from the `evaluation` event, and a **Bazai control-plane** panel
(promotion-gate decision, risk/evaluation scores, regression vs baseline) from the `governance`
event. A **model leaderboard** panel (from `GET /api/leaderboard`) ranks models by best score, and a
**recent runs** panel (from `GET /api/runs`) lists past runs with their gate decision, an
`ALL / PROMOTE / BLOCK` filter, a JSON export, and a downloadable Markdown report. The `governance`
frame now fires on **every** run — the regression baseline and run history update whether or not a
tracer is configured; the Agent Lens span enrichment and failure signal are still produced only when
Agent Lens is enabled.

### Generative UI (A2UI)

Alongside the hand-written console panels, the run is described as **data** and drawn by the official
A2UI renderer. Each `a2ui` frame carries `messages` — A2UI **v0.9** protocol objects (`createSurface`,
`updateComponents`, `updateDataModel`) — for the surface id `agent-run`. The first frame arrives right
after `final` and builds the whole surface (header, answer, findings, history, judge, gate cards);
the second arrives with the `governance` frame and only `updateDataModel`s the judge + gate cards
once the evaluation and promotion-gate results exist. Components bind to the data model with
`{"path": "/…"}` pointers — the v0.9 basic catalog's `Text.text` schema is
`string | {path: string} | FunctionCall`, so the key is plain `path` (a `@path` form is rejected).

Both runtimes emit **byte-identical** A2UI JSON; the parity fixture `tests/fixtures/a2ui_golden.json`
is asserted by both `agentui/tests/test_a2ui.py` and `agentui-node/test/parity.test.ts`. The renderer
is a React bundle (`agentui/web/`, `@a2ui/react` over `@a2ui/web_core` + `@a2ui/markdown-it`) built
by `build.mjs` to `static/a2ui-surface.{js,css}` and served to both front-ends.

### Landing page

`GET /` serves `landing.html` — the **BAZAI PARADISE** entry page, an *Agent Marketplace + management
console*. It presents the platform's 21 features as clickable tiles (AI Agent Builder, Agent
Marketplace, Multi-Agent Swarms, LangGraph Studio, RAG Engine, Knowledge Base, Model Hub, MCP
Marketplace, Voice Agents, Image/Video Generation, Code/Browser/Data Agents, Agent Memory,
Evaluation, Monitoring, Security, Quarantine, Wallet, and the Deployment Center), alongside
capability chips, platform-wide enterprise capabilities (Credential Vault, Zero Trust Gateway,
Quarantine, Wallet, multi-tenancy, Observability, Deployment Engine) and the discover→activate
journey.

Clicking a tile opens a **feature configurator** (`Bazai Paradise – Feature Configuration`) that
requests only the credentials *that* feature needs — never every key up front. For LLM-driven
features it presents a **provider** selector (**OpenAI** or **Nebius Token Factory**), reveals just
that provider's fields (key + optional base URL), and validates the key live via
`POST /api/keys/check`; on activation it writes
`{provider, openai_api_key, nebius_api_key, base_url, model, goal}` to `sessionStorage` under
`agentgym.autostart` and navigates to `GET /console` (`index.html`). The console reads that payload,
prefills provider + key + model + goal, runs the `/api/keys/check` verification, and auto-starts the
run once the key verifies — so a click leads straight into working. The **RAG Engine** and
**Knowledge Base** tiles are special-cased: they ask for a Nebius key and write
`{nebius_api_key, base_url, embedding_model, chat_model}` under `bazai.rag`, then open `GET /rag`. The
**Vision & Language** tile is special-cased too: it picks a backend (**Nebius VLM** or **Ultralytics
VLM-2B**) and writes `{backend, nebius_api_key, base_url, model, ultralytics_api_key}` under
`bazai.vision`, then opens `GET /vision`. The **Security Gateway** tile writes `{scan_sample}` under
`bazai.security` and opens `GET /security`; the **Decision Desk** tile writes
`{default_type, api_key}` under `bazai.decisions` and opens `GET /decisions`.
Credentials entered in the configurator are kept per feature in `sessionStorage` (`bazai.creds.<id>`)
for the browser session only.

The landing page also accepts **voice input**: a mic button captures the microphone, resamples to
mono 16-bit PCM @ 16 kHz in an `AudioWorklet`, and streams it over a WebSocket to **AssemblyAI
streaming STT v3** (`wss://streaming.assemblyai.com/v3/ws`). The AssemblyAI key is exchanged for a
short-lived token via `POST /api/stt/token` (server-side) so it never appears in the client WebSocket
URL; interim `Turn` transcripts fill the goal textarea and `end_of_turn` commits them.

### Pipeline optimizations

Three low-risk layers strengthen the self-improving loop while keeping all nine brains intact (both
runtimes implement them identically):

1. **Explicit dependency graph + upstream revalidation** — `BRAIN_DEPS` declares each brain's
   upstream inputs (surfaced on every `node` frame as `deps`). When a deterministic check fails, the
   failure is attributed to the earliest brain that owns the bad artifact and that brain is scheduled
   for re-work next round (`verification.revalidate`).
2. **Layered memory compaction** — the last `MEMORY_WINDOW` (3) rounds are kept verbatim and older
   rounds are folded into a one-line digest, so the context the Reasoning Brain reads stays bounded
   however long the loop runs.
3. **Pre-stop verification** — the loop only stops as `passed` when the Judge's verdict **and** the
   deterministic checks (`result_present`, `citation_present`, `no_fabricated_ids`, `critic_passed`)
   agree. An unverified pass is downgraded to `failed` and its reasons become explicit next-round
   tasks.

---

## 8. Integration boundaries & degradation

Every optional integration is wrapped so a failure is **non-fatal** and reported through the SSE
`info`/`error` channel rather than crashing the run.

```
OpenAI      → required; first LLM call failing surfaces as {"type":"error"}
E2B         → try/catch; on failure sandbox_stdout = "Sandbox unavailable: …" → synthesis skipped
You.com     → try/catch; on failure evidence records "search unavailable: …" and continues
Tavily      → try/catch; on failure evidence records "search unavailable: …" and continues
PageIndex   → try/catch; on failure evidence records "retrieval unavailable: …" and continues
Braintrust  → try/catch on init; on failure emits "Braintrust disabled: …"; flush() runs at the end
Langfuse    → try/catch on init; on failure emits "Langfuse disabled: …"; flush() runs at the end
Agent Lens  → try/catch on init; shares the Langfuse OTel provider when both are present, else runs
              alone via a standalone invoke_agent span; the OTLP/protobuf processor is force-flushed
              at the end (a dummy/invalid key still boots — the export just no-ops server-side)
```

E2B sandboxes are always torn down in a `finally` block (`sbx.kill()`), so a failed run never
leaks a live sandbox.

---

## 9. Zero-Trust security layer

Untrusted content (web pages, emails, documents) must never be able to direct the agent to cause a
side effect. The Tool/Action Brain enforces this with two small objects, ported to both runtimes.

```mermaid
flowchart LR
    P["Proposed tool call<br/>(model)"] --> Q{{"AgentQuarantine<br/>run_tool(tool, payload, trust)"}}
    Q -->|"trusted input"| POL["SecurityPolicy.validate_action<br/>(strict default-deny)"]
    Q -->|"untrusted input + WRITE tool"| B["BLOCK"]
    Q -->|"tool not in registry"| B
    POL -->|"allowed"| A["ALLOW → grant permission"]
    POL -->|"requires approval, not trusted"| B
    A --> LOG["audit_log[]"]
    B --> LOG
```

- **`SecurityPolicy`** — a tool→rule map. Reads (`openai-sdk`, `you-search`, `you-extract`,
  `tavily-search`, `pageindex-search`, `read_document`) need no approval; writes (`e2b-sandbox`, `send_email`,
  `delete_file`, `publish_report`) **require approval**. Any tool that is not in the map is
  denied — strict **default-deny**.
- **`AgentQuarantine`** — the containment boundary. `run_tool(tool, payload, trust)` blocks an
  untrusted input from authorising a write tool, blocks unknown tools outright, and records every
  decision in an `audit_log`.
- **Grant, not assume** — the Tool/Action Brain only grants a tool a `tool_permissions[t] = true`
  if `SecurityPolicy.validate_action(t, trusted=True)` says so. Write tools pass because the
  operator approved them by supplying the key.

Every run includes a deterministic **Red→Green probe**: an untrusted payload tries
`send_email`/`delete_file` (both blocked) while trusted reads and the approved `e2b-sandbox` pass.
The results land in `state.security` and render in the UI's *Zero-Trust security* panel.

Guiding principle: **a sandbox is a containment boundary around an untrusted worker, not permission
to trust the model.**

---

## 10. Where to extend

- **Add a brain skill** → add a function/node and wire it into `LOOP_BRAINS` (Node) or the ADK
  tree (`_build_tree`, Python). Keep the `_brain` suffix.
- **Add a tool** → register it in `READ_TOOLS`/`WRITE_TOOLS`, declare it in the Tool/Action Brain,
  and add a `SecurityPolicy` rule; it is denied until a rule exists.
- **Swap the model provider** → the Reasoning/Execution brains read the model from the request, and
  the request carries a `provider` + `base_url`, so any OpenAI-compatible endpoint can be dropped in.
  **Nebius Token Factory** and every other registry provider are wired this way: `resolveLlm` /
  `resolve_llm` look the provider up in `integrations.json` (`integrations.ts` / `integrations.py`)
  and swap the key, base URL and default model. Add a provider as a row in `integrations.json`
  (byte-identical between the two runtimes) and it becomes selectable in the console — no code change.
  A provider with `base_url: null` still works: the user supplies the endpoint in the Base URL field.
- **Add a RAG extractor** → register it in `_EXTRACTORS` (Python) / the `.ext` switch in
  `extract_file` (Node) so `POST /api/rag/ingest` can parse a new file type. PDFs and raster images
  are routed explicitly so the optional OCR callable can be threaded through.
- **Add an OCR backend** → extend `run_ocr` (Python) / `runOcr` (Node) in `ocr_engine.py` /
  `ocr_engine.ts` with a new backend name; both normalise to the same
  `{backend, engine, text, pages, page_texts, lines}` shape, so the RAG engine and UI are unchanged.
  Serve it statically with `ocr_service` / `ocrService` (PaddleX `POST /ocr`), and report it from
  `backend_info` / `backendInfo` (`GET /api/rag/ocr/backends`).
- **Add a vision backend** → implement it in `vision_engine.py` / `vision_engine.ts` and branch on it
  in `POST /api/vision/analyze`; downstream analytics and exports are backend-agnostic.
- **Teach the catalog a new capability** → extend the classifier in `model_registry.py` /
  `model_registry.ts` and add its key to `ALL_CAPABILITIES` (+ `PREFERRED` for its default).
- **Add a benchmark** → edit `BENCHMARK` and `SAMPLE_DATA`; the loop is dataset-agnostic.
