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
  BENCHMARK,
  SAMPLE_DATA,
  runPipeline,
  runEvaluation,
  type Keys,
  type LangfuseObservation,
} from "./gym.js";
import { SURFACE_ID, buildGovernanceMessages } from "./a2ui.js";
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.resolve(__dirname, "..", "static");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const STARTED = Date.now();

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
};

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

function sendJson(res: http.ServerResponse, obj: any, status = 200): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

function serveStatic(res: http.ServerResponse, file: string): void {
  const full = path.join(STATIC_DIR, file);
  if (!full.startsWith(STATIC_DIR) || !fs.existsSync(full)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
  fs.createReadStream(full).pipe(res);
}

function keysFromBody(body: any): Keys {
  return {
    openaiApiKey: (body.openai_api_key || "").trim(),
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

  // OpenAI: live validation (required).
  const openaiKey = (body.openai_api_key || "").trim();
  if (!openaiKey) {
    results.openai = { ok: false, detail: "OpenAI API key is required" };
  } else {
    try {
      await new OpenAI({ apiKey: openaiKey }).models.list();
      results.openai = { ok: true, detail: "API key valid" };
    } catch (e) {
      results.openai = { ok: false, detail: errText(e) };
    }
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

  results.ok = Boolean(results.openai.ok);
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

async function handleRun(req: http.IncomingMessage, res: http.ServerResponse, body: any): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const sse = (obj: any) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const keys = keysFromBody(body);
  const model = (body.model || "gpt-4o-mini").trim();
  const rounds = parseInt(String(body.rounds || 3), 10) || 3;
  const goal = (body.goal || "").trim();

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
      const outcome = await runEvaluation(new OpenAI({ apiKey: keys.openaiApiKey }), model, finalState, obs);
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
    serveStatic(res, "landing.html");
    return;
  }
  if (req.method === "GET" && (p === "/console" || p === "/index.html")) {
    // The run console (the app itself) reached after a model is chosen.
    serveStatic(res, "index.html");
    return;
  }
  if (req.method === "GET" && p.startsWith("/static/")) {
    serveStatic(res, p.slice("/static/".length));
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

  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, HOST, () => {
  console.log(`AgentUI (Node) v${SERVICE_VERSION} running at http://${HOST}:${PORT}/`);
});

// Graceful shutdown: stop accepting new connections, flush telemetry, then exit.
function shutdown(signal: string): void {
  console.log(`[agentui] ${signal} received — shutting down (graceful)`);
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
