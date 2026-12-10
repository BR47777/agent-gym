# Bazai Agent Gym — API Reference

Complete endpoint reference for **both** runtimes. They expose the identical surface, so any client
works against either.

| | Python | Node |
|---|---|---|
| Base URL | `http://127.0.0.1:8000` | `http://127.0.0.1:8787` |
| Impl | `agentui/app.py` (FastAPI/uvicorn) | `agentui-node/src/server.ts` (`node:http`) |
| Instance id (`runtime`) | `"python"` | `"node"` |

Request/response bodies are JSON unless noted. Errors return
`{"ok": false, "error": "<message>"}` (or, for the pipeline and MCP, an `error` frame / JSON-RPC error
object). Unicode is returned un-escaped; JSON-RPC responses use compact separators.

The whole surface is also published machine-readably: **`GET /openapi.json`** (OpenAPI 3.1, 64 paths /
67 operations), **`/llms.txt`**, **`/auth.md`**, and **`GET /api/discovery`**. See
[Discovery surfaces](#discovery-surfaces) and [MCP endpoint](#mcp-endpoint).

- **Service:** `bazai-agent-paradise` · **Version:** `1.7.0` · **Repo:** <https://github.com/BR47777/agent-gym>
- For running and testing, see [DEVELOPMENT.md](DEVELOPMENT.md).

---

## Authentication

Keys are supplied **per request in the body** (or, for provider-backed features, alongside the call)
and are **never persisted**. There is no server-side credential store.

| Role | How it authenticates | Applies to |
|---|---|---|
| **Provider keys** | `openai_api_key` / `nebius_api_key` (+ optional `base_url`, `model`) in the request body | `/api/run`, `/api/keys/check`, `/api/rag/*`, `/api/vision/*`, `/api/decisions/*` |
| **Sandbox credentials** | `sandbox_api_key` and `sandbox_project_id` in the request body | `/api/sandbox/check`, `/api/codegen/run` |
| **Trust Fabric JWT** | `POST /api/wallet/login` returns a short-lived signed identity token (`create_signed_identity_token`); pass it as `Authorization: Bearer <jwt>` on wallet calls | `/api/wallet/*` |
| **Actor identity** | `resolve_actor` accepts a `Bearer` token, else `X-Bazai-Agent` + `X-Bazai-Tenant` headers, else the dev-only `body.actor` (key-gated by `AGENT_GYM_ALLOW_BODY_ACTOR=1`); a missing tenant is a **400** | `GET /api/actor` |
| **MCP / agents** | No key on read-only tools; auth is described in **`/auth.md`** (OAuth 2.0 + CIMD metadata at `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`) | `POST /mcp`, discovery surfaces |

Provider selection: set `provider` to `"openai"` or `"nebius"` and supply the matching key. The key for
the **chosen** provider is the required one. `Request | Response` bodies per route are documented below; the
canonical JSON Schemas are in `/openapi.json` and in `agentui/discovery.json` (`schemas`).

---

## Pages (HTML)

| Method | Path | Serves |
|---|---|---|
| `GET` | `/` | Landing page (BAZAI PARADISE marketplace) — `static/landing.html` |
| `GET` | `/console` | Run console — `static/index.html` |
| `GET` | `/codegen` | Sandbox Code Generation workspace — `static/codegen.html` |
| `GET` | `/rag` | Knowledge Hub — `static/rag.html` |
| `GET` | `/vision` | Vision workspace — `static/vision.html` |
| `GET` | `/wallet` | Wallet / Trust Fabric — `static/wallet.html` |
| `GET` | `/security` | Security Gateway — `static/security.html` |
| `GET` | `/decisions` | Decision Desk — `static/decisions.html` |
| `GET` | `/observability` | AI Systems Observability — `static/observability.html` |
| `GET` | `/voice` | Voice Intelligence — `static/voice.html` |
| `GET` | `/music` | Music Studio — `static/music.html` |
| `GET` | `/static/{filename}` | Static assets (`Cache-Control: max-age=3600`) |

Every module page mounts the shared `static/module-chat.js` chat panel, which prompts inline for the
keys/documents that module needs.

Static assets (`/static/*`) are served with `Cache-Control: public, max-age=3600`, an `ETag` (so
unchanged clients get a bare **304**), and gzip. HTML pages are `Cache-Control: no-cache` (revalidated
via `ETag`). Discovery surfaces are cached for 300 s and gzipped past 1 KB (`Vary: Accept-Encoding`).

---

## Meta

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/health` | `getHealth` | Liveness probe |
| `GET` | `/api/benchmark` | `getBenchmark` | Benchmark goal, success criteria, sample data |
| `GET` | `/api/runs` | `listRuns` | Run history + regression baseline |
| `GET` | `/api/leaderboard` | `getLeaderboard` | Per-model aggregation |
| `GET` | `/api/metrics` | `getMetrics` | Prometheus text exposition |
| `GET` | `/api/integrations` | `listIntegrations` | Integration registry |
| `GET` | `/api/actor` | `getActor` | Resolve the caller to a tenant-scoped actor (`resolve_actor`) |
| `GET` | `/api/discovery` | `getDiscovery` | Machine-readable discovery descriptor |
| `POST` | `/api/keys/check` | `checkKeys` | Live key validation |
| `GET` | `/api/sandbox/capabilities` | `getSandboxCapabilities` | Enforced Nebius Sandbox code-execution envelope |
| `POST` | `/api/sandbox/check` | `checkSandbox` | Validate sandbox credentials and Python image via disposable offline probe |
| `POST` | `/api/codegen/run` | `generateAndRunCode` | Generate Python and execute only in a disposable offline Nebius Sandbox |

**`GET /api/health`** →
`{status, service, runtime, version, uptime_s, runs, baseline_score}`.

**`GET /api/benchmark`** → `{goal, success_criteria[], sample_data}`.

**`GET /api/runs`** → `{runs[], count, baseline_score, regression_window, regression_tolerance}`
(newest first).

**`GET /api/leaderboard`** → `{rows[], count}` (rows: runs, promote rate, avg/best score per model).

**`GET /api/metrics`** → Prometheus text (`agentgym_up_seconds`, `agentgym_runs_total`,
`agentgym_promoted_total`, `agentgym_blocked_total`, `agentgym_avg_evaluation_score`,
`agentgym_baseline_score`, `agentgym_build_info{runtime,version}`).

**`GET /api/integrations`** → `{version, groups[], providers[], counts{}, wired[]}`.

**`GET /api/actor`** → `{actor: {actor_id, kind, tenant, owner, roles[], scopes[]}}`. Resolution order:
`Authorization: Bearer <token>` → `X-Bazai-Agent` + `X-Bazai-Tenant` headers → dev-only `body.actor`
(enabled with `AGENT_GYM_ALLOW_BODY_ACTOR=1`). A request that resolves to **no tenant** returns **400**;
an invalid bearer token returns **401**. The tenant is what scopes every `store` read/write.

**`POST /api/keys/check`** — body `Keys`:
`{openai_api_key?, provider?, provider_api_key?, base_url?, nebius_api_key?, e2b_api_key?, you_api_key?, tavily_api_key?, pageindex_api_key?}`
→ `{<key>: {ok: true|false|null, detail}}`. Each key is validated live where possible.

---

## Sandbox Code Generation

The marketplace feature at `/codegen` generates a Python 3.12 script with the selected LLM provider
and sends it to Nebius Token Factory Sandboxes (Beta). The guest VM has networking disabled, runs
disposable operations with a 30-second execution limit and a 1 MiB output cap, and receives no API
credentials. This feature fails closed if sandbox submission or status inspection fails; generated
code is never executed by either application process.

**`GET /api/sandbox/capabilities`** → `{provider, image, networking, persistence, timeout_seconds, max_output_bytes, secrets_in_guest}`.

**`POST /api/sandbox/check`** — body `{sandbox_api_key, sandbox_project_id}` → `{ok, python_version, capabilities}`.
The check executes only a version-printing probe in the same disposable, network-disabled sandbox profile.

**`POST /api/codegen/run`** — body:
`{prompt, provider?, openai_api_key?, nebius_api_key?, provider_api_key?, base_url?, model?, sandbox_api_key, sandbox_project_id}`
→ `{code, execution: {operation_id, exit_code, timed_out, signal, stdout, stderr, stdout_truncated, stderr_truncated, ok}, capabilities}`.
Prompts are limited to 4,000 characters and generated source to 16,000. The sandbox API key and project
ID are used by the control plane only; they are not included in the operation environment or code.

Nebius Sandboxes is a Beta service; project access must be enabled separately. See the
[Nebius Sandboxes access setup](https://docs.tokenfactory.nebius.com/sandboxes/start/set-up-access.md)
and [security and data handling notes](https://docs.tokenfactory.nebius.com/sandboxes/operate/security-and-data-handling.md).

---

## Agent Gym (nine-brain pipeline)

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `POST` | `/api/run` | `runPipeline` | Run the nine brains; stream the trace as SSE |

**Request body** `RunRequest`: `{goal (required), provider?, api_key?, base_url?, model?, max_rounds?}`.

**Response:** `text/event-stream`. Each frame is a `data: <json>` line. Frame `type`s:

| Frame | Payload |
|---|---|
| `info` | status/notice lines (e.g. tracer disabled) |
| `node` | one brain's result, with `deps` (declared upstream brains) |
| `round` | round boundary marker |
| `final` | final answer |
| `a2ui` | A2UI v0.9 messages (`createSurface` / `updateComponents` / `updateDataModel`) |
| `evaluation` | LLM-as-a-judge + deterministic code-evaluator scores |
| `governance` | Zero-Trust signals + promotion gate; followed by a second `a2ui` update |
| `error` | fatal error (e.g. missing/invalid provider key) |
| `done` | terminating frame |

Full event schema: [ARCHITECTURE.md §7](ARCHITECTURE.md).

---

## Observability (four bounds)

Tag `observability`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/telemetry/meta` | `getTelemetryMeta` | The four bounds + classifier thresholds |
| `GET` | `/api/telemetry/agents` | `listTelemetryAgents` | Per-agent telemetry + bound diagnosis |
| `GET` | `/api/telemetry/bottlenecks` | `getTelemetryBottlenecks` | Each agent's diagnosed bound + per-bound counts |
| `POST` | `/api/telemetry/record` | `recordTelemetry` | Record one observation |

**`POST /api/telemetry/record`** — body `TelemetryObservation`:
`{agent_id?, model?, runtime?, task_success?, evaluation_score?, tokens_per_task?, cost_per_task?, latency_ms?, retrieval_ms?, model_ms?, retrieval_quality?, context_used?, missing_knowledge?, queue_depth?, concurrency?, failure_type?}`
→ `{ok: true, observation}`. The meta endpoints return `{ok: true, …}`.

---

## Knowledge Hub (RAG)

Tag `rag`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/rag/bundles` | `listRagBundles` | In-memory bundles for this process |
| `GET` | `/api/rag/ocr/backends` | `getOcrBackends` | Which PaddleOCR backends are available |
| `GET` | `/api/rag/search/modes` | `getRagSearchModes` | Search modes + fusion strategies |
| `POST` | `/api/rag/ingest` | `ingestRag` | Extract + chunk + embed uploaded files |
| `POST` | `/api/rag/query` | `queryRag` | Retrieve top-k → grounded, cited answer |
| `POST` | `/api/rag/export` | `exportRag` | Download the bundle as an OKF zip |
| `POST` | `/api/rag/delete` | `deleteRag` | Drop a bundle from memory |

**`POST /api/rag/ingest`** — multipart upload; optional `ocr_enabled`, `ocr_backend`, `ocr_service_url`,
`ocr_api_key`, `ocr_lang`, `ocr_min_chars`.

**`POST /api/rag/query`** — body `RagQueryRequest`:
`{query (required), bundle_id?, top_k?, search_mode?, fusion?, quarantine?, nebius_api_key?, base_url?, embedding_model?, chat_model?}`
→ a grounded answer in `### Answer / Explanation / Sources / Confidence` form. Bundles live in server
memory only; vectors and keys are never persisted.

---

## Model Hub

Tag `models`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/models/catalog` | `getModelsCatalog` | Cached, classified Nebius Token Factory catalog |
| `POST` | `/api/models/refresh` | `refreshModels` | Download + classify + cache the live catalog |

Cached to `nebius_models.json` (override `AGENT_GYM_MODELS_FILE`). Capabilities: `chat`, `reasoning`,
`tool_calling`, `vision_language`, `embedding`, `reranker`, `image_generation`.

---

## Vision & Language

Tag `vision`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `POST` | `/api/vision/analyze` | `analyzeVision` | Describe/detect in an image |
| `POST` | `/api/vision/export` | `exportVision` | Export detections (YOLO / CSV / JSON) |

**`POST /api/vision/analyze`** — body `VisionAnalyzeRequest`:
`{backend? ("nebius"|"ultralytics"), image_base64?, prompt?, classes[]?, nebius_api_key?, ultralytics_api_key?, base_url?, model?}`.

---

## Security Gateway

Tag `security`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/security/policy` | `getSecurityPolicy` | Pattern families, severities, policy |
| `POST` | `/api/security/scan` | `scanSecurity` | Scan text for injection/poisoning |
| `POST` | `/api/security/inspect` | `inspectSecurity` | Walk a JSON value, report findings + paths |
| `POST` | `/api/security/evaluate` | `evaluateSecurity` | Evaluate a `{tool, output}` payload |

**`POST /api/security/scan`** — body `SecurityScanRequest`: `{text?, quarantine?}` →
`{action ("allow"|"flag"|"block"), severity, findings[]}`. Pattern families: `instruction_override`,
`role_reassignment`, `concealment`, `hidden_block`, `secret_file_coaxing`, `tool_redirection`, plus
invisible-character smuggling.

---

## Decision Desk

Tag `decisions`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/decisions/meta` | `getDecisionsMeta` | Types, routes, task→model map, price table |
| `POST` | `/api/decisions/evaluate` | `evaluateDecision` | Evaluate a typed decision |
| `POST` | `/api/decisions/route` | `routeDecision` | Cheapest allowed model for a task + prompt |

**`POST /api/decisions/evaluate`** — body `DecisionRequest`:
`{type (required: "choice"|"predicate"|"score"), question?, options[]?, rubric[]?, live?, api_key?, base_url?}`.
Runs deterministically offline, or forwards to a live `/decisions` endpoint when `live` + `api_key` are set.

---

## Voice Intelligence

Tag `voice`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/voice/meta` | `getVoiceMeta` | Languages, dimensions, consent scopes, stages |
| `POST` | `/api/voice/evaluate` | `evaluateVoice` | Score a conversation across the dimensions |
| `POST` | `/api/voice/benchmark` | `benchmarkVoice` | Multilingual conversational benchmark |
| `GET` | `/api/voice/consents` | `listVoiceConsents` | Consent / provenance records |
| `POST` | `/api/voice/consent/grant` | `grantVoiceConsent` | Grant a consent (hash-chained) |
| `POST` | `/api/voice/consent/check` | `checkVoiceConsent` | Check every required scope is covered |
| `POST` | `/api/voice/consent/revoke` | `revokeVoiceConsent` | Revoke a consent |
| `GET` | `/api/voice/sessions` | `listVoiceSessions` | Capture sessions |
| `POST` | `/api/voice/sessions` | `createVoiceSession` | Open a session (gated on consent) |
| `POST` | `/api/voice/sessions/{session_id}/utterances` | `addVoiceUtterance` | Append an utterance |
| `POST` | `/api/voice/sessions/{session_id}/finalize` | `finalizeVoiceSession` | Finalize + compute timeline metrics |
| `GET` | `/api/voice/tasks` | `listVoiceTasks` | Annotation tasks (by stage) |
| `POST` | `/api/voice/tasks` | `createVoiceTask` | Queue an annotation task |
| `POST` | `/api/voice/tasks/{task_id}/advance` | `advanceVoiceTask` | Advance a task one stage |

**`POST /api/voice/evaluate`** — body `VoiceEvaluateRequest`: `{agent_id?, language?, turns[]?}`.

State is stored in `voice_store.json` (override `AGENT_GYM_VOICE_FILE`).

> Legal rule enforced by the model: *permission to record someone is not automatically permission to
> sell their voice or use it for voice cloning.* Consent scopes gate session creation and use.

---

## Music Studio

Tag `music`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/music/meta` | `getMusicMeta` | Genres, languages, moods, dimensions, stages, providers |
| `POST` | `/api/music/plan` | `planSong` | Deterministic song plan + backend payload |
| `POST` | `/api/music/evaluate` | `evaluateMusicTake` | Score a take across the music dimensions |
| `GET` | `/api/music/jobs` | `listMusicJobs` | The generation queue |
| `POST` | `/api/music/generate` | `generateMusic` | Plan and enqueue a job |
| `POST` | `/api/music/jobs/{job_id}/advance` | `advanceMusicJob` | Advance a job one stage |

**`POST /api/music/plan`** — body `MusicPlanRequest`:
`{prompt (required), style?, language?, duration_s?, backend?}` → `{ok: true, plan, payload}`.

**`POST /api/music/generate`** — same body → an enqueued job. **`POST /api/music/evaluate`** — body
`{job_id?, language?, dimensions?}`.

State is stored in `music_store.json` (override `AGENT_GYM_MUSIC_FILE`). Backends include the local
engine plus provider wiring for the **YuE** open music-generation model.

---

## Durable Agent Runtime

Tag `runtime`. A native durability layer (no external orchestrator) built on the tenant-scoped
JSONL store — **credential vault** (B-3.1), **durable task queue + scheduler + checkpoint/resume**
(B-3.2/3.3/3.4) and **budget governor** (B-2.5). Mirrored byte-for-byte across both runtimes.

### Credential vault (B-3.1)

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `POST` | `/api/vault/put` | `vaultPut` | Encrypt a provider key at rest; only the name comes back |
| `GET` | `/api/vault/list` | `vaultList` | The credential names on file — **never** the values |
| `POST` | `/api/vault/delete` | `vaultDelete` | Remove a credential |

**`POST /api/vault/put`** — body `{name, value}` → `{ok: true, name}`. Values are encrypted with an
HMAC-SHA256 keyset derived from `BAZAI_VAULT_KEY` (`token = bzv1:nonce:ciphertext:tag`) and never
returned. `GET /api/vault/list` → `{ok: true, names: [...], count}`. `POST /api/vault/delete` — body
`{name}` → `{ok: true, deleted: bool}`. When no master key is configured the endpoints return **503**.

### Durable task queue (B-3.2/3.3/3.4)

All task routes resolve the caller to a **tenant** (see [Authentication](#authentication)); a missing
tenant is a **400**. Records live in `tasks.jsonl` (override `BAZAI_TASKS_FILE`).

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `POST` | `/api/tasks` | `createTask` | Enqueue a task for the caller's tenant |
| `GET` | `/api/tasks?state=` | `listTasks` | List the tenant's tasks, optionally by state |
| `GET` | `/api/tasks/{task_id}` | `getTask` | Fetch one task (**404** when missing) |
| `POST` | `/api/tasks/{task_id}/resume` | `resumeTask` | Resume an interrupted/paused task from its checkpoint |
| `POST` | `/api/events` | `receiveEvent` | Webhook trigger — enqueue idempotently on `payload.id` |

**`POST /api/tasks`** — body `TaskCreateRequest`:
`{agent (required), goal (required), trigger?="webhook", priority?="medium", policy?, budget?}` →
`{ok: true, task}`. **`POST /api/events`** — body `{agent, goal, payload?}`; `payload.id` doubles as the
**idempotency key** so a redelivered webhook returns the original task instead of a duplicate.

**Task record** — `schema` · `id` · `tenant` · `agent` · `trigger` (`scheduled`/`webhook`/`agent`/
`human`) · `goal` · `state` · `checkpoint` · `attempts` · `priority` (`low`/`medium`/`high`) · `policy`
(`{max_attempts, backoff_s}`) · `budget` · `events[]` (each `{ts, state, actor, reason?}`) · `gate` ·
`approval` · `idempotency_key` · `lease_expires_at` · `fencing_token` · `next_run_at` · `created_at` ·
`updated_at`.

**State machine** — `queued → claimed → running → done | paused | failed → retry → dead_letter`.
Every transition appends to `events` with actor + ts. Invariants: a task cannot reach `done` without a
non-null `gate` (**I3**); retries stop at `max_attempts` and move to `dead_letter`; a **stale fencing
token** is rejected; an expired **lease** is reclaimed by the scheduler.

**Scheduler** — one heartbeat per runtime (Python `asyncio` task; Node `setInterval`, 5 s) sweeps due
tasks and recovers abandoned leases. All trigger types funnel into the one queue.

### Budget governor (B-2.5)

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `GET` | `/api/governor/meta` | `getGovernorMeta` | Limits, degrade ratio, prices, scopes |
| `POST` | `/api/governor/limits` | `resolveGovernorLimits` | Resolve + tighten limits (agent can only tighten) |
| `POST` | `/api/governor/check` | `checkGovernorBudget` | Budget gateway: `allow` / `degrade` / `pause` |
| `POST` | `/api/governor/accrue` | `accrueGovernorUsage` | Add one call's tokens/cost/duration/retries |

**`POST /api/governor/limits`** — body `{limits?, requested?}` → `{ok, limits, clamped}`. `requested`
is clamped **down** to the platform limits, so an agent can never raise a cap. **`POST
/api/governor/check`** — body `{usage?, limits?}` → `{ok, action, breaches, ratios, remaining}` where
`action` is `allow` (below the degrade ratio), `degrade` (≥ `0.8` of a limit) or `pause` (at/over a
limit). **`POST /api/governor/accrue`** — body `{usage?, delta?}` → `{ok, usage}`.

Limits: `max_tokens` · `max_api_spend_usd` · `max_duration_s` · `max_retries`, at
`tenant`/`agent`/`workflow` scope.

---

## Wallet / Payment Trust Fabric

Tag `wallet`.

| Method | Path | operationId | Purpose |
|---|---|---|---|
| `POST` | `/api/wallet/login` | `walletLogin` | Sign in → short-lived identity JWT |
| `GET` | `/api/wallet/scenarios` | `listWalletScenarios` | Demo attack scenarios |
| `GET` | `/api/wallet/merchants` | `listWalletMerchants` | Merchant catalog |
| `POST` | `/api/wallet/evaluate` | `walletEvaluate` | Intent → authorize → policy → risk → verify → evidence |
| `POST` | `/api/wallet/checkouts` | `createWalletCheckout` | Create a **server-priced** checkout |
| `GET` | `/api/wallet/checkouts/{checkout_id}` | `getWalletCheckout` | Get a checkout |
| `POST` | `/api/wallet/approvals` | `createWalletApproval` | Raise an approval request |
| `GET` | `/api/wallet/approvals` | `listWalletApprovals` | List approvals |
| `GET` | `/api/wallet/approvals/{approval_id}` | `getWalletApproval` | Get an approval |
| `POST` | `/api/wallet/approvals/{approval_id}/decision` | `decideWalletApproval` | Approve/reject (separation-of-duties) |
| `GET` | `/api/wallet/approvals/{approval_id}/evidence` | `getWalletEvidence` | Read the evidence chain |
| `GET` | `/api/wallet/audit/export` | `exportWalletAudit` | Export the audit ledger (JSON or CSV) |

**`POST /api/wallet/login`** — body `WalletLoginRequest`: `{user?, roles[]?}` → `{token, …}` (JWT).
**`POST /api/wallet/evaluate`** — body `WalletEvaluateRequest`: `{scenario?, intent?, amount_usd?, merchant?}`.
Checkouts are always priced server-side — a client cannot set the price.

---

## Utilities

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/stt/token` | Mint a short-lived AssemblyAI streaming token for landing-page voice input |
| `POST` | `/api/pageindex/upload` | Upload a PDF for Knowledge-Brain indexed retrieval |

---

## Discovery surfaces

Every surface below is rendered from the single source of truth `agentui/discovery.json` (mirrored
byte-identical to `agentui-node/discovery.json`). JSON documents carry
`Cache-Control: public, max-age=300`; absolute URLs use the request's origin.

| Method | Path | Media type | Purpose |
|---|---|---|---|
| `GET` | `/.well-known/ai-catalog.json` | `application/json` | **Find me** — catalog of everything this service offers |
| `GET` | `/.well-known/agent-card.json` | `application/json` | **Find me** — A2A agent card (capabilities + skills) |
| `GET` | `/.well-known/mcp.json` | `application/json` | **Use me** — MCP server manifest (tools, resources, transport) |
| `GET` | `/openapi.json` | `application/json` | **Read me** — OpenAPI 3.1 description (61 paths / 64 operations) |
| `GET` | `/llms.txt` | `text/plain` | **Read me** — LLM-oriented index of docs and endpoints |
| `GET` | `/auth.md` | `text/markdown` | **Trust me** — how agents authenticate |
| `GET` | `/.well-known/oauth-authorization-server` | `application/json` | **Trust me** — OAuth 2.0 AS metadata (RFC 8414) |
| `GET` | `/.well-known/oauth-protected-resource` | `application/json` | **Trust me** — OAuth 2.0 protected-resource metadata (RFC 9728) |
| `GET` | `/.well-known/security.txt` | `text/plain` | **Trust me** — vulnerability reporting (RFC 9116) |
| `GET` | `/robots.txt` | `text/plain` | **Read me** — crawler policy (allow agents, block mutating routes) |
| `GET` | `/api/discovery` | `application/json` | JSON index of every discovery surface |

**`GET /api/discovery`** →
`{ok, name, version, description, repo, contact, surfaces[], scopes[], capabilities[], tools[], counts{capabilities, tools, scopes, endpoints}}`.

> FastAPI's built-in spec is parked at `/api/openapi-native.json`, so the custom `/openapi.json` route
> is authoritative and identical in both runtimes.

---

## MCP endpoint

| Method | Path | operationId |
|---|---|---|
| `POST` | `/mcp` | `mcpJsonRpc` |

JSON-RPC 2.0, protocol version **`2025-06-18`**. Accepts a single message object **or a batch array**
(each answered in order). A request with no `id` (a notification) returns **HTTP 204** with no body.

**Methods:** `initialize`, `ping`, `tools/list`, `tools/call`. Notification methods
(`notifications/initialized`, `notifications/cancelled`) are accepted silently.

**`initialize`** → `{protocolVersion, capabilities, serverInfo}`.
**`ping`** → `{}`.
**`tools/list`** → `{tools: [{name, description, inputSchema, annotations{readOnlyHint}}]}` (14 tools).
**`tools/call`** → `{content: [{type: "text", text: "<JSON>"}], isError: false}`; unknown tool →
JSON-RPC error `-32602`; unknown method → `-32601`; malformed request → `-32600`.

The 14 read-only tools map one-to-one to REST routes:

| Tool | HTTP |
|---|---|
| `get_health` | `GET /api/health` |
| `get_benchmark` | `GET /api/benchmark` |
| `list_runs` | `GET /api/runs` |
| `get_leaderboard` | `GET /api/leaderboard` |
| `list_integrations` | `GET /api/integrations` |
| `get_discovery` | `GET /api/discovery` |
| `get_telemetry_meta` | `GET /api/telemetry/meta` |
| `list_telemetry_agents` | `GET /api/telemetry/agents` |
| `get_bottlenecks` | `GET /api/telemetry/bottlenecks` |
| `list_models` | `GET /api/models/catalog` |
| `get_security_policy` | `GET /api/security/policy` |
| `get_decisions_meta` | `GET /api/decisions/meta` |
| `get_voice_meta` | `GET /api/voice/meta` |
| `get_music_meta` | `GET /api/music/meta` |

### Example

```jsonc
// request  →  POST /mcp
{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
 "params": {"name": "get_benchmark", "arguments": {}}}

// response
{"jsonrpc": "2.0", "id": 1,
 "result": {"content": [{"type": "text", "text": "{\"goal\":\"…\"}"}], "isError": false}}
```

```powershell
# PowerShell smoke test
$body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
Invoke-RestMethod -Uri http://127.0.0.1:8000/mcp -Method Post -ContentType application/json -Body $body -UseBasicParsing
```

---

## Errors

| Case | Response |
|---|---|
| Business/validation failure | `200` with `{"ok": false, "error": "…"}` |
| Pipeline failure | SSE `error` frame, then `done` |
| MCP unknown tool | `{"jsonrpc":"2.0","id":…,"error":{"code":-32602,"message":"Unknown tool: …"}}` |
| MCP unknown method | JSON-RPC error `-32601` |
| MCP malformed request | JSON-RPC error `-32600` |

Every request is written to the server console as a one-line access log
(`[agentui] GET /api/runs -> 200 (3 ms)`).
