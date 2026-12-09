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

> Note: node names carry a `_brain` suffix (e.g. `reasoning_brain`). In LangGraph a node name
> may not equal a state key, so the suffix also keeps the graph and the state unambiguous.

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
| Orchestration | LangGraph `StateGraph` + conditional edge (`_should_continue`) | Custom async generator (`runPipeline`) |
| LLM calls | `langchain-openai` `ChatOpenAI` bound to `response_format=json_object` | `openai` SDK `chat.completions` with `response_format: {type:"json_object"}` |
| Streaming | `graph.stream(..., stream_mode="updates")` | `for await (const ev of runPipeline(...))` |
| Sandbox | `e2b_code_interpreter.Sandbox` | `@e2b/code-interpreter` `Sandbox` |
| Braintrust tracing | `braintrust` logger + `BraintrustCallbackHandler` | `braintrust` `initLogger` + `braintrust/hook.mjs` preload (auto-instruments the OpenAI SDK) |
| Langfuse tracing | `langfuse` SDK + `LangfuseCallbackHandler`, `start_as_current_observation`, `propagate_attributes` | `@langfuse/tracing` `startActiveObservation` + `@langfuse/otel` `LangfuseSpanProcessor` |
| Agent Lens tracing | `agent_telemetry.py` — OTLP/protobuf `BatchSpanProcessor` on the shared provider, `bazai_span`, `promotion_gate`, `record_failure` | `telemetry.ts` — OTLPTraceExporter (proto) `BatchSpanProcessor`, `governanceSignals`, `promotionGate`, `recordFailure` |
| Evaluation | `code_evaluate` + `run_evaluation` (LangChain judge call) | `codeEvaluate` + `runEvaluation` (OpenAI SDK judge call) |
| Run history / regression | `run_history.py` — JSON store, `baseline_score` over the last 10 runs, `leaderboard()` per model | `run_history.ts` — same store + semantics |
| Runtime config | `envfile.py` — dependency-free `.env` loader, called before `app.py` imports the app | `envfile.ts` — same loader, imported for its side effect first in `server.ts` |
| Tests | `agentui/tests/test_parity.py` (pytest) | `agentui-node/test/parity.test.ts` (node:test) — both read `tests/fixtures/golden.json` |
| Server | FastAPI + Uvicorn (`app.py`, port 8000) | `node:http` (`server.ts`, port 8787) |
| Static UI | `agentui/static/index.html` | `agentui-node/static/index.html` |

Both expose the identical HTTP surface (see §7) so the two front-ends are interchangeable.

---

## 7. Web API & SSE protocol

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Serve `index.html` |
| `GET` | `/api/health` | Liveness probe: `{status, service, runtime, version, uptime_s, runs, baseline_score}` |
| `GET` | `/api/benchmark` | Return `goal`, `success_criteria`, `sample_data` |
| `GET` | `/api/runs` | Return the newest-first run history + the regression baseline (`baseline_score`, `regression_window`, `regression_tolerance`) |
| `GET` | `/api/leaderboard` | Return the run history aggregated **per model** (`runs`, `promoted`, `blocked`, `avg_score`, `best_score`, `promote_rate`), best score first |
| `POST` | `/api/keys/check` | Validate keys live (OpenAI always; E2B by creating a sandbox; Braintrust by flushing a test span; Langfuse by `auth_check`; Agent Lens by presence; Tavily by a one-result search; PageIndex by listing documents; You.com by presence) |
| `POST` | `/api/pageindex/upload` | Upload a PDF to PageIndex Cloud (`POST /doc`) and return its document id |
| `POST` | `/api/run` | Run the pipeline and stream results as Server-Sent Events |

Every response is also written to the server console as a one-line access log
(`[agentui] GET /api/runs -> 200 (3 ms)`), added as a FastAPI `@app.middleware("http")` on the
Python side and as a `res.on("finish")` hook in `createServer` on the Node side.

`/api/run` emits newline-delimited `data:` SSE frames:

```jsonc
{"type":"info",  "message":"Braintrust / Langfuse tracing enabled …"}
{"type":"node",  "round":1, "node":"reasoning_brain", "name":"Reasoning Brain", "summary":{…}}
{"type":"round", "round":1, "history":{"round":1,"status":"passed","score":0.9,"next_task":"…"}}
{"type":"final", "status":"passed", "score":0.9, "critic":{…}, "execution":{…}, "history":[…], "state":{…}}
{"type":"evaluation", "code":{"citation_present":1.0,…}, "judge":{…}, "overall":4, "failure_type":"none"}
{"type":"governance", "runtime":"python|node", "gate":{"decision":"PROMOTE|BLOCK","reasons":[…],"release":"…"}, "risk_score":0.1, "evaluation_score":0.8, "code_passed":true, "regression_passed":true, "score_regressed":false, "baseline_score":0.9, "delta":-0.1, "failure_type":"none", "regression_reason":null, "quarantine_status":"active|quarantined"}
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

- **Add a brain skill** → add a function/node and wire it into `LOOP_BRAINS` (Node) or the graph
  edges (Python). Keep the `_brain` suffix.
- **Add a tool** → register it in `READ_TOOLS`/`WRITE_TOOLS`, declare it in the Tool/Action Brain,
  and add a `SecurityPolicy` rule; it is denied until a rule exists.
- **Swap the model provider** → the Reasoning/Execution brains read the model from the request, so
  any OpenAI-compatible endpoint can be dropped in.
- **Add a benchmark** → edit `BENCHMARK` and `SAMPLE_DATA`; the loop is dataset-agnostic.
