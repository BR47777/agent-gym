/**
 * AgentUI (Node/TypeScript) - web front-end for the Nine-Brain Agent Gym.
 *
 * Run with: node --import braintrust/hook.mjs --import tsx src/server.ts
 *
 * Keys are supplied by the user in the browser and used per-request only;
 * nothing is written to disk. When a Braintrust key is provided, `initLogger()`
 * wires the user's project and the `braintrust/hook.mjs` preload auto-instruments
 * every OpenAI SDK call, so traces land in the Braintrust dashboard.
 *
 * When Langfuse keys are provided, an OpenTelemetry `LangfuseSpanProcessor` is
 * started and the full agent run is captured as nested agent/generation/tool
 * observations, with the evaluation written back as scores.
 */
// Loads .env (if present) as a side effect before any module reads process.env.
import "./envfile.js";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { initLogger, flush } from "braintrust";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { LangfuseClient } from "@langfuse/client";
import { startActiveObservation, propagateAttributes } from "@langfuse/tracing";
import {
  capabilities as sandboxCapabilities,
  MAX_CODE_CHARS,
  runCode as runSandboxCode,
} from "./sandbox_engine.js";

import {
  BENCHMARK,
  SAMPLE_DATA,
  runPipeline,
  runEvaluation,
  type Keys,
  type LangfuseObservation,
} from "./gym.js";
import { SURFACE_ID, buildGovernanceMessages } from "./a2ui.js";
import * as integrations from "./integrations.js";
import {
  SERVICE_NAME,
  SERVICE_VERSION,
  agentLensResource,
  applyAttributes,
  createAgentLensProcessor,
  governanceSignals,
  promotionGate,
  recordFailure,
} from "./telemetry.js";
import {
  baselineScore,
  recordRun,
  recentRuns,
  loadRuns,
  leaderboard,
  metrics,
  REGRESSION_WINDOW,
  REGRESSION_TOLERANCE,
} from "./run_history.js";
import {
  MAX_CHARS,
  OVERLAP_CHARS,
  VectorIndex,
  SparseIndex,
  hybridSearch,
  SEARCH_MODES,
  FUSIONS,
  DEFAULT_SEARCH_MODE,
  DEFAULT_FUSION,
  answerQuestion,
  buildOkfZip,
  embedTexts,
  extractFile,
  makeChunks,
  qualityReport,
  type Chunk,
  type Element,
} from "./rag_engine.js";
import {
  backendInfo as ocrBackendInfo,
  runOcr,
  type OcrResult,
} from "./ocr_engine.js";
import { dig, loadCatalog, refresh as refreshCatalog } from "./model_registry.js";
import {
  evaluate as securityEvaluate,
  policy as securityPolicy,
  scanMatches as securityScanMatches,
  scanText as securityScanText,
  scanValue as securityScanValue,
} from "./security_gateway.js";
import {
  buildChoiceRequest as decisionBuildChoice,
  buildPredicateRequest as decisionBuildPredicate,
  buildScoreRequest as decisionBuildScore,
  callDecisionsApi as decisionCallApi,
  evaluate as decisionEvaluate,
  meta as decisionMeta,
  route as decisionRoute,
} from "./decision_engine.js";
import {
  DEFAULT_CLASSES as VISION_DEFAULT_CLASSES,
  ULTRALYTICS_MODEL,
  analyzeNebius,
  analytics as visionAnalytics,
  dataUrl as visionDataUrl,
  detectionsToCsv,
  detectionsToJson,
  exportYoloLabels,
  extractDetections,
  predictUltralytics,
} from "./vision_engine.js";
import {
  STORE as WALLET_STORE,
  WalletError,
  evaluateTransaction as walletEvaluate,
  listScenarios as walletScenarios,
  login as walletLogin,
  resolveActor,
  verifySignedIdentityToken,
} from "./wallet_engine.js";
import {
  agentSummary as telemetryAgents,
  bottlenecks as telemetryBottlenecks,
  meta as telemetryMeta,
  record as telemetryRecord,
} from "./telemetry_engine.js";
import * as voice from "./voice_engine.js";
import * as music from "./music_engine.js";
import * as discovery from "./discovery.js";
import * as taskQueueMod from "./task_queue.js";
import * as governor from "./resource_governor.js";
import { Vault as CredentialVault, VaultError } from "./vault.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.resolve(__dirname, "..", "static");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const STARTED = Date.now();
const TASKS_TICK_MS = 5000; // durable-task scheduler heartbeat: ms between sweeps (B-3.3)

// Nebius Token Factory is OpenAI-compatible; the provider selectbox in the UI
// swaps the API key + base URL instead of the SDK. Kept in sync with the
// Python runtime (agentui/app.py).
const NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";
const NEBIUS_CHAT_MODEL = "Qwen/Qwen3-30B-A3B-Instruct-2507";
const NEBIUS_EMBEDDING_MODEL = "Qwen/Qwen3-Embedding-8B";
const NEBIUS_VISION_MODEL = "Qwen/Qwen2.5-VL-72B-Instruct";
const OPENAI_DEFAULT_MODEL = "gpt-4o-mini";

/**
 * Resolve (apiKey, baseUrl, model) for the selected provider.
 *
 * OpenAI and Nebius keep their original behaviour. Any other provider in the
 * integration registry (`integrations.json`) is resolved from its spec, with
 * its key taken from the generic `providerKey` field (the UI's provider key).
 */
function resolveLlm(
  provider: string,
  openaiKey: string,
  nebiusKey: string,
  baseUrl: string,
  model: string,
  providerKey = "",
): { key: string; baseUrl: string; model: string } {
  const name = (provider || "openai").trim().toLowerCase();
  if (name === "openai") {
    return {
      key: (openaiKey || "").trim(),
      baseUrl: (baseUrl || "").trim(),
      model: (model || "").trim() || OPENAI_DEFAULT_MODEL,
    };
  }
  const spec = integrations.resolve(name);
  if (spec.openai_compatible) {
    let key = (providerKey || "").trim();
    if (!key && name === "nebius") key = (nebiusKey || "").trim();
    const base = (baseUrl || "").trim() || spec.base_url;
    const mdl = (model || "").trim() || spec.default_model || OPENAI_DEFAULT_MODEL;
    return { key, baseUrl: base, model: mdl };
  }
  return {
    key: (providerKey || openaiKey || "").trim(),
    baseUrl: (baseUrl || "").trim(),
    model: (model || "").trim() || OPENAI_DEFAULT_MODEL,
  };
}

function llmClient(key: string, baseUrl: string): OpenAI {
  return new OpenAI({ apiKey: key, ...(baseUrl ? { baseURL: baseUrl } : {}) });
}

// In-memory Knowledge Hub registry: bundle_id -> {chunks, index, ...}. The
// vectors live server-side only; the browser never holds embeddings or keys.
const RAG_BUNDLES = new Map<
  string,
  {
    name: string;
    chunks: Chunk[];
    index: VectorIndex;
    sparse: SparseIndex;
    embedding_model: string;
    dimensions: number;
    sources: string[];
    created: number;
  }
>();

/** Build an OpenAI-compatible client for Nebius (or a custom base URL). */
function ragClient(nebiusKey: string, baseUrl: string): OpenAI {
  const key = (nebiusKey || "").trim();
  if (!key) throw new Error("Nebius Token Factory API key is required");
  return new OpenAI({
    apiKey: key,
    baseURL: (baseUrl || "").trim() || NEBIUS_BASE_URL,
    timeout: 90_000,
    maxRetries: 3,
  });
}

// --- Telemetry wiring ------------------------------------------------------
// The OTel SDK can only be started once per process, so a single runtime hosts
// both tracers: the Langfuse span processor and (optionally) the CoreWeave
// Agent Lens OTLP/protobuf processor. It is created lazily on the first run
// that supplies keys and then reused.
interface TelemetryRuntime {
  langfuseEnabled: boolean;
  lensEnabled: boolean;
  publicKey: string;
  client: LangfuseClient | null;
  processor: LangfuseSpanProcessor | null;
  lensProcessor: BatchSpanProcessor | null;
  lensUrl: string;
  sdk: NodeSDK;
}
let TELEMETRY: TelemetryRuntime | null = null;

interface RuntimeConfig {
  langfusePublicKey: string;
  langfuseSecretKey: string;
  langfuseBaseUrl: string;
  lensApiKey: string;
  lensEntity: string;
  lensProject: string;
  lensEndpoint: string;
}

function ensureRuntime(cfg: RuntimeConfig): TelemetryRuntime {
  if (TELEMETRY) return TELEMETRY;
  const spanProcessors: any[] = [];

  let processor: LangfuseSpanProcessor | null = null;
  let client: LangfuseClient | null = null;
  const langfuseEnabled = Boolean(cfg.langfusePublicKey && cfg.langfuseSecretKey);
  if (langfuseEnabled) {
    processor = new LangfuseSpanProcessor({
      publicKey: cfg.langfusePublicKey,
      secretKey: cfg.langfuseSecretKey,
      baseUrl: cfg.langfuseBaseUrl || undefined,
      environment: "agent-gym",
    });
    spanProcessors.push(processor);
    client = new LangfuseClient({
      publicKey: cfg.langfusePublicKey,
      secretKey: cfg.langfuseSecretKey,
      baseUrl: cfg.langfuseBaseUrl || undefined,
    });
  }

  let lensProcessor: BatchSpanProcessor | null = null;
  let lensUrl = "";
  const lensEnabled = Boolean(cfg.lensApiKey);
  if (lensEnabled) {
    const lens = createAgentLensProcessor({
      apiKey: cfg.lensApiKey,
      entity: cfg.lensEntity,
      project: cfg.lensProject,
      endpoint: cfg.lensEndpoint,
    });
    lensProcessor = lens.processor;
    lensUrl = lens.url;
    spanProcessors.push(lensProcessor);
  }

  // The Agent Lens resource carries the W&B project routing attributes; when
  // only Langfuse is enabled the SDK keeps its default resource.
  const sdkConfig: any = { spanProcessors };
  if (lensEnabled) sdkConfig.resource = agentLensResource(cfg.lensEntity, cfg.lensProject);
  const sdk = new NodeSDK(sdkConfig);
  sdk.start();

  TELEMETRY = { langfuseEnabled, lensEnabled, publicKey: cfg.langfusePublicKey, client, processor, lensProcessor, lensUrl, sdk };
  return TELEMETRY;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const GZIP_MIN = 1024; // only compress bodies worth compressing
// full path -> { mtimeMs, size, raw, etag }; static assets are immutable at runtime.
const STATIC_CACHE = new Map<string, { mtimeMs: number; size: number; raw: Buffer; etag: string }>();

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res: http.ServerResponse, obj: any, status = 200, headers: http.OutgoingHttpHeaders = {}): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(body);
}

/**
 * Serve a static file with ETag/304 revalidation, gzip and Cache-Control.
 *
 * Files are read once and cached by mtime+size, so repeat requests skip disk
 * I/O entirely; unchanged clients get a bare 304 with no body.
 */
function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, file: string, maxAge = 300): void {
  const full = path.join(STATIC_DIR, file);
  if (!full.startsWith(STATIC_DIR)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(full);
  } catch {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  let hit = STATIC_CACHE.get(full);
  if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
    const raw = fs.readFileSync(full);
    hit = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      raw,
      etag: `"${st.mtimeMs.toString(16)}-${st.size.toString(16)}"`,
    };
    STATIC_CACHE.set(full, hit);
  }
  const headers: Record<string, string> = {
    ETag: hit.etag,
    "Cache-Control": maxAge === 0 ? "no-cache" : `public, max-age=${maxAge}`,
    Vary: "Accept-Encoding",
  };
  if (req.headers["if-none-match"] === hit.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let body = hit.raw;
  if (body.length >= GZIP_MIN && String(req.headers["accept-encoding"] || "").includes("gzip")) {
    body = zlib.gzipSync(body);
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Type"] = MIME[path.extname(full)] || "application/octet-stream";
  res.writeHead(200, headers);
  res.end(body);
}

function keysFromBody(body: any): Keys {
  return {
    openaiApiKey: (body.openai_api_key || "").trim(),
    provider: (body.provider || "openai").trim(),
    providerApiKey: (body.provider_api_key || "").trim(),
    baseUrl: (body.base_url || "").trim(),
    nebiusApiKey: (body.nebius_api_key || "").trim(),
    e2bApiKey: (body.e2b_api_key || "").trim(),
    e2bDomain: (body.e2b_domain || "").trim(),
    braintrustApiKey: (body.braintrust_api_key || "").trim(),
    langfusePublicKey: (body.langfuse_public_key || "").trim(),
    langfuseSecretKey: (body.langfuse_secret_key || "").trim(),
    langfuseBaseUrl: (body.langfuse_base_url || "").trim(),
    youApiKey: (body.you_api_key || "").trim(),
    tavilyApiKey: (body.tavily_api_key || "").trim(),
    pageindexApiKey: (body.pageindex_api_key || "").trim(),
    pageindexDocId: (body.pageindex_doc_id || "").trim(),
    agentlensApiKey: (body.agentlens_api_key || "").trim(),
    agentlensEntity: (body.agentlens_entity || "").trim(),
    agentlensProject: (body.agentlens_project || "").trim(),
    agentlensEndpoint: (body.agentlens_endpoint || "").trim(),
  };
}

function errText(e: any): string {
  return String(e?.message ?? e).slice(0, 240);
}

async function checkKeys(body: any): Promise<any> {
  const results: any = {};

  // OpenAI: live validation (required unless the Nebius provider is selected).
  const openaiKey = (body.openai_api_key || "").trim();
  if (!openaiKey) {
    results.openai = { ok: null, detail: "not provided (required unless provider = nebius)" };
  } else {
    try {
      await new OpenAI({ apiKey: openaiKey }).models.list();
      results.openai = { ok: true, detail: "API key valid" };
    } catch (e) {
      results.openai = { ok: false, detail: errText(e) };
    }
  }

  // Nebius Token Factory: validate the key by listing models on the endpoint.
  const nebiusKey = (body.nebius_api_key || "").trim();
  if (nebiusKey) {
    try {
      const base = (body.base_url || "").trim() || NEBIUS_BASE_URL;
      const ids = new Set<string>();
      const list = await new OpenAI({ apiKey: nebiusKey, baseURL: base }).models.list();
      for (const m of list.data) ids.add(m.id);
      let detail = `API key valid (${ids.size} models visible)`;
      const model = (body.model || "").trim();
      if (model && ids.has(model)) detail += `; model '${model}' available`;
      results.nebius = { ok: true, detail };
    } catch (e) {
      results.nebius = { ok: false, detail: errText(e) };
    }
  } else {
    results.nebius = { ok: null, detail: "not provided (optional)" };
  }

  // E2B: actually create and close a sandbox to validate the key.
  const e2bKey = (body.e2b_api_key || "").trim();
  const e2bDomain = (body.e2b_domain || "").trim();
  if (e2bKey) {
    try {
      const { Sandbox } = await import("@e2b/code-interpreter");
      const sbx = await Sandbox.create({ apiKey: e2bKey, ...(e2bDomain ? { domain: e2bDomain } : {}) });
      try {
        await sbx.runCode("print('ok')");
      } finally {
        await sbx.kill();
      }
      results.e2b = {
        ok: true,
        detail: `sandbox created, ran code, and closed successfully${e2bDomain ? ` (domain=${e2bDomain})` : ""}`,
      };
    } catch (e) {
      results.e2b = { ok: false, detail: `sandbox failed: ${errText(e)}` };
    }
  } else {
    results.e2b = { ok: null, detail: "not provided (optional)" };
  }

  // Braintrust: init a logger + push and flush a test span to validate the key.
  const btKey = (body.braintrust_api_key || "").trim();
  if (btKey) {
    try {
      const logger = initLogger({ apiKey: btKey, projectName: "Bazai-Agent-Gym" });
      const span = logger.startSpan({ name: "key-check" });
      span.log({ input: "key-check", output: "ok" });
      span.end();
      await flush();
      results.braintrust = { ok: true, detail: "logger verified and a test span was flushed" };
    } catch (e) {
      results.braintrust = { ok: false, detail: `braintrust failed: ${errText(e)}` };
    }
  } else {
    results.braintrust = { ok: null, detail: "not provided (optional)" };
  }

  // Langfuse: validate the key pair against the public projects endpoint.
  const lfPublic = (body.langfuse_public_key || "").trim();
  const lfSecret = (body.langfuse_secret_key || "").trim();
  if (lfPublic && lfSecret) {
    try {
      const base = ((body.langfuse_base_url || "").trim() || "https://cloud.langfuse.com").replace(/\/$/, "");
      const auth = Buffer.from(`${lfPublic}:${lfSecret}`).toString("base64");
      const resp = await fetch(`${base}/api/public/projects`, {
        headers: { Authorization: `Basic ${auth}` },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      results.langfuse = { ok: true, detail: "keys valid (traces + scores enabled)" };
    } catch (e) {
      results.langfuse = { ok: false, detail: `langfuse failed: ${errText(e)}` };
    }
  } else {
    results.langfuse = { ok: null, detail: "not provided (optional)" };
  }

  // CoreWeave Agent Lens (W&B): OTLP/protobuf tracing. Validated as "provided"
  // because the ingest endpoint only responds to a real OTLP export.
  const lensKey = (body.agentlens_api_key || "").trim();
  if (lensKey) {
    const entity = (body.agentlens_entity || "").trim();
    const project = (body.agentlens_project || "").trim();
    const route = entity && project ? `${entity}/${project}` : "(resource attributes not set)";
    results.agentlens = {
      ok: true,
      detail: `traces + failure/evaluation signals will export to Agent Lens (project route: ${route})`,
    };
  } else {
    results.agentlens = { ok: null, detail: "not provided (optional)" };
  }

  // You.com: optional.
  if ((body.you_api_key || "").trim()) {
    results.you = { ok: true, detail: "provided; used for the Knowledge Brain" };
  } else {
    results.you = { ok: null, detail: "not provided (optional)" };
  }

  // Tavily: run a tiny live search to validate the key.
  const tavilyKey = (body.tavily_api_key || "").trim();
  if (tavilyKey) {
    try {
      const resp = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: tavilyKey, query: "ping", max_results: 1, search_depth: "basic" }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json: any = await resp.json();
      const n = (json.results ?? []).length;
      results.tavily = { ok: true, detail: `search key valid (${n} result(s))` };
    } catch (e) {
      results.tavily = { ok: false, detail: `tavily failed: ${errText(e)}` };
    }
  } else {
    results.tavily = { ok: null, detail: "not provided (optional)" };
  }

  // PageIndex: validate the key by listing documents (READ tier).
  const pageindexKey = (body.pageindex_api_key || "").trim();
  if (pageindexKey) {
    try {
      const resp = await fetch("https://api.pageindex.ai/docs?limit=1", {
        headers: { Authorization: `Bearer ${pageindexKey}` },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json: any = await resp.json();
      let detail = "document key valid" + (json.total !== undefined ? ` (${json.total} document(s))` : "");
      const docId = (body.pageindex_doc_id || "").trim();
      if (docId) detail += `; using doc ${docId}`;
      results.pageindex = { ok: true, detail };
    } catch (e) {
      results.pageindex = { ok: false, detail: `pageindex failed: ${errText(e)}` };
    }
  } else {
    results.pageindex = { ok: null, detail: "not provided (optional)" };
  }

  // Any other registry provider: validate the generic provider key live.
  const prov = (body.provider || "").trim().toLowerCase();
  if (prov && prov !== "openai" && prov !== "nebius" && (body.provider_api_key || "").trim()) {
    const spec = integrations.resolve(prov);
    const base = (body.base_url || "").trim() || spec.base_url;
    if (!base) {
      results[prov] = {
        ok: false,
        detail: "no base URL known for this provider; set the Base URL field",
      };
    } else {
      try {
        await new OpenAI({ apiKey: (body.provider_api_key || "").trim(), baseURL: base }).models.list();
        results[prov] = { ok: true, detail: `API key valid at ${base}` };
      } catch (e) {
        results[prov] = { ok: false, detail: errText(e) };
      }
    }
  }

  results.ok =
    Boolean(results.openai.ok) ||
    Boolean(results.nebius.ok) ||
    (prov !== "" && prov !== "openai" && prov !== "nebius" && Boolean(results[prov]?.ok));
  return results;
}

async function pageindexUpload(body: any): Promise<any> {
  const key = (body.pageindex_api_key || "").trim();
  if (!key) return { ok: false, error: "PageIndex API key is required to upload" };
  if (!body.file_base64) return { ok: false, error: "No file provided" };
  try {
    // Upload a PDF to PageIndex Cloud and return its document id.
    const buf = Buffer.from(body.file_base64, "base64");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(buf)]), body.filename || "document.pdf");
    form.append("algorithm", "none");
    form.append("wait", "60");
    const resp = await fetch("https://api.pageindex.ai/doc", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    });
    const json: any = await resp.json();
    if (!resp.ok) throw new Error(json?.error?.message || `HTTP ${resp.status}`);
    return { ok: true, doc_id: json.doc_id || json.id, name: json.name, status: json.status };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

async function sttToken(body: any): Promise<any> {
  // Mint a short-lived AssemblyAI streaming token. The user's key is exchanged
  // server-side, so it never appears in a client-side WebSocket URL.
  const key = (body.assemblyai_api_key || "").trim();
  if (!key) return { ok: false, error: "AssemblyAI API key is required" };
  try {
    const resp = await fetch(
      "https://streaming.assemblyai.com/v3/token?expires_in_seconds=60",
      { headers: { Authorization: key } }, // no "Bearer" prefix for streaming
    );
    const json: any = await resp.json();
    if (!resp.ok) throw new Error(json?.error || `HTTP ${resp.status}`);
    return { ok: true, token: json.token, expires_in_seconds: json.expires_in_seconds };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

// --- RAG Engine / Knowledge Hub --------------------------------------------
async function ragIngest(body: any): Promise<any> {
  const files = Array.isArray(body.files) ? body.files : [];
  if (!files.length) return { ok: false, error: "No files provided" };

  let client: OpenAI;
  try {
    client = ragClient(body.nebius_api_key, body.base_url || "");
  } catch (e: any) {
    return { ok: false, error: String(e.message ?? e) };
  }

  const embeddingModel = (body.embedding_model || "").trim() || NEBIUS_EMBEDDING_MODEL;

  // PaddleOCR: recognise scanned PDFs and images that carry no text layer.
  const ocrEnabled = Boolean(body.ocr_enabled);
  const ocrBackend = (body.ocr_backend || "service").trim() || "service";
  const ocrMinChars = Number(body.ocr_min_chars) || 20;
  const ocr: ((data: Buffer, filename: string) => Promise<OcrResult>) | undefined = ocrEnabled
    ? (data, filename) =>
        runOcr(data, filename, {
          backend: ocrBackend,
          serviceUrl: body.ocr_service_url || "",
          apiKey: body.ocr_api_key || "",
          lang: body.ocr_lang || "",
        })
    : undefined;

  const elements: Element[] = [];
  const fileErrors: Array<{ file: string; error: string }> = [];
  for (const f of files) {
    try {
      const data = Buffer.from(String(f.file_base64 || ""), "base64");
      elements.push(
        ...(await extractFile(f.filename || "document", data, { ocr, ocr_min_chars: ocrMinChars })),
      );
    } catch (e: any) {
      fileErrors.push({ file: f.filename, error: String(e.message ?? e).slice(0, 200) });
    }
  }
  if (!elements.length) {
    return { ok: false, error: "No readable content extracted", file_errors: fileErrors };
  }

  const report = qualityReport(elements);
  const chunks = makeChunks(
    elements,
    Number(body.max_chars) || MAX_CHARS,
    Number(body.overlap_chars) || OVERLAP_CHARS,
  );
  if (!chunks.length) return { ok: false, error: "No chunks produced", file_errors: fileErrors };

  let vectors: number[][];
  try {
    vectors = await embedTexts(client, embeddingModel, chunks.map((c) => c.text));
  } catch (e: any) {
    return { ok: false, error: `Embedding failed: ${String(e.message ?? e).slice(0, 300)}` };
  }

  const index = new VectorIndex();
  index.add(vectors, chunks);
  const sparse = new SparseIndex(); // BM25 half of hybrid retrieval
  sparse.add(chunks);
  const bundleId = crypto.randomBytes(6).toString("hex");
  const sources = [...new Set(chunks.map((c) => c.source))].sort();
  const dimensions = vectors[0]?.length ?? 0;
  RAG_BUNDLES.set(bundleId, {
    name: sources.join(", ").slice(0, 120),
    chunks,
    index,
    sparse,
    embedding_model: embeddingModel,
    dimensions,
    sources,
    created: Date.now() / 1000,
  });
  return {
    ok: true,
    bundle_id: bundleId,
    name: sources.join(", ").slice(0, 120),
    documents: report,
    chunks: chunks.length,
    dimensions,
    embedding_model: embeddingModel,
    file_errors: fileErrors,
  };
}

async function ragQuery(body: any): Promise<any> {
  const bundle = RAG_BUNDLES.get((body.bundle_id || "").trim());
  if (!bundle) return { ok: false, error: "Unknown bundle — ingest documents first" };
  const question = (body.question || "").trim();
  if (!question) return { ok: false, error: "Question is required" };

  let client: OpenAI;
  try {
    client = ragClient(body.nebius_api_key, body.base_url || "");
  } catch (e: any) {
    return { ok: false, error: String(e.message ?? e) };
  }

  const chatModel = (body.chat_model || "").trim() || NEBIUS_CHAT_MODEL;
  const topK = Math.max(1, Math.min(Number(body.top_k) || 5, 20));
  const mode = String(body.search_mode || DEFAULT_SEARCH_MODE).trim().toLowerCase();
  const fusion = String(body.fusion || DEFAULT_FUSION).trim().toLowerCase();
  let queryVector: number[];
  try {
    queryVector = (await embedTexts(client, bundle.embedding_model, [question]))[0];
  } catch (e: any) {
    return { ok: false, error: `Embedding failed: ${String(e.message ?? e).slice(0, 300)}` };
  }

  const matches = hybridSearch(bundle.index, bundle.sparse, queryVector, question, topK, mode, fusion);
  // Security gateway: scan retrieved passages for indirect prompt injection.
  const security = securityScanMatches(matches);
  let finalMatches = matches;
  let quarantined = 0;
  if (body.quarantine && Number(security.blocked) > 0) {
    const blocked = new Set((security.chunks as Array<Record<string, unknown>>)
      .filter((c) => c.action === "block")
      .map((c) => c.index as number));
    quarantined = blocked.size;
    finalMatches = matches.filter((_, index) => !blocked.has(index));
  }
  const result = await answerQuestion(client, chatModel, question, finalMatches);
  return {
    ok: result.status !== "error",
    top_k: topK,
    search_mode: mode,
    fusion,
    retrieved: finalMatches.length,
    security,
    quarantined,
    ...result,
  };
}

function ragBundlesList(): any {
  return {
    bundles: [...RAG_BUNDLES.entries()].map(([bundleId, b]) => ({
      bundle_id: bundleId,
      name: b.name,
      chunks: b.chunks.length,
      sources: b.sources,
      embedding_model: b.embedding_model,
      dimensions: b.dimensions,
      created: b.created,
    })),
  };
}

// --- Vision / Vision-Language ----------------------------------------------
const num = (v: any, fallback = 0): number => (Number.isFinite(Number(v)) ? Number(v) : fallback);

async function visionAnalyze(body: any): Promise<any> {
  const imageB64 = body.image_base64 || "";
  if (!imageB64) return { ok: false, error: "No image provided" };
  const imageBytes = Buffer.from(imageB64, "base64");
  if (!imageBytes.length) return { ok: false, error: "image_base64 is not valid base64" };

  const classes = Array.isArray(body.classes) && body.classes.length ? body.classes : VISION_DEFAULT_CLASSES;
  const backend = (body.backend || "nebius").trim().toLowerCase();

  if (backend === "ultralytics") {
    try {
      const payload = await predictUltralytics(
        body.ultralytics_api_key || "", imageBytes, body.filename || "image.jpg",
        classes, (body.ultralytics_model || "").trim() || ULTRALYTICS_MODEL);
      const detections = extractDetections(payload);
      return {
        ok: true, backend: "ultralytics", classes, detections,
        analytics: visionAnalytics(detections, classes),
        image_width: num(body.image_width) || num(dig(payload, "width")),
        image_height: num(body.image_height) || num(dig(payload, "height")),
        raw: payload,
      };
    } catch (e) {
      return { ok: false, error: `Ultralytics failed: ${errText(e)}` };
    }
  }

  let client: OpenAI;
  try {
    client = ragClient(body.nebius_api_key, body.base_url || "");
  } catch (e: any) {
    return { ok: false, error: String(e.message ?? e) };
  }
  const model = (body.model || "").trim() || NEBIUS_VISION_MODEL;
  try {
    const result = await analyzeNebius(client, model, visionDataUrl(imageBytes), body.prompt || "");
    return { ok: true, backend: "nebius", classes, ...result };
  } catch (e) {
    return { ok: false, error: `Vision model failed: ${errText(e)}` };
  }
}

function visionExport(res: http.ServerResponse, body: any): void {
  const fmt = (body.format || "yolo").trim().toLowerCase();
  const classes = Array.isArray(body.classes) && body.classes.length ? body.classes : VISION_DEFAULT_CLASSES;
  const detections = Array.isArray(body.detections) && body.detections.length
    ? body.detections : (body.raw ? extractDetections(body.raw) : []);
  let content: string;
  let ext: string;
  let media: string;
  if (fmt === "csv") {
    content = detectionsToCsv(detections); ext = "csv"; media = "text/csv";
  } else if (fmt === "json") {
    content = detectionsToJson(body.raw || {}, detections, classes); ext = "json"; media = "application/json";
  } else {
    content = exportYoloLabels(detections, classes, [num(body.image_width, 1) || 1, num(body.image_height, 1) || 1]);
    ext = "txt"; media = "text/plain";
  }
  res.writeHead(200, {
    "Content-Type": `${media}; charset=utf-8`,
    "Content-Disposition": `attachment; filename="detections.${ext}"`,
  });
  res.end(content);
}

async function handleRun(req: http.IncomingMessage, res: http.ServerResponse, body: any): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const sse = (obj: any) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const keys = keysFromBody(body);
  // Resolve the selected provider -> (apiKey, baseUrl, model). Nebius Token
  // Factory is OpenAI-compatible, so only the key + base URL change.
  const llm = resolveLlm(body.provider || "openai", body.openai_api_key || "",
    body.nebius_api_key || "", body.base_url || "", body.model || "",
    body.provider_api_key || "");
  keys.openaiApiKey = llm.key;
  keys.baseUrl = llm.baseUrl;
  const model = llm.model;
  const rounds = parseInt(String(body.rounds || 3), 10) || 3;
  const goal = (body.goal || "").trim();

  const provName = (body.provider || "openai").trim().toLowerCase();
  if (provName && provName !== "openai") {
    const label = integrations.resolve(provName).label || provName;
    sse({ type: "info", message: `Provider: ${label} (model=${model})` });
  }

  const btKey = (body.braintrust_api_key || "").trim();
  let loggerEnabled = false;
  if (btKey) {
    try {
      initLogger({ apiKey: btKey, projectName: "Bazai-Agent-Gym" });
      loggerEnabled = true;
      sse({
        type: "info",
        message:
          "Braintrust tracing enabled (project='Bazai-Agent-Gym', OpenAI SDK auto-instrumented via braintrust/hook.mjs)",
      });
    } catch (e) {
      sse({ type: "info", message: `Braintrust disabled: ${errText(e)}` });
    }
  }

  // Langfuse + CoreWeave Agent Lens: optional tracers sharing one OTel provider.
  // Langfuse captures the full agent run with nested tool/generation
  // observations and receives the evaluation scores; Agent Lens receives the
  // same spans (with the bazai.* contract) plus the failure/evaluation signals.
  const lfPublic = keys.langfusePublicKey || "";
  const lfSecret = keys.langfuseSecretKey || "";
  const lensKey = keys.agentlensApiKey || "";
  let langfuseEnabled = Boolean(lfPublic && lfSecret);
  let lensEnabled = Boolean(lensKey);
  if (langfuseEnabled || lensEnabled) {
    try {
      const rt = ensureRuntime({
        langfusePublicKey: lfPublic,
        langfuseSecretKey: lfSecret,
        langfuseBaseUrl: keys.langfuseBaseUrl || "",
        lensApiKey: lensKey,
        lensEntity: keys.agentlensEntity || "",
        lensProject: keys.agentlensProject || "",
        lensEndpoint: keys.agentlensEndpoint || "",
      });
      if (langfuseEnabled && rt.publicKey !== lfPublic) {
        langfuseEnabled = false;
        sse({
          type: "info",
          message: "Langfuse tracing already initialized for a different key; restart the server to change it.",
        });
      } else if (langfuseEnabled) {
        sse({
          type: "info",
          message:
            "Langfuse tracing enabled (full agent run + nested tool/generation observations, with evaluation scores)",
        });
      }
      if (lensEnabled && rt.lensUrl) {
        sse({ type: "info", message: `Agent Lens telemetry enabled (OTLP -> ${rt.lensUrl})` });
      }
    } catch (e) {
      langfuseEnabled = false;
      lensEnabled = false;
      sse({ type: "info", message: `Telemetry disabled: ${errText(e)}` });
    }
  }

  // Group related runs so Langfuse can roll them up into one session.
  const sessionId =
    "agent-gym-" + crypto.createHash("md5").update(`${goal}|${model}`).digest("hex").slice(0, 10);

  // The Bazai metadata contract + GenAI semantic conventions applied to the
  // run's root span (folded into the existing Langfuse OTel span).
  const rootAttrs: Record<string, unknown> = {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.conversation.id": sessionId,
    "user.id": "agent-gym-user",
    "gen_ai.request.model": model,
    "bazai.agent_id": "nine-brain-agent-gym",
    "bazai.agent_version": "1.0.0",
    "bazai.tenant_id": "agent-gym-tenant",
    "bazai.workflow_id": "nine-brain-eval",
    "bazai.security_policy": "zero-trust",
    "bazai.quarantine_status": "active",
    "bazai.model": model,
    "gen_ai.input.messages": JSON.stringify([{ role: "user", content: goal || BENCHMARK.goal }]),
  };

  // The regression baseline is the best recent score, read *before* this run
  // is recorded so a run never becomes its own baseline.
  const baseline = baselineScore();

  let lastState: any = null;

  // Stream the pipeline, then score the finished run with the evaluators.
  const runAndEvaluate = async (obs?: LangfuseObservation): Promise<any> => {
    let finalState: any = null;
    for await (const ev of runPipeline({ keys, model, rounds, goal, tracing: langfuseEnabled })) {
      if (ev.type === "final") finalState = ev.state;
      sse(ev);
    }
    if (!finalState) return null;
    lastState = finalState;
    try {
      const outcome = await runEvaluation(llmClient(llm.key, llm.baseUrl), model, finalState, obs);
      const judge = outcome.judge ?? {};
      sse({
        type: "evaluation",
        code: outcome.code,
        judge,
        overall: judge.overall,
        failure_type: judge.failure_type,
      });
      return outcome;
    } catch (e) {
      sse({ type: "info", message: `Evaluation skipped: ${errText(e)}` });
      return null;
    }
  };

  // Turn the evaluation into a Bazai control-plane decision. The promotion gate
  // is always computed (its score also feeds the regression baseline); the Agent
  // Lens span enrichment and failure signal are only produced when Agent Lens is
  // enabled, but the run is always recorded for the run history / export.
  const governanceFrame = (span: Span | undefined, outcome: any): any | null => {
    if (!outcome) return null;
    const code = outcome.code ?? {};
    const judge = outcome.judge ?? {};
    const signals = governanceSignals(code, judge, baseline);
    const gate = promotionGate(
      signals.evaluation_score,
      signals.risk_score,
      signals.regression_passed,
      signals.regression_reason,
    );
    const quarantine = gate.decision === "BLOCK" ? "quarantined" : "active";
    if (lensEnabled) {
      if (signals.failure_type && signals.failure_type !== "none") {
        recordFailure(
          "nine-brain-agent-gym",
          signals.failure_type,
          signals.risk_score,
          quarantine,
          String(judge.reason ?? "").slice(0, 500),
        );
      }
      if (span) {
        applyAttributes(span, {
          "bazai.risk_score": signals.risk_score,
          "bazai.evaluation_score": signals.evaluation_score,
          "bazai.quarantine_status": quarantine,
          "gen_ai.output.messages": JSON.stringify([
            { role: "assistant", content: String(lastState?.execution?.result ?? "") },
          ]),
        });
        if (gate.decision === "BLOCK") span.setStatus({ code: SpanStatusCode.ERROR, message: gate.reasons.join("; ") });
      }
    }
    recordRun({
      runtime: "node",
      session_id: sessionId,
      goal: goal || BENCHMARK.goal,
      model,
      evaluation_score: signals.evaluation_score,
      risk_score: signals.risk_score,
      code_passed: signals.code_passed,
      regression_passed: signals.regression_passed,
      baseline_score: signals.baseline_score,
      delta: signals.delta,
      failure_type: signals.failure_type,
      decision: gate.decision,
      reasons: gate.reasons,
    });
    // Feed the AI Systems Observability engine: one observation per run,
    // accumulated from the same signals (no second meter). The bottleneck
    // classifier diagnoses this agent's bound from the stored stream.
    telemetryRecord({
      agent_id: "nine-brain-agent-gym",
      model,
      runtime: "node",
      task_success: Boolean(signals.code_passed) && signals.failure_type === "none",
      evaluation_score: signals.evaluation_score,
      latency_ms: Math.round((Date.now() - runStarted) * 10) / 10,
      failure_type: signals.failure_type || "none",
      source: "run",
    });
    return { type: "governance", runtime: "node", gate, ...signals, quarantine_status: quarantine };
  };

  // The governance decision, plus the A2UI update that fills the gate card.
  const governanceFrames = (outcome: any, gov: any): any[] => {
    if (!gov) return [];
    return [
      gov,
      {
        type: "a2ui",
        surface_id: SURFACE_ID,
        messages: buildGovernanceMessages(outcome?.code ?? {}, outcome?.judge ?? {}, gov.gate ?? {}),
      },
    ];
  };

  const runStarted = Date.now();
  try {
    if (langfuseEnabled && TELEMETRY && TELEMETRY.client) {
      const lf = TELEMETRY;
      await startActiveObservation(
        "Nine-Brain Agent Gym",
        async (root) => {
          root.update({
            input: { goal: goal || "(benchmark)", model, rounds },
            metadata: { runtime: "node", session_id: sessionId },
          });
          if (lensEnabled) applyAttributes(root.otelSpan as unknown as Span, rootAttrs);
          const obs: LangfuseObservation = {
            score: (name, value, dataType) =>
              lf.client!.score.observation({ otelSpan: root.otelSpan }, { name, value, dataType }),
          };
          const outcome = await propagateAttributes(
            {
              sessionId,
              userId: "agent-gym-user",
              environment: "agent-gym",
              traceName: "Nine-Brain Agent Gym",
              tags: ["agent-gym", "node"],
            },
            async () => runAndEvaluate(obs),
          );
          const gov = governanceFrame(root.otelSpan as unknown as Span, outcome);
          for (const frame of governanceFrames(outcome, gov)) sse(frame);
          root.update({
            output: outcome?.judge ?? null,
            metadata: {
              runtime: "node",
              session_id: sessionId,
              trace_quality: {
                full_agent_run: true,
                nested_observations: true,
                tool_calls_present: true,
                judge_generation_present: true,
                judge_usage_recorded: true,
              },
            },
          });
        },
        { asType: "agent" },
      );
    } else if (lensEnabled) {
      // Agent Lens only: emit the run as a single invoke_agent root span.
      const tracer = trace.getTracer(SERVICE_NAME, SERVICE_VERSION);
      await tracer.startActiveSpan("invoke_agent", async (span) => {
        applyAttributes(span, rootAttrs);
        const outcome = await runAndEvaluate(undefined);
        const gov = governanceFrame(span, outcome);
        for (const frame of governanceFrames(outcome, gov)) sse(frame);
        span.end();
      });
    } else {
      // No tracer: still run the pipeline and compute the promotion gate so the
      // regression baseline / run history keeps updating.
      const outcome = await runAndEvaluate(undefined);
      const gov = governanceFrame(undefined, outcome);
      for (const frame of governanceFrames(outcome, gov)) sse(frame);
    }
  } catch (e) {
    sse({ type: "error", message: errText(e) });
  }

  if (loggerEnabled) {
    try {
      await flush();
      sse({ type: "info", message: "Braintrust traces flushed to the dashboard" });
    } catch (e) {
      sse({ type: "info", message: `Braintrust flush failed: ${errText(e)}` });
    }
  }

  if (langfuseEnabled && TELEMETRY && TELEMETRY.processor && TELEMETRY.client) {
    try {
      await TELEMETRY.processor.forceFlush();
      await TELEMETRY.client.flush();
      sse({ type: "info", message: "Langfuse traces flushed to the dashboard" });
    } catch (e) {
      sse({ type: "info", message: `Langfuse flush failed: ${errText(e)}` });
    }
  }

  if (lensEnabled && TELEMETRY && TELEMETRY.lensProcessor) {
    try {
      await TELEMETRY.lensProcessor.forceFlush();
      sse({ type: "info", message: "Agent Lens traces + failure signals flushed (OTLP)" });
    } catch (e) {
      sse({ type: "info", message: `Agent Lens flush failed: ${errText(e)}` });
    }
  }

  sse({ type: "done" });
  res.end();
}

// --- BAZAI Wallet — agentic payment trust ----------------------------------
/** Resolve the caller's identity from a signed ``Authorization: Bearer`` token. */
function walletIdentity(req: http.IncomingMessage): any {
  const header = String(req.headers["authorization"] || "");
  const [scheme, token] = header.split(" ");
  if ((scheme || "").toLowerCase() !== "bearer" || !token || !token.trim()) {
    throw new WalletError(401, "Missing bearer token");
  }
  const payload = verifySignedIdentityToken(token.trim());
  if (!payload) throw new WalletError(401, "Invalid or expired identity token");
  return payload;
}

function sendWalletError(res: http.ServerResponse, e: any): void {
  if (e instanceof WalletError) sendJson(res, { detail: e.detail }, e.status);
  else sendJson(res, { detail: errText(e) }, 500);
}

/** Resolve *any* caller (token, agent headers, or key-gated body) to a tenant actor (B-0.2). */
function actor(req: http.IncomingMessage): any {
  return resolveActor(req.headers);
}

/** Open the encrypted vault, or write a 503 when no master key is configured (B-3.1). */
function openVault(res: http.ServerResponse): CredentialVault | null {
  try {
    return new CredentialVault();
  } catch (e: any) {
    sendJson(res, { detail: e instanceof VaultError ? e.message : errText(e) }, 503);
    return null;
  }
}

/** A durable task queue scoped to the resolved actor's tenant (B-3.2). */
function taskQueue(req: http.IncomingMessage): taskQueueMod.TaskQueue {
  return taskQueueMod.TaskQueue.forActor(actor(req));
}

/** Map a task/actor error to its status (TaskError/WalletError -> 4xx, else 500). */
function sendTaskError(res: http.ServerResponse, e: any): void {
  if (e instanceof taskQueueMod.TaskError) sendJson(res, { detail: e.message }, 400);
  else if (e instanceof WalletError) sendJson(res, { detail: e.detail }, e.status);
  else sendJson(res, { detail: errText(e) }, 500);
}

/**
 * Render one discovery surface (JSON or text) for the request's origin.
 *
 * Bodies are gzipped past `GZIP_MIN` (the catalog and OpenAPI documents are
 * large), with `Vary: Accept-Encoding` so caches key on the encoding.
 */
function discoveryDocument(req: http.IncomingMessage, res: http.ServerResponse, p: string, origin: string): void {
  const cache: Record<string, string> = { "Cache-Control": "public, max-age=300", Vary: "Accept-Encoding" };
  let body: Buffer;
  let contentType: string;
  if (discovery.JSON_SURFACES[p]) {
    body = Buffer.from(JSON.stringify(discovery.document(discovery.JSON_SURFACES[p], origin, SERVICE_VERSION)));
    contentType = "application/json; charset=utf-8";
  } else {
    const [name, mediaType] = discovery.TEXT_SURFACES[p];
    body = Buffer.from(discovery.document(name, origin, SERVICE_VERSION));
    contentType = mediaType;
  }
  if (body.length >= GZIP_MIN && String(req.headers["accept-encoding"] || "").includes("gzip")) {
    body = zlib.gzipSync(body);
    cache["Content-Encoding"] = "gzip";
  }
  res.writeHead(200, { "Content-Type": contentType, ...cache });
  res.end(body);
}

/** The read-only tools exposed over MCP, mapped to their implementations. */
function mcpTools(origin: string): Record<string, () => any> {
  return {
    get_health: () => ({
      status: "ok",
      service: SERVICE_NAME,
      runtime: "node",
      version: SERVICE_VERSION,
      uptime_s: Math.round((Date.now() - STARTED) / 100) / 10,
      runs: loadRuns().length,
      baseline_score: baselineScore(),
    }),
    get_benchmark: () => ({
      goal: BENCHMARK.goal, success_criteria: BENCHMARK.success_criteria, sample_data: SAMPLE_DATA,
    }),
    list_runs: () => ({
      runs: recentRuns(50), count: loadRuns().length, baseline_score: baselineScore(),
    }),
    get_leaderboard: () => ({ rows: leaderboard(), count: loadRuns().length }),
    list_integrations: () => integrations.summary(),
    get_discovery: () => discovery.meta(origin, SERVICE_VERSION),
    get_telemetry_meta: () => ({ ok: true, ...telemetryMeta() }),
    list_telemetry_agents: () => {
      const agents = telemetryAgents();
      return { ok: true, agents, count: agents.length };
    },
    get_bottlenecks: () => ({ ok: true, ...telemetryBottlenecks() }),
    list_models: () => {
      const cached = loadCatalog();
      return cached
        ? { ok: true, cached: true, ...cached }
        : { ok: false, cached: false, error: "No catalog cached yet — POST /api/models/refresh with a Nebius key." };
    },
    get_security_policy: () => ({ ok: true, ...securityPolicy() }),
    get_decisions_meta: () => ({ ok: true, ...decisionMeta() }),
    get_voice_meta: () => ({ ok: true, ...voice.meta() }),
    get_music_meta: () => ({ ok: true, ...music.meta() }),
  };
}

/** Run one MCP tool by name (the handler map mirrors the REST routes). */
function mcpCallTool(name: string, origin: string): any {
  return mcpTools(origin)[name]();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);
  const p = url.pathname;

  // Tag each request with an id, and log method, path, status, latency.
  const requestId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  res.setHeader("X-Request-Id", requestId);
  const startedAt = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    console.log(`[agentui] ${requestId} ${req.method} ${p} -> ${res.statusCode} (${ms.toFixed(0)} ms)`);
  });

  if (req.method === "GET" && (p === "/" || p === "/landing.html")) {
    // The landing page: explains each brain and model, then connects a key.
    serveStatic(req, res, "landing.html", 0);
    return;
  }
  if (req.method === "GET" && (p === "/console" || p === "/index.html")) {
    // The run console (the app itself) reached after a model is chosen.
    serveStatic(req, res, "index.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/codegen") {
    serveStatic(req, res, "codegen.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/favicon.ico") {
    serveStatic(req, res, "favicon.svg", 3600);
    return;
  }
  if (req.method === "GET" && p.startsWith("/static/")) {
    serveStatic(req, res, p.slice("/static/".length), 3600);
    return;
  }
  if (req.method === "GET" && p === "/.well-known/poppy.json") {
    const template = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "poppy.json"), "utf-8"));
    template.organization.domain = url.hostname;
    sendJson(res, template, 200, { "Cache-Control": "public, max-age=300" });
    return;
  }
  // --- Agent-friendly discovery surfaces (see discovery.json) ----------------
  if (req.method === "GET" && (discovery.JSON_SURFACES[p] || discovery.TEXT_SURFACES[p])) {
    discoveryDocument(req, res, p, url.origin);
    return;
  }
  if (req.method === "POST" && p === "/mcp") {
    // Model Context Protocol JSON-RPC: initialize, ping, tools/list, tools/call.
    const body = await readBody(req);
    const batch = Array.isArray(body);
    const messages = batch ? body : [body];
    const replies: any[] = [];
    for (const message of messages) {
      if (!message || typeof message !== "object") {
        replies.push(discovery.mcpError(null, -32600, "Invalid Request"));
        continue;
      }
      const reply = discovery.mcpMessage(message, url.origin, SERVICE_VERSION, mcpCallTool);
      if (reply !== null) replies.push(reply);
    }
    if (replies.length === 0) {
      res.writeHead(204);
      res.end();
      return;
    }
    sendJson(res, batch ? replies : replies[0]);
    return;
  }
  if (req.method === "GET" && p === "/api/benchmark") {
    sendJson(res, { goal: BENCHMARK.goal, success_criteria: BENCHMARK.success_criteria, sample_data: SAMPLE_DATA });
    return;
  }
  if (req.method === "GET" && p === "/api/runs") {
    sendJson(res, {
      runs: recentRuns(50),
      count: loadRuns().length,
      baseline_score: baselineScore(),
      regression_window: REGRESSION_WINDOW,
      regression_tolerance: REGRESSION_TOLERANCE,
    });
    return;
  }
  if (req.method === "GET" && p === "/api/leaderboard") {
    sendJson(res, { rows: leaderboard(), count: loadRuns().length });
    return;
  }
  if (req.method === "GET" && p === "/api/telemetry/meta") {
    // Describe the four bounds and the classifier thresholds.
    sendJson(res, { ok: true, ...telemetryMeta() });
    return;
  }
  if (req.method === "GET" && p === "/api/telemetry/agents") {
    // Per-agent telemetry across the four dimensions, with its bound diagnosis.
    const agents = telemetryAgents();
    sendJson(res, { ok: true, agents, count: agents.length });
    return;
  }
  if (req.method === "GET" && p === "/api/telemetry/bottlenecks") {
    // The actionable view: each agent's diagnosed bound, plus per-bound counts.
    sendJson(res, { ok: true, ...telemetryBottlenecks() });
    return;
  }
  if (req.method === "POST" && p === "/api/telemetry/record") {
    // Record one observation (explicit API for external agents / runtimes).
    const b = await readBody(req);
    const payload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(b || {})) {
      if (v !== undefined && v !== null) payload[k] = v;
    }
    payload.source = payload.source ?? "api";
    sendJson(res, { ok: true, observation: telemetryRecord(payload) });
    return;
  }
  if (req.method === "GET" && p === "/api/health") {
    sendJson(res, {
      status: "ok",
      service: SERVICE_NAME,
      runtime: "node",
      version: SERVICE_VERSION,
      uptime_s: Math.round((Date.now() - STARTED) / 100) / 10,
      runs: loadRuns().length,
      baseline_score: baselineScore(),
    });
    return;
  }
  if (req.method === "GET" && p === "/api/actor") {
    try {
      sendJson(res, { actor: actor(req) });
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  if (req.method === "GET" && p === "/api/metrics") {
    // Prometheus text exposition of process + run-history metrics.
    const m = metrics();
    const uptime = Math.round((Date.now() - STARTED) / 100) / 10;
    const num = (v: number | null) => (v === null ? "NaN" : String(v));
    const body = [
      "# HELP agentgym_up_seconds Process uptime in seconds.",
      "# TYPE agentgym_up_seconds gauge",
      `agentgym_up_seconds ${uptime}`,
      "# HELP agentgym_runs_total Total recorded runs.",
      "# TYPE agentgym_runs_total counter",
      `agentgym_runs_total ${m.runs}`,
      "# HELP agentgym_promoted_total Runs whose promotion gate returned PROMOTE.",
      "# TYPE agentgym_promoted_total counter",
      `agentgym_promoted_total ${m.promoted}`,
      "# HELP agentgym_blocked_total Runs whose promotion gate returned BLOCK.",
      "# TYPE agentgym_blocked_total counter",
      `agentgym_blocked_total ${m.blocked}`,
      "# HELP agentgym_avg_evaluation_score Average evaluation score over all runs.",
      "# TYPE agentgym_avg_evaluation_score gauge",
      `agentgym_avg_evaluation_score ${num(m.avg_score)}`,
      "# HELP agentgym_baseline_score Regression baseline (best of the recent window).",
      "# TYPE agentgym_baseline_score gauge",
      `agentgym_baseline_score ${num(m.baseline_score)}`,
      "# HELP agentgym_build_info Build information (always 1).",
      "# TYPE agentgym_build_info gauge",
      `agentgym_build_info{runtime="node",version="${SERVICE_VERSION}"} 1`,
    ].join("\n") + "\n";
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
    res.end(body);
    return;
  }
  if (req.method === "POST" && p === "/api/keys/check") {
    sendJson(res, await checkKeys(await readBody(req)));
    return;
  }
  if (req.method === "GET" && p === "/api/sandbox/capabilities") {
    sendJson(res, sandboxCapabilities());
    return;
  }
  if (req.method === "POST" && p === "/api/sandbox/check") {
    const body = await readBody(req);
    try {
      const result = await runSandboxCode(
        String(body.sandbox_api_key || ""),
        String(body.sandbox_project_id || ""),
        "import platform\nprint(platform.python_version())",
      );
      if (!result.ok) {
        sendJson(res, { detail: "Sandbox probe did not complete successfully" }, 502);
        return;
      }
      sendJson(res, {
        ok: true,
        python_version: String(result.stdout).trim(),
        capabilities: sandboxCapabilities(),
      });
    } catch (e) {
      const message = errText(e);
      sendJson(res, { detail: message }, message.includes("required") || message.includes("characters") ? 400 : 502);
    }
    return;
  }
  if (req.method === "POST" && p === "/api/codegen/run") {
    const body = await readBody(req);
    const prompt = String(body.prompt || "").trim();
    const sandboxKey = String(body.sandbox_api_key || "").trim();
    const sandboxProject = String(body.sandbox_project_id || "").trim();
    if (!prompt || prompt.length > 4000) {
      sendJson(res, { detail: "Prompt must contain 1-4000 characters" }, 400);
      return;
    }
    if (!sandboxKey || !sandboxProject) {
      sendJson(res, { detail: "Nebius Sandbox API key and project ID are required" }, 400);
      return;
    }
    const provider = String(body.provider || "openai");
    const llm = resolveLlm(
      provider,
      String(body.openai_api_key || ""),
      String(body.nebius_api_key || ""),
      String(body.base_url || ""),
      String(body.model || ""),
      String(body.provider_api_key || ""),
    );
    if (!llm.key) {
      sendJson(res, { detail: "An API key for the selected model provider is required" }, 400);
      return;
    }
    try {
      const response = await llmClient(llm.key, llm.baseUrl).chat.completions.create({
        model: llm.model,
        temperature: 0.1,
        messages: [
          {
            role: "system",
            content:
              "Write a single self-contained Python 3.12 script for the user's request. " +
              "Return only executable Python source without Markdown fences. Use only the " +
              "Python standard library; do not install packages or access the network. " +
              "The script will run in an isolated, disposable sandbox without network access.",
          },
          { role: "user", content: prompt },
        ],
      });
      let code = (response.choices[0]?.message?.content || "").trim();
      code = code.replace(/^```(?:python)?\s*([\s\S]*?)\s*```$/i, "$1");
      if (!code) throw new Error("The model returned no Python source");
      if (code.length > MAX_CODE_CHARS) throw new Error(`Generated code exceeds ${MAX_CODE_CHARS} characters`);
      const execution = await runSandboxCode(sandboxKey, sandboxProject, code);
      sendJson(res, { code, execution, capabilities: sandboxCapabilities() });
    } catch (e) {
      const message = errText(e);
      const status = message.includes("required") || message.includes("characters") ? 400
        : message.includes("still running") ? 504 : 502;
      sendJson(res, { detail: message }, status);
    }
    return;
  }
  if (req.method === "POST" && p === "/api/run") {
    await handleRun(req, res, await readBody(req));
    return;
  }
  if (req.method === "POST" && p === "/api/pageindex/upload") {
    sendJson(res, await pageindexUpload(await readBody(req)));
    return;
  }
  if (req.method === "POST" && p === "/api/stt/token") {
    sendJson(res, await sttToken(await readBody(req)));
    return;
  }
  if (req.method === "GET" && p === "/rag") {
    // The Knowledge Hub workspace: ingest documents and ask grounded questions.
    serveStatic(req, res, "rag.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/api/rag/bundles") {
    sendJson(res, ragBundlesList());
    return;
  }
  if (req.method === "GET" && p === "/api/rag/ocr/backends") {
    // Report which PaddleOCR backends this runtime can use.
    sendJson(res, ocrBackendInfo());
    return;
  }
  if (req.method === "GET" && p === "/api/rag/search/modes") {
    // Report the retrieval modes and hybrid fusion strategies available.
    sendJson(res, {
      modes: [...SEARCH_MODES],
      fusions: [...FUSIONS],
      default_mode: DEFAULT_SEARCH_MODE,
      default_fusion: DEFAULT_FUSION,
    });
    return;
  }
  if (req.method === "POST" && p === "/api/rag/ingest") {
    sendJson(res, await ragIngest(await readBody(req)));
    return;
  }
  if (req.method === "POST" && p === "/api/rag/query") {
    sendJson(res, await ragQuery(await readBody(req)));
    return;
  }
  if (req.method === "POST" && p === "/api/rag/delete") {
    const b = await readBody(req);
    sendJson(res, { ok: RAG_BUNDLES.delete((b.bundle_id || "").trim()) });
    return;
  }
  if (req.method === "POST" && p === "/api/rag/export") {
    const b = await readBody(req);
    const bundle = RAG_BUNDLES.get((b.bundle_id || "").trim());
    if (!bundle) {
      sendJson(res, { ok: false, error: "Unknown bundle" });
      return;
    }
    const zip = buildOkfZip(bundle.chunks);
    const safe = bundle.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60) || "bundle";
    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${safe}.okf.zip"`,
    });
    res.end(zip);
    return;
  }
  if (req.method === "GET" && p === "/vision") {
    // The Vision / Vision-Language workspace.
    serveStatic(req, res, "vision.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/api/integrations") {
    // The integration registry: groups + providers + which are wired.
    sendJson(res, integrations.summary());
    return;
  }
  if (req.method === "GET" && p === "/api/models/catalog") {
    const cached = loadCatalog();
    if (!cached) {
      sendJson(res, { ok: false, cached: false,
        error: "No catalog cached yet — POST /api/models/refresh with a Nebius key." });
    } else {
      sendJson(res, { ok: true, cached: true, ...cached });
    }
    return;
  }
  if (req.method === "POST" && p === "/api/models/refresh") {
    const b = await readBody(req);
    try {
      const catalog = await refreshCatalog(b.nebius_api_key || "", b.base_url || "");
      sendJson(res, { ok: true, cached: false, ...catalog });
    } catch (e) {
      sendJson(res, { ok: false, error: errText(e) });
    }
    return;
  }
  if (req.method === "POST" && p === "/api/vision/analyze") {
    sendJson(res, await visionAnalyze(await readBody(req)));
    return;
  }
  if (req.method === "POST" && p === "/api/vision/export") {
    visionExport(res, await readBody(req));
    return;
  }
  if (req.method === "GET" && p === "/wallet") {
    // The BAZAI Wallet console: approvals, evidence ledger, audit export.
    serveStatic(req, res, "wallet.html", 0);
    return;
  }
  if (req.method === "POST" && p === "/api/wallet/login") {
    const b = await readBody(req);
    try { sendJson(res, walletLogin(b.username || "", b.password || "")); }
    catch (e) { sendWalletError(res, e); }
    return;
  }
  if (req.method === "GET" && p === "/api/wallet/scenarios") {
    const scenarios = walletScenarios();
    sendJson(res, { scenarios, count: scenarios.length });
    return;
  }
  if (req.method === "GET" && p === "/api/wallet/merchants") {
    sendJson(res, WALLET_STORE.listMerchants());
    return;
  }
  if (req.method === "POST" && p === "/api/wallet/evaluate") {
    const b = await readBody(req);
    sendJson(res, walletEvaluate({
      prompt: b.prompt || "", userId: b.user_id || "user", merchant: b.merchant || "example-merchant",
      cartTotal: Number(b.cart_total || 0), category: b.category ?? null, maxAmount: b.max_amount ?? null,
    }));
    return;
  }
  if (req.method === "POST" && p === "/api/wallet/checkouts") {
    const b = await readBody(req);
    try {
      const identity = walletIdentity(req);
      sendJson(res, WALLET_STORE.createCheckout({
        userId: identity.sub, merchantId: b.merchant_id || "", items: Array.isArray(b.items) ? b.items : [],
      }));
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  const walletCheckoutMatch = p.match(/^\/api\/wallet\/checkouts\/([^/]+)$/);
  if (req.method === "GET" && walletCheckoutMatch) {
    try {
      const identity = walletIdentity(req);
      sendJson(res, WALLET_STORE.getCheckout(decodeURIComponent(walletCheckoutMatch[1]), identity));
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  if (req.method === "POST" && p === "/api/wallet/approvals") {
    const b = await readBody(req);
    try {
      const identity = walletIdentity(req);
      sendJson(res, WALLET_STORE.createApproval(identity, b || {}));
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  if (req.method === "GET" && p === "/api/wallet/approvals") {
    try {
      const identity = walletIdentity(req);
      sendJson(res, WALLET_STORE.listApprovals(identity));
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  const walletDecisionMatch = p.match(/^\/api\/wallet\/approvals\/([^/]+)\/decision$/);
  if (req.method === "POST" && walletDecisionMatch) {
    const b = await readBody(req);
    try {
      const identity = walletIdentity(req);
      sendJson(res, WALLET_STORE.decideApproval(decodeURIComponent(walletDecisionMatch[1]), identity, b.approved !== false));
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  const walletEvidenceMatch = p.match(/^\/api\/wallet\/approvals\/([^/]+)\/evidence$/);
  if (req.method === "GET" && walletEvidenceMatch) {
    try {
      const identity = walletIdentity(req);
      sendJson(res, WALLET_STORE.getEvidence(decodeURIComponent(walletEvidenceMatch[1]), identity));
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  const walletApprovalMatch = p.match(/^\/api\/wallet\/approvals\/([^/]+)$/);
  if (req.method === "GET" && walletApprovalMatch) {
    try {
      const identity = walletIdentity(req);
      sendJson(res, WALLET_STORE.getApproval(decodeURIComponent(walletApprovalMatch[1]), identity));
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  if (req.method === "GET" && p === "/api/wallet/audit/export") {
    try {
      const identity = walletIdentity(req);
      const [body, media, filename] = WALLET_STORE.exportAudit(identity, url.searchParams.get("format") || "json");
      res.writeHead(200, {
        "Content-Type": `${media}; charset=utf-8`,
        "Content-Disposition": `attachment; filename="${filename}"`,
      });
      res.end(body);
    } catch (e) { sendWalletError(res, e); }
    return;
  }
  if (req.method === "GET" && p === "/security") {
    // The Security Gateway workspace: injection detection and tool-poisoning defence.
    serveStatic(req, res, "security.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/api/security/policy") {
    // Describe the detector: pattern names, severities and the active policy.
    sendJson(res, { ok: true, ...securityPolicy() });
    return;
  }
  if (req.method === "POST" && p === "/api/security/scan") {
    // Scan one piece of text for prompt-injection patterns.
    const b = await readBody(req);
    sendJson(res, { ok: true, ...securityScanText(String(b.text || "")) });
    return;
  }
  if (req.method === "POST" && p === "/api/security/inspect") {
    // Scan every string inside a JSON-like value (tool schema or tool output).
    const b = await readBody(req);
    sendJson(res, { ok: true, ...securityScanValue(b.value) });
    return;
  }
  if (req.method === "POST" && p === "/api/security/evaluate") {
    // Evaluate a tool/output payload and return the gateway decision.
    const b = await readBody(req);
    const payload: Record<string, unknown> = {};
    if (b.tool !== undefined && b.tool !== null) payload.tool = b.tool;
    if (b.output !== undefined && b.output !== null) payload.output = b.output;
    if (!Object.keys(payload).length && b.value !== undefined && b.value !== null) payload.value = b.value;
    sendJson(res, { ok: true, ...securityEvaluate(payload) });
    return;
  }
  if (req.method === "GET" && p === "/decisions") {
    // The Decision Desk workspace: typed decisions and cost-aware model routing.
    serveStatic(req, res, "decisions.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/observability") {
    // AI Systems Observability: four-bound diagnosis of every agent workflow.
    serveStatic(req, res, "observability.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/voice") {
    // Voice Intelligence: evaluate multilingual conversational agents.
    serveStatic(req, res, "voice.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/music") {
    // Music Studio: plan, generate and evaluate songs through a YuE backend.
    serveStatic(req, res, "music.html", 0);
    return;
  }
  if (req.method === "GET" && p === "/api/decisions/meta") {
    // Describe the Decision Desk: decision types, routes, tasks and prices.
    sendJson(res, { ok: true, ...decisionMeta() });
    return;
  }
  if (req.method === "POST" && p === "/api/decisions/evaluate") {
    // Evaluate a typed decision (choice / predicate / score).
    const b = await readBody(req);
    const text = String(b.input || "").trim();
    if (!text) { sendJson(res, { ok: false, error: "Input is required" }); return; }
    if (text.length > 12000) { sendJson(res, { ok: false, error: "Input is too long" }); return; }
    const kind = String(b.type || "choice").trim().toLowerCase();
    try {
      if (b.live && String(b.api_key || "").trim()) {
        const payload = kind === "predicate"
          ? decisionBuildPredicate(text, String(b.instructions || ""), b.model)
          : kind === "score"
            ? decisionBuildScore(text, b.model)
            : decisionBuildChoice(text, b.options, b.model);
        const response = await decisionCallApi(payload, String(b.api_key), b.base_url ? String(b.base_url) : undefined);
        const answer = ((response.answers as any[]) || [{}])[0];
        sendJson(res, { ok: true, mode: "live", result: answer });
        return;
      }
      sendJson(res, { ok: true, ...decisionEvaluate(kind, text, b.options, b.instructions) });
    } catch (e: any) {
      sendJson(res, { ok: false, error: String(e.message ?? e).slice(0, 300) });
    }
    return;
  }
  if (req.method === "POST" && p === "/api/decisions/route") {
    // Route a prompt to the cheapest allowed model and estimate the cost.
    const b = await readBody(req);
    try {
      sendJson(res, { ok: true, ...decisionRoute(
        String(b.task || "summary").trim().toLowerCase(), String(b.prompt || ""), Number(b.output_tokens) || 300) });
    } catch (e: any) {
      sendJson(res, { ok: false, error: String(e.message ?? e).slice(0, 300) });
    }
    return;
  }
  if (req.method === "GET" && p === "/api/voice/meta") {
    // Describe the Voice Intelligence pilot: languages, dimensions, scopes.
    sendJson(res, { ok: true, ...voice.meta() });
    return;
  }
  if (req.method === "POST" && p === "/api/voice/evaluate") {
    // Score one conversation across the five voice-agent dimensions.
    sendJson(res, { ok: true, ...voice.evaluate(await readBody(req)) });
    return;
  }
  if (req.method === "POST" && p === "/api/voice/benchmark") {
    // Aggregate evaluations into a Telugu/Hindi/Urdu/English scoreboard.
    const b = await readBody(req);
    sendJson(res, voice.benchmark(b.cases || []));
    return;
  }
  if (req.method === "GET" && p === "/api/voice/consents") {
    // The provenance registry: every consent record on file.
    const rows = voice.loadConsents();
    sendJson(res, { ok: true, consents: rows, count: rows.length });
    return;
  }
  if (req.method === "POST" && p === "/api/voice/consent/grant") {
    // Register a consent record (hash-chained).
    sendJson(res, { ok: true, consent: voice.grant(await readBody(req)) });
    return;
  }
  if (req.method === "POST" && p === "/api/voice/consent/check") {
    // Is every required scope covered by an active, unexpired consent?
    const b = await readBody(req);
    sendJson(res, voice.check(b.ids, b.scopes));
    return;
  }
  if (req.method === "POST" && p === "/api/voice/consent/revoke") {
    // Revoke a consent record; capture/use is blocked from then on.
    const b = await readBody(req);
    const entry = voice.revoke(String(b.id || ""), String(b.reason || ""));
    if (!entry) { sendJson(res, { ok: false, error: "consent not found" }); return; }
    sendJson(res, { ok: true, consent: entry });
    return;
  }
  if (req.method === "GET" && p === "/api/voice/sessions") {
    // Two-channel capture sessions in progress.
    const rows = voice.loadSessions();
    sendJson(res, { ok: true, sessions: rows, count: rows.length });
    return;
  }
  if (req.method === "POST" && p === "/api/voice/sessions") {
    // Open a two-channel capture session; gated on recording + transcription.
    sendJson(res, voice.createSession(await readBody(req)));
    return;
  }
  const voiceUtteranceMatch = p.match(/^\/api\/voice\/sessions\/([^/]+)\/utterances$/);
  if (req.method === "POST" && voiceUtteranceMatch) {
    // Append one timed utterance to a capture session.
    sendJson(res, voice.addUtterance(decodeURIComponent(voiceUtteranceMatch[1]), await readBody(req)));
    return;
  }
  const voiceFinalizeMatch = p.match(/^\/api\/voice\/sessions\/([^/]+)\/finalize$/);
  if (req.method === "POST" && voiceFinalizeMatch) {
    // Close a session and emit a conversation ready for evaluation.
    sendJson(res, voice.finalizeSession(decodeURIComponent(voiceFinalizeMatch[1])));
    return;
  }
  if (req.method === "GET" && p === "/api/voice/tasks") {
    // The annotation pipeline: tasks by stage.
    sendJson(res, { ok: true, tasks: voice.loadTasks(), summary: voice.annotationSummary() });
    return;
  }
  if (req.method === "POST" && p === "/api/voice/tasks") {
    // Queue an annotation task (transcription / diarization / labels).
    sendJson(res, voice.createTask(await readBody(req)));
    return;
  }
  const voiceAdvanceMatch = p.match(/^\/api\/voice\/tasks\/([^/]+)\/advance$/);
  if (req.method === "POST" && voiceAdvanceMatch) {
    // Advance an annotation task one stage.
    sendJson(res, voice.advance(decodeURIComponent(voiceAdvanceMatch[1]), await readBody(req)));
    return;
  }

  // --- Music Studio: plan · generate · evaluate ------------------------------
  if (req.method === "GET" && p === "/api/music/meta") {
    // Describe the Music Studio pilot: genres, languages, dimensions, backends.
    sendJson(res, { ok: true, ...music.meta() });
    return;
  }
  if (req.method === "POST" && p === "/api/music/plan") {
    // Turn a text idea into a structured song plan plus a backend payload.
    const b = await readBody(req);
    const planObj = music.plan(b.prompt, b.style, b.language, b.duration_s, b.backend);
    sendJson(res, { ok: true, plan: planObj, payload: music.providerPayload(planObj, planObj.backend) });
    return;
  }
  if (req.method === "POST" && p === "/api/music/evaluate") {
    // Score one rendered take across the five music dimensions.
    sendJson(res, { ok: true, ...music.evaluate(await readBody(req)) });
    return;
  }
  if (req.method === "GET" && p === "/api/music/jobs") {
    // The generation queue: every job and its current stage.
    const rows = music.loadJobs();
    sendJson(res, { ok: true, jobs: rows, count: rows.length });
    return;
  }
  if (req.method === "POST" && p === "/api/music/generate") {
    // Plan a song and queue it for generation.
    sendJson(res, music.createJob(await readBody(req)));
    return;
  }
  const musicAdvanceMatch = p.match(/^\/api\/music\/jobs\/([^/]+)\/advance$/);
  if (req.method === "POST" && musicAdvanceMatch) {
    // Advance a generation job one stage (optionally attaching an audio URL).
    sendJson(res, music.advance(decodeURIComponent(musicAdvanceMatch[1]), await readBody(req)));
    return;
  }

  // --- Durable runtime: vault · tasks · budget governor (Phase 3) -----------
  if (req.method === "POST" && p === "/api/vault/put") {
    // Encrypt a provider key at rest; only the name comes back.
    const v = openVault(res);
    if (v) {
      const b = await readBody(req);
      sendJson(res, { ok: true, ...v.put(b.name, b.value) });
    }
    return;
  }
  if (req.method === "GET" && p === "/api/vault/list") {
    // The credential names on file — never the values.
    const v = openVault(res);
    if (v) {
      const names = v.list();
      sendJson(res, { ok: true, names, count: names.length });
    }
    return;
  }
  if (req.method === "POST" && p === "/api/vault/delete") {
    // Remove a credential from the vault.
    const v = openVault(res);
    if (v) {
      const b = await readBody(req);
      sendJson(res, { ok: true, ...v.delete(b.name) });
    }
    return;
  }
  if (req.method === "POST" && p === "/api/tasks") {
    // Enqueue a durable task for the caller's tenant.
    const b = await readBody(req);
    try {
      const task = taskQueue(req).enqueue(b.agent, b.goal, {
        trigger: b.trigger ?? "webhook",
        priority: b.priority ?? "medium",
        policy: b.policy,
        budget: b.budget,
      });
      sendJson(res, { ok: true, task });
    } catch (e) {
      sendTaskError(res, e);
    }
    return;
  }
  if (req.method === "GET" && p === "/api/tasks") {
    // List the tenant's tasks, optionally filtered by state.
    try {
      const rows = taskQueue(req).list({ state: url.searchParams.get("state") });
      sendJson(res, { ok: true, tasks: rows, count: rows.length });
    } catch (e) {
      sendTaskError(res, e);
    }
    return;
  }
  const taskResumeMatch = p.match(/^\/api\/tasks\/([^/]+)\/resume$/);
  if (req.method === "POST" && taskResumeMatch) {
    // Resume an interrupted or paused task from its last checkpoint (B-3.4).
    const id = decodeURIComponent(taskResumeMatch[1]);
    try {
      const q = taskQueue(req);
      if (q.get(id) === null) {
        sendJson(res, { detail: "task not found" }, 404);
        return;
      }
      sendJson(res, { ok: true, task: q.resume(id) });
    } catch (e) {
      sendTaskError(res, e);
    }
    return;
  }
  const taskGetMatch = p.match(/^\/api\/tasks\/([^/]+)$/);
  if (req.method === "GET" && taskGetMatch) {
    // Fetch one task.
    try {
      const task = taskQueue(req).get(decodeURIComponent(taskGetMatch[1]));
      if (task === null) {
        sendJson(res, { detail: "task not found" }, 404);
        return;
      }
      sendJson(res, { ok: true, task });
    } catch (e) {
      sendTaskError(res, e);
    }
    return;
  }
  if (req.method === "POST" && p === "/api/events") {
    // Webhook trigger: enqueue a task (idempotent on `payload.id`).
    const b = await readBody(req);
    try {
      const task = taskQueue(req).enqueue(b.agent, b.goal, {
        trigger: "webhook",
        idempotencyKey: (b.payload ?? {}).id,
      });
      sendJson(res, { ok: true, task });
    } catch (e) {
      sendTaskError(res, e);
    }
    return;
  }
  if (req.method === "GET" && p === "/api/governor/meta") {
    // Describe the budget governor: limits, degrade threshold, prices (B-2.5).
    sendJson(res, { ok: true, ...governor.meta() });
    return;
  }
  if (req.method === "POST" && p === "/api/governor/limits") {
    // Resolve + tighten limits. An agent can only ever make them stricter.
    const b = await readBody(req);
    const effective = governor.resolveLimits(b.limits);
    sendJson(res, { ok: true, ...governor.tighten(effective, b.requested) });
    return;
  }
  if (req.method === "POST" && p === "/api/governor/check") {
    // Budget gateway: allow / degrade / pause for the given usage.
    const b = await readBody(req);
    sendJson(res, { ok: true, ...governor.check(b.usage, b.limits) });
    return;
  }
  if (req.method === "POST" && p === "/api/governor/accrue") {
    // Accumulate one call's tokens/cost/duration/retries onto the usage counters.
    const b = await readBody(req);
    sendJson(res, { ok: true, usage: governor.accrue(b.usage, b.delta) });
    return;
  }

  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, HOST, () => {
  console.log(`AgentUI (Node) v${SERVICE_VERSION} running at http://${HOST}:${PORT}/`);
});

// Durable-task scheduler heartbeat: claim due tasks and recover abandoned leases
// once per tick, mirroring the Python asyncio loop (B-3.3). `unref()` keeps it
// from holding the process open on its own.
const schedulerTimer = setInterval(() => {
  try {
    taskQueueMod.sweep();
  } catch (e) {
    // The heartbeat must never crash the server.
    console.error(`[agentui] scheduler tick failed: ${errText(e)}`);
  }
}, TASKS_TICK_MS);
schedulerTimer.unref();

// Graceful shutdown: stop accepting new connections, flush telemetry, then exit.
function shutdown(signal: string): void {
  console.log(`[agentui] ${signal} received — shutting down (graceful)`);
  clearInterval(schedulerTimer);
  server.close(() => {
    const done = () => process.exit(0);
    if (TELEMETRY) TELEMETRY.sdk.shutdown().catch(() => {}).finally(done);
    else done();
  });
  server.closeIdleConnections?.();
  // Safety net: never hang forever on a stuck connection.
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
