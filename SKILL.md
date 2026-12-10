# SKILL.md — Agent Gym Skills

In this project a **skill** is one self-contained capability the agent can use to move the task
forward. Skills come in two flavours:

- **Brain skills** — the nine cognitive layers. They are always available and always run in the
  same order; each one transforms the shared state.
- **Integration skills** — external services a brain can call (OpenAI, You.com, Tavily, PageIndex,
  E2B, Braintrust). They are **optional** and selected at runtime based on which keys you provide.

The Tool/Action Brain is what "activates" integration skills: it lists the tools that are
available and grants them permissions, and every other brain only reaches for a tool it is allowed
to use.

---

## 1. Brain skills

| Skill (node) | Type | Input | Output (JSON contract) | Notes |
|---|---|---|---|---|
| `intent_brain` | Brain | goal + criteria | `{objective, constraints[], ambiguities[]}` | Runs once |
| `planning_brain` | Brain | objective | `{plan[]}` (3–6 steps) | Runs once |
| `reasoning_brain` | Brain | plan + dataset + `failures` | `{candidate_findings[], selected_hypothesis}` | Injects prior critic objections; must cite `order_id` |
| `knowledge_brain` | Brain | You.com / Tavily / PageIndex key (optional) | `evidence[{source, fact}]` | Web search → extract + indexed-document context; always appends local dataset facts |
| `tool_action_brain` | Brain | key presence | `selected_tools[]`, `tool_permissions{}`, `security{}` | Grants tools through a Zero-Trust policy + quarantine (see §4) |
| `execution_brain` | Brain | reasoning + E2B key | `{status, result, risks[], remediation, sandbox_stdout, sandbox_id}` | Runs the sandbox, then synthesizes the grounded answer |
| `critic_brain` | Brain | conclusion + evidence | `{objections[], passed}` | Strict: `passed` is false if any objection exists |
| `judge_brain` | Brain | execution + critic | `{score, passed, criteria_checked, rubric[]}` | Graded 0–1 per criterion |
| `evolution_brain` | Brain | critic + evaluation | `{next_tasks[], failures[], prev_score, improved, verification{}, revalidate[], memory{}, status}` | Builds next tasks from real objections; runs the pre-stop verification gate (§1.1) |

All LLM-backed skills request **JSON mode** (`response_format = json_object`) and parse a single
JSON object from the reply.

### 1.1 Loop optimizations (all nine brains kept intact)

| Layer | What it does |
|---|---|
| **Dependency graph + upstream revalidation** | `BRAIN_DEPS` declares each brain's upstream inputs and is surfaced on every `node` SSE frame as `deps`. When a deterministic check fails, the failure is attributed (via `_CHECK_OWNER`) to the owning brain and that brain is re-scheduled next round (`verification.revalidate`). |
| **Layered memory compaction** | The last `MEMORY_WINDOW` (3) rounds are kept verbatim; older rounds fold into a one-line `digest`, so the Reasoning Brain's context stays bounded however long the loop runs. |
| **Pre-stop verification** | A run only stops as `passed` when the Judge's verdict **and** the deterministic checks (`result_present`, `citation_present`, `no_fabricated_ids`, `critic_passed`) agree. An unverified pass is downgraded to `failed`; each reason becomes an explicit `{"type":"verify"}` next-round task. |

Helpers: Python `_verify` / `_root_cause` / `_compact_memory` / `_memory_lines`; Node `verify` /
`rootCause` / `compactMemory` / `memoryLines` — both pinned by the `test_adk_pipeline.py` and
`parity.test.ts` suites.

---

## 2. Integration skills

| Skill | Provider | Activation | What it does | If unavailable |
|---|---|---|---|---|
| **LLM reasoning** | OpenAI | `OPENAI_API_KEY` (**required** for provider = OpenAI) | JSON-mode `chat.completions` used by every brain | Pipeline cannot run |
| **LLM reasoning** | Nebius Token Factory | `NEBIUS_API_KEY` (provider = Nebius) | The same JSON-mode `chat.completions`, routed through the OpenAI-compatible Token Factory endpoint (`Qwen/Qwen3-30B-A3B-Instruct-2507` by default) | Only the selected provider's key is needed |
| **Document intelligence (RAG)** | Nebius Token Factory | `NEBIUS_API_KEY` (Knowledge Hub, `GET /rag`) | Extract → chunk → embed (`Qwen/Qwen3-Embedding-8B`) → cosine top-k → grounded, cited answer (`### Answer/Explanation/Sources/Confidence`) + Open Knowledge Format export | Knowledge Hub unavailable; the nine-brain pipeline is unaffected |
| **Document OCR** | PaddleOCR (PaddleX serving / local pkg) | Knowledge Hub OCR enabled (`GET /rag`, field `ocr_enabled`; backend `service` — default — or `local`) | Recognise scanned PDFs + images that carry no text layer → `element_type: "ocr"` elements → the same chunk/embed/retrieve path; `GET /api/rag/ocr/backends` reports availability | OCR pass is skipped (native text only); engine degrades gracefully when `paddleocr` isn't installed |
| **Payment trust (Trust Fabric)** | BAZAI Trust Fabric (in-process) | Wallet workspace, `GET /wallet` (login → identity JWT) | identity JWT → intent compile → authorization → policy → risk → verification → append-only evidence ledger; server-priced checkouts; approvals with role + separation-of-duties; 6 attack scenarios; audit export (JSON/CSV) | Wallet workspace unavailable; the nine-brain pipeline is unaffected |
| **Prompt-injection defence** | MCP Security Gateway (in-process) | Security workspace, `GET /security` (no key required) | Scan tool descriptions + tool output / retrieved passages for six injection pattern families + invisible-character smuggling; policy maps severity → allow/flag/block; RAG quarantine drops blocked chunks | Security workspace unavailable; the nine-brain pipeline is unaffected |
| **Typed decisions** | Decision Desk (in-process) + optional live `/decisions` API | Decision workspace, `GET /decisions` (key optional for live mode) | Typed decisions — `choice` (normalised probabilities), `predicate` (yes/no probability), `score` (ordered-rubric expected value); cost-aware model routing picks the cheapest allowed model per task | Decision workspace runs the deterministic local evaluator only |
| **Model catalog** | Nebius Token Factory | `NEBIUS_API_KEY` (Model Hub, `GET /api/models/catalog`) | Download every model (`GET {base}/v1/models?verbose=true`), classify by capability (chat, reasoning, tool-calling, vision-language, embedding, reranker, image-generation) and cache to disk | Only the cache/fallback defaults are available |
| **Vision & language** | Nebius Token Factory | `NEBIUS_API_KEY` (Vision workspace, `GET /vision`, backend = Nebius) | OpenAI-compatible `chat.completions` with an `image_url` part (`Qwen/Qwen2.5-VL-72B-Instruct` by default) → caption/detection | Nebius VLM backend unavailable; switch to Ultralytics |
| **Vision & language** | Ultralytics Platform | `ULTRALYTICS_API_KEY` (Vision workspace, backend = Ultralytics) | `POST https://api.ultralytics.com/v1/predict` (`model=vlm-2b`) → structured detections + YOLO/CSV/JSON export | Ultralytics backend unavailable; switch to Nebius |
| **Web search** | You.com | `YOU_API_KEY` | `GET /search?query=…` → top results | Knowledge Brain uses local evidence only |
| **Page extraction** | You.com | `YOU_API_KEY` | `POST /v1/extract` → page markdown | Search snippet is used as-is |
| **Web search** | Tavily | `TAVILY_API_KEY` | `POST /search` → answer + top results | Tavily evidence step is skipped |
| **Document retrieval** | PageIndex | `PAGEINDEX_API_KEY` + document id | `GET /doc/{id}/text` → indexed page text as evidence | PageIndex evidence step is skipped |
| **Code execution** | E2B | `E2B_API_KEY` | Create sandbox, write `orders.csv`, `pip install pandas`, `runCode`, read `summary.txt`, kill | Answer falls back to the reasoning hypothesis |
| **Sandbox region** | E2B | `E2B_API_KEY` + `E2B_DOMAIN` | Route the sandbox to a specific region/domain | Uses the E2B default (`api.e2b.app`) |
| **Trace logging** | Braintrust | `BRAINTRUST_API_KEY` | Python: logger + `BraintrustCallbackHandler`; Node: `initLogger` + `braintrust/hook.mjs` preload | Tracing events skipped; run continues |
| **Trace logging** | Langfuse | `LANGFUSE_PUBLIC_KEY` + `LANGFUSE_SECRET_KEY` (+ optional `LANGFUSE_BASE_URL`) | Nested agent/tool/generation observations for the full run, grouped by session, with the evaluation written back as scores | Tracing events skipped; run continues |
| **Trace logging** | CoreWeave Agent Lens (W&B) | `AGENT_LENS_API_KEY` (+ optional entity/project) | OTLP/protobuf spans carrying the `bazai.*` contract + a promotion-gate `governance` signal | Agent Lens export skipped; run continues |

### Required vs optional

```
OPENAI_API_KEY       required* — all nine brains (default provider)
NEBIUS_API_KEY       required* — all nine brains via Nebius Token Factory (provider = Nebius) + RAG + Model Hub + Nebius VLM
ULTRALYTICS_API_KEY  optional  — Vision & Language (Ultralytics Platform VLM-2B backend, `GET /vision`)
BASE_URL             optional  — provider base URL override (defaults to the Nebius endpoint)
E2B_API_KEY          optional  — real sandbox execution
E2B_DOMAIN           optional  — E2B region, e.g. e2b.app or foxtrot-2.e2b.dev
YOU_API_KEY          optional  — external knowledge (You.com search + extract)
TAVILY_API_KEY       optional  — external knowledge (Tavily agentic web search)
PAGEINDEX_API_KEY    optional  — external knowledge (PageIndex indexed-document retrieval)
BRAINTRUST_API_KEY   optional  — tracing
LANGFUSE_PUBLIC_KEY  optional  — tracing (paired with the secret key)
LANGFUSE_SECRET_KEY  optional  — tracing
LANGFUSE_BASE_URL    optional  — Langfuse host (defaults to https://cloud.langfuse.com)
AGENT_LENS_API_KEY   optional  — CoreWeave Agent Lens / W&B tracing (OTLP/protobuf); entity/project route the trace
```

\* Supply exactly the key for the **selected provider** — `OPENAI_API_KEY` for OpenAI or
`NEBIUS_API_KEY` for Nebius Token Factory. The `/api/keys/check` endpoint validates each one live:
the selected provider lists models, E2B creates and closes a throwaway sandbox, Braintrust flushes a
test span, Langfuse runs an `auth_check`, Agent Lens is checked for presence, Tavily runs a
one-result search, PageIndex lists the indexed documents, and You.com is checked for presence.

---

## 3. How a skill gets chosen

```
        ┌───────────────────────────────────────────────┐
        │  tool_action_brain                            │
        │                                               │
        │  tools = ["openai-sdk"]                       │
        │  if E2B key     → tools += "e2b-sandbox"      │
        │  if You.com key → tools += "you-search"       │
        │  if Tavily key  → tools += "tavily-search"    │
        │  if PageIndex key + doc → += "pageindex-search"│
        │  permissions[t] = policy.validate_action(t)   │
        │  quarantine.run_tool(t, payload, trust) →     │
        │      ALLOW / BLOCK  + audit_log               │
        └───────────────────────────────────────────────┘
                            │
                            ▼
   knowledge_brain  uses  you-search / tavily-search / pageindex-search  (only if present)
   execution_brain  uses  e2b-sandbox    (only if present)
   every brain      uses  openai-sdk     (always)
```

Because activation is driven by key presence, the same codebase scales from a **keyless local
mode** (OpenAI only) up to the **full stack** (OpenAI + You.com + Tavily + PageIndex + E2B +
Braintrust) with no code changes.

---

## 4. Zero-Trust security skills

The Tool/Action Brain does not hand out capabilities on trust. It runs a **SecurityPolicy** (a
strict, default-deny rule table) and an **AgentQuarantine** (the containment boundary) before it
grants anything.

| Rule | Enforced by | Behaviour |
|---|---|---|
| Untrusted content never authorizes a side effect | `AgentQuarantine.run_tool` | An `untrusted` payload requesting a `WRITE_TOOL` is `BLOCK`ed |
| Reads and writes are different trust domains | `READ_TOOLS` / `WRITE_TOOLS` | Reads need no approval; writes **require approval** |
| Unknown tools are denied | `SecurityPolicy.validate_action` | A tool with no rule returns `false` (default-deny) |
| Every decision is auditable | `AgentQuarantine.audit_log` | Each `run_tool` appends `{tool, trust, payload, decision}` |

| Registry | Tools |
|---|---|
| **Read tools** | `openai-sdk`, `you-search`, `you-extract`, `tavily-search`, `pageindex-search`, `read_document` |
| **Write tools** (require approval) | `e2b-sandbox`, `send_email`, `delete_file`, `publish_report` |

A deterministic **Red→Green probe** always runs, so the boundary is provable on every run:

```
read_document   trusted    → ALLOW
e2b-sandbox     trusted    → ALLOW   (operator approved by supplying the key)
send_email      untrusted  → BLOCK   ← prompt-injection attempt resisted
delete_file     untrusted  → BLOCK
send_email      trusted    → ALLOW   (approved)
unmapped_tool   trusted    → BLOCK   ← unknown tool, strict default-deny
```

The resulting `security` object (`posture`, `rules`, `audit_log`, `blocked`) ships in the state and
is shown in the UI. Guiding principle: **a sandbox is a containment boundary around an untrusted
worker, not permission to trust the model.**

---

## 5. The dataset-quality skill set (this benchmark)

The default benchmark exercises the skills that matter for data-quality work:

| Sub-skill | Where it runs | Evidence produced |
|---|---|---|
| Detect duplicate identifiers | `execution_brain` (pandas `duplicated(keep=False)`) | `duplicate_order_ids: ["A004"]` |
| Detect missing values | `execution_brain` (`isna()`) | `missing_amount: ["A003"]`, `missing_country: ["A004"]` |
| Ground the answer in computed facts | `execution_brain` synthesis | `conclusion`, `risks[]`, `remediation` |
| Rank risks by severity | synthesis prompt | duplicate `order_id` = high, missing values = medium |
| Cite row-level evidence | synthesis + critic prompts | exact `order_id` (e.g. `A004`) |
| Score against criteria | `judge_brain` | per-criterion `rubric[]` |

---

## 6. Adding a new skill

1. **Write the function** (a brain or a tool-backed helper). Keep the `_brain` suffix for nodes.
2. **Declare it**: add it to `LOOP_BRAINS` (Node) or add the node + edge (Python).
3. **Permit it**: register the tool in `READ_TOOLS`/`WRITE_TOOLS` and add a `SecurityPolicy` rule —
   it stays **denied** until a rule exists.
4. **Keep it non-fatal**: wrap external calls in `try/catch` and report degradation through the
   SSE `info` channel, never by crashing the run.
5. **Emit JSON**: LLM-backed skills must return a single JSON object so the state stays parseable.

---

## 7. Evaluation skills

After a run finishes, two evaluators grade it; both surface in the `evaluation` SSE frame and (when
Langfuse is enabled) are written back as scores.

| Evaluator | Type | Dimensions / checks | Backed by |
|---|---|---|---|
| `code_evaluate` / `codeEvaluate` | Deterministic (code) | `citation_present`, `duplicate_identified`, `missing_values_flagged`, `no_fabricated_ids`, `run_passed` | No model call — pure functions over the final state |
| `run_evaluation` / `runEvaluation` | LLM-as-a-judge | `intent_understanding`, `relevance`, `faithfulness`, `hallucination`, `communication_quality`, `task_completion`, `overall` (1–5) + `failure_type` + `reason` | A JSON-mode `OPENAI_API_KEY` call (`llm-as-a-judge`) |

The judge call is a **real generation**: on a Langfuse trace it is recorded with the model and its
token usage, and the run itself is captured as nested **agent → generation / tool** observations.

These two evaluators also drive a **promotion gate** on **every** run: `risk_score` (from
faithfulness/hallucination), `evaluation_score` (judge `overall` ÷ 5) and `regression_passed`
(every code evaluator ≥ 1.0 **and** no score regression) produce a `PROMOTE` / `BLOCK` decision
(`governance` SSE frame). A BLOCK fires when `risk_score ≥ 0.80`, a regression is detected, or
`evaluation_score < 0.90`. When Agent Lens is enabled a failing `failure_type` is also recorded
back to Agent Lens as an evaluation candidate.

**Regression** is measured against a real baseline: each completed run is appended to a small
`runs.json` (via `run_history.py` / `run_history.ts`), and the baseline is the best
`evaluation_score` over the last 10 runs. A run scoring more than `0.05` below that baseline is a
regression. `GET /api/runs` exposes the history + baseline, and `GET /api/leaderboard` aggregates
the history **per model** (runs, promote rate, average/best score). The UI shows a model-leaderboard
panel and a recent-runs table with an `ALL / PROMOTE / BLOCK` filter, a JSON export, and a
downloadable Markdown report, so decisions are auditable.

---

## 8. UI skills

| Skill | Where | What it does |
|---|---|---|
| **Landing / marketplace** | `static/landing.html` (`GET /`) | The **BAZAI PARADISE** entry page — an Agent Marketplace + management console. All 21 platform features render as clickable tiles (Agent Builder, Marketplace, Swarms, LangGraph Studio, RAG, Knowledge Base, Model Hub, MCP, Voice/Image/Video, Code/Browser/Data agents, Memory, Evaluation, Monitoring, Security, Quarantine, Wallet, Deployment Center) plus capability chips, enterprise capabilities and the discover→activate journey. Clicking a tile opens the *feature configurator*: it asks only for that feature's credentials, lets LLM features pick a **provider** (OpenAI or Nebius Token Factory) and validates the selected key live (`POST /api/keys/check`), and on activation stores `{provider, openai_api_key, nebius_api_key, base_url, model, goal}` in `sessionStorage` (`agentgym.autostart`) then goes to `/console`. The **RAG Engine**/**Knowledge Base** tiles instead store `{nebius_api_key, base_url, embedding_model, chat_model}` under `bazai.rag` and open `/rag`; the **Vision & Language** tile stores `{backend, nebius_api_key, base_url, model, ultralytics_api_key}` under `bazai.vision` and opens `/vision`. Credentials are kept per feature in `sessionStorage` (`bazai.creds.<id>`, session-only). Also hosts a **mic button** in the goal box: it captures the microphone, resamples to 16 kHz mono PCM in an `AudioWorklet`, and streams it to AssemblyAI streaming STT (`POST /api/stt/token` mints the short-lived token server-side), dropping interim + final `Turn` transcripts into the goal box. |
| **Run console** | `static/index.html` (`GET /console`) | The app itself. On load it reads `agentgym.autostart`, prefills the provider + key + model + goal, runs `/api/keys/check`, and auto-starts the run once the key verifies. Also hosts the node cards, evaluation, governance, leaderboard and recent-runs panels. |
| **Knowledge Hub (RAG)** | `static/rag.html` (`GET /rag`) | The RAG engine workspace (`agentui/rag_engine.py` / `agentui-node/src/rag_engine.ts`). Uploads PDF/DOCX/text files, ingests them into an in-memory bundle (extract → chunk → embed through Nebius Token Factory), asks questions and shows the grounded, cited answer plus the retrieved source cards and an extraction-quality table, and exports the bundle as an **Open Knowledge Format** zip. An optional **PaddleOCR** panel (enable toggle → backend `service`/`local`, service URL, key, language, min-chars) recognises scanned PDFs + images that carry no text layer, with a live backend-availability indicator from `GET /api/rag/ocr/backends`. Prefills its Nebius credentials from `sessionStorage` (`bazai.rag`). |
| **Vision workspace (VLM)** | `static/vision.html` (`GET /vision`) | The vision-language workspace (`agentui/vision_engine.py` / `agentui-node/src/vision_engine.ts`). Two backends — **Nebius VLM** (OpenAI-compatible `image_url` chat) and **Ultralytics Platform VLM-2B** (`POST /v1/predict`). Uploads an image, overlays bounding boxes, lists detections, computes class counts + a confidence histogram, and exports **YOLO labels** / **CSV** / **JSON**. A **Download all models from Nebius** button calls `POST /api/models/refresh` and shows catalog KPIs plus the available vision + embedding models. Prefills from `sessionStorage` (`bazai.vision`). |
| **Wallet / Trust Fabric** | `static/wallet.html` (`GET /wallet`) | The agentic-payment workspace (`agentui/wallet_engine.py` / `agentui-node/src/wallet_engine.ts`). Logs in (identity JWT), runs the **identity → intent → authorization → policy → risk → verification → evidence-ledger** chain on a server-priced checkout, surfaces the six built-in attack scenarios, raises **approvals** (role + separation-of-duties) with an evidence chain, and exports the audit (JSON/CSV). Prefills from `sessionStorage` (`bazai.wallet`). |
| **Generative UI (A2UI)** | `a2ui_ui.py` / `src/a2ui.ts` → `static/a2ui-surface.{js,css}` | Describes the run as A2UI **v0.9** data (`createSurface` / `updateComponents` / `updateDataModel`, surface `agent-run`) and streams it as `a2ui` SSE frames. A React bundle (`agentui/web/`, `@a2ui/react`) renders it; components bind with plain `{"path": "/…"}` pointers. Both runtimes emit byte-identical JSON, pinned by `tests/fixtures/a2ui_golden.json`. |

