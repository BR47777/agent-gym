/**
 * Bazai telemetry -> CoreWeave Agent Lens (Node/TypeScript).
 *
 * Shared OpenTelemetry layer for the Nine-Brain Agent Gym. It mirrors the
 * `Bazai Agent Paradise -> CoreWeave Agent Lens` notebook: it (a) adds a
 * protobuf OTLP span processor that exports the Langfuse-instrumented run to
 * CoreWeave Agent Lens, and (b) attaches the Bazai metadata contract
 * (`bazai.*`) plus the OpenTelemetry GenAI semantic conventions (`gen_ai.*`)
 * to those same spans, so the control plane can read identity, security,
 * sandbox and lifecycle state from one trace.
 *
 * Runtime flow:
 *   Agent Runtime -> Bazai Telemetry -> OpenTelemetry -> CoreWeave Agent Lens
 *                 -> failure/evaluation signal -> Bazai Control Plane
 *                 -> sandbox/quarantine -> regression evaluation -> promotion
 */
import { trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { resourceFromAttributes } from "@opentelemetry/resources";

// CoreWeave Agent Lens OTLP ingest. Uses protobuf over HTTP (the W&B endpoint
// does not accept the JSON encoding), so the exporter is the *proto* variant.
export const AGENT_LENS_DEFAULT_ENDPOINT = "https://trace.wandb.ai/agents/otel/v1/traces";
export const SERVICE_NAME = "bazai-agent-paradise";
export const SERVICE_VERSION = "1.7.0";

// The Bazai metadata contract. Keep these names stable even if the agent
// framework underneath changes.
export const BAZAI_ATTRIBUTES = [
  "bazai.agent_id",
  "bazai.agent_version",
  "bazai.tenant_id",
  "bazai.workflow_id",
  "bazai.tool_id",
  "bazai.mcp_server",
  "bazai.sandbox_id",
  "bazai.security_policy",
  "bazai.risk_score",
  "bazai.quarantine_status",
  "bazai.model",
  "bazai.token_cost",
  "bazai.evaluation_score",
];

// Promotion-gate thresholds (from the notebook's Bazai promotion gate).
export const BLOCK_RISK_SCORE = 0.8;
export const BLOCK_EVALUATION_SCORE = 0.9;

// A run that scores more than this below the recent baseline is a regression.
export const REGRESSION_TOLERANCE = 0.05;

export interface AgentLensConfig {
  apiKey: string;
  entity?: string;
  project?: string;
  endpoint?: string;
}

export interface GovernanceGate {
  decision: "PROMOTE" | "BLOCK";
  reasons: string[];
  release: string;
  evaluation_score: number;
  risk_score: number;
  regression_passed: boolean;
}

export interface GovernanceSignals {
  evaluation_score: number;
  risk_score: number;
  code_passed: boolean;
  regression_passed: boolean;
  score_regressed: boolean;
  baseline_score: number | null;
  delta: number | null;
  failure_type: string;
  regression_reason: string | null;
}

/** Resource carrying the service identity plus `wandb.entity`/`wandb.project` routing. */
export function agentLensResource(entity?: string, project?: string) {
  const attrs: Record<string, string> = {
    "service.name": SERVICE_NAME,
    "service.version": SERVICE_VERSION,
  };
  if (entity) attrs["wandb.entity"] = entity;
  if (project) attrs["wandb.project"] = project;
  return resourceFromAttributes(attrs);
}

/** Build the OTLP/protobuf span processor for the Agent Lens endpoint. */
export function createAgentLensProcessor(cfg: AgentLensConfig) {
  const url = (cfg.endpoint ?? "").trim() || AGENT_LENS_DEFAULT_ENDPOINT;
  const headers: Record<string, string> = { "wandb-api-key": cfg.apiKey };
  // `project_id` is the documented header fallback for routing when the
  // resource attributes are not propagated (format: [TEAM]/[PROJECT]).
  if (cfg.entity && cfg.project) headers["project_id"] = `${cfg.entity}/${cfg.project}`;
  const exporter = new OTLPTraceExporter({ url, headers });
  return { processor: new BatchSpanProcessor(exporter), exporter, url };
}

/** Set attributes on an OTel span, coercing values into accepted types. */
export function applyAttributes(span: Span | undefined, attrs: Record<string, unknown>): void {
  if (!span) return;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      span.setAttribute(key, value);
    } else {
      span.setAttribute(key, JSON.stringify(value));
    }
  }
}

/**
 * Derive the control-plane signals from the two evaluators.
 *
 * - evaluation_score: the judge's 1-5 `overall`, normalised to 0-1.
 * - risk_score: 0-1, higher when faithfulness is low / hallucination is high.
 * - code_passed: every deterministic code evaluator passed.
 * - regression_passed: the code evaluators passed *and* the score did not drop
 *   more than `REGRESSION_TOLERANCE` below `baselineScore` (the best recent
 *   run). With no baseline the score is simply not compared.
 */
export function governanceSignals(
  code?: Record<string, number>,
  judge?: Record<string, unknown>,
  baselineScore: number | null = null,
): GovernanceSignals {
  const c = code ?? {};
  const j = judge ?? {};

  const evaluators = Object.values(c).map((v) => Number(v));
  const codePassed = evaluators.length > 0 && evaluators.every((v) => v >= 1.0);

  const overall = Number(j.overall || 0); // 1-5
  const evaluationScore = round3(overall / 5);

  const faithfulness = Number(j.faithfulness || 5);
  const hallucination = Number(j.hallucination || 5);
  const riskScore = round3(Math.max(0, Math.min(1, (1 - faithfulness / 5) * 0.5 + (1 - hallucination / 5) * 0.5)));

  let delta: number | null = null;
  let scoreRegressed = false;
  if (baselineScore !== null && baselineScore !== undefined) {
    delta = round3(evaluationScore - baselineScore);
    scoreRegressed = delta < -REGRESSION_TOLERANCE;
  }

  let regressionReason: string | null = null;
  if (codePassed && !scoreRegressed) {
    regressionReason = null;
  } else if (codePassed && scoreRegressed) {
    regressionReason =
      `regression vs baseline (evaluation_score ${evaluationScore.toFixed(2)} ` +
      `< baseline ${Number(baselineScore).toFixed(2)} - ${REGRESSION_TOLERANCE.toFixed(2)})`;
  } else if (!codePassed && scoreRegressed) {
    regressionReason = "regression vs baseline and code evaluators failed";
  } else {
    regressionReason = "code evaluators failed";
  }

  return {
    evaluation_score: evaluationScore,
    risk_score: riskScore,
    code_passed: codePassed,
    regression_passed: codePassed && !scoreRegressed,
    score_regressed: scoreRegressed,
    baseline_score: baselineScore ?? null,
    delta,
    failure_type: (j.failure_type as string) || "none",
    regression_reason: regressionReason,
  };
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Bazai retains the final control-plane decision Agent Lens informs.
 *
 * BLOCK if the agent is high-risk, if a regression was detected, or if the
 * evaluation score is below threshold; otherwise PROMOTE.
 */
export function promotionGate(
  evaluationScore: number,
  riskScore: number,
  regressionPassed: boolean,
  regressionReason?: string | null,
): GovernanceGate {
  const reasons: string[] = [];
  if (riskScore >= BLOCK_RISK_SCORE) {
    reasons.push(`high-risk agent (risk_score=${riskScore.toFixed(2)} >= ${BLOCK_RISK_SCORE.toFixed(2)})`);
  }
  if (!regressionPassed) reasons.push(regressionReason || "regression detected");
  if (evaluationScore < BLOCK_EVALUATION_SCORE) {
    reasons.push(
      `evaluation score below threshold (${evaluationScore.toFixed(2)} < ${BLOCK_EVALUATION_SCORE.toFixed(2)})`,
    );
  }
  const decision = reasons.length === 0 ? "PROMOTE" : "BLOCK";
  return {
    decision,
    reasons,
    release: decision === "PROMOTE" ? "eligible for promotion" : "quarantined · keep in sandbox",
    evaluation_score: evaluationScore,
    risk_score: riskScore,
    regression_passed: regressionPassed,
  };
}

/**
 * Capture a production failure as an evaluation candidate.
 *
 * Agent Lens clusters detected failures and turns them into evaluation cases;
 * Bazai preserves its own security/risk state so the control plane can decide
 * whether the agent is quarantined, sandboxed, or eligible for promotion.
 */
export function recordFailure(
  agentId: string,
  failureType: string,
  riskScore: number,
  quarantineStatus: string,
  details: string,
): Record<string, unknown> {
  const type = failureType || "unknown";
  const span = trace.getTracer(SERVICE_NAME, SERVICE_VERSION).startSpan("bazai.agent_failure");
  applyAttributes(span, {
    "gen_ai.operation.name": "invoke_agent",
    "bazai.agent_id": agentId,
    "bazai.risk_score": riskScore,
    "bazai.quarantine_status": quarantineStatus,
    "bazai.failure_type": type,
    "bazai.failure.details": details,
    "error.type": type,
  });
  span.setStatus({ code: SpanStatusCode.ERROR, message: type });
  span.end();
  return { agent_id: agentId, failure_type: type, risk_score: riskScore, quarantine_status: quarantineStatus };
}
