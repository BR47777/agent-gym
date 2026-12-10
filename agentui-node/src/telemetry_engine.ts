/**
 * AI Systems Observability — the Bazai bottleneck intelligence engine.
 *
 * P0 of the AI Systems Engineering discipline. Instead of optimising individual
 * agents in isolation, this engine measures the whole system and diagnoses the
 * *bound* it is actually hitting, so the fix targets the real bottleneck rather
 * than "add another agent".
 *
 * The four bounds (swyx, "The Case for AI Systems Engineering"):
 *
 *   intelligence  the model cannot solve the task
 *   efficiency    the task costs too much time or money
 *   context       the agent lacks the right information
 *   throughput    insufficient compute or concurrency
 *
 * Usage is accumulated from the existing `bazai.*` span signals and the run
 * history — there is no second meter. The classifier is a pure function of the
 * aggregated metrics, so the Python and Node runtimes produce identical
 * diagnoses (guarded by `test_parity.py` / `parity.test.ts` over
 * `telemetry_golden.json`).
 */
import { readFileSync, writeFileSync, statSync } from "node:fs";

export const TELEMETRY_FILE = process.env.AGENT_GYM_TELEMETRY_FILE || "telemetry.json";
export const MAX_OBSERVATIONS = 500;

// The four bounds, in the order this engine reasons about them (also the tie
// break order when two bounds are under equal pressure).
export const BOUNDS = ["intelligence", "efficiency", "context", "throughput"] as const;
export type Bound = (typeof BOUNDS)[number] | "none";

export interface BoundMeta {
  key: string;
  label: string;
  what_goes_wrong: string;
  provides: string;
}

export const BOUNDS_META: BoundMeta[] = [
  {
    key: "intelligence",
    label: "Intelligence-bound",
    what_goes_wrong: "The model cannot solve the task.",
    provides: "Model routing, specialist agents, fallback models.",
  },
  {
    key: "efficiency",
    label: "Efficiency-bound",
    what_goes_wrong: "The task costs too much time or money.",
    provides: "Token budgets, caching, smaller models.",
  },
  {
    key: "context",
    label: "Context-bound",
    what_goes_wrong: "The agent lacks the right information.",
    provides: "Company Brain, RAG, semantic memory.",
  },
  {
    key: "throughput",
    label: "Throughput-bound",
    what_goes_wrong: "Insufficient compute or concurrency.",
    provides: "Queues, scheduling, GPU allocation, rate-limit management.",
  },
];

// A metric must cross its threshold before it exerts pressure; the pressure
// (0-1) is how far past the threshold it is. The dominant bound is the one under
// the most pressure — the actual bottleneck.
export const THRESHOLDS: Record<string, number> = {
  success_low: 0.7, // task success rate below this = intelligence
  score_low: 0.7, // evaluation score below this = intelligence
  tokens_high: 8000.0, // tokens per task above this = efficiency
  cost_high: 0.05, // USD per task above this = efficiency
  latency_high: 6000.0, // ms wall-clock above this = efficiency
  retrieval_quality_low: 0.6, // retrieval quality below this = context
  context_used_high: 0.85, // fraction of the window used = context
  missing_knowledge_high: 5.0, // missing-knowledge items = context
  queue_depth_high: 3.0, // queue depth above this = throughput
  concurrency_high: 4.0, // concurrent tasks above this = throughput
};

// If retrieval dominates the wall clock, the fix is the retriever, not the model
// ("the research agent is slow because retrieval is slow, not the LLM").
export const RETRIEVAL_LATENCY_SHARE = 0.5;

// The recommended actions per bound, in priority order.
export const ACTIONS: Record<string, string[]> = {
  intelligence: [
    "Route hard tasks to a stronger or specialist model",
    "Add a fallback model for tasks the primary model fails",
    "Add the failing cases to the evaluation set",
  ],
  efficiency: [
    "Set a per-task token budget",
    "Enable prompt/response caching",
    "Route routine tasks to a smaller model",
  ],
  context: [
    "Improve Company Brain semantic definitions",
    "Expand RAG retrieval (top-k / hybrid search)",
    "Add semantic memory for recurring questions",
  ],
  throughput: [
    "Apply per-tenant concurrency limits",
    "Prioritise the queue and shed low-priority work",
    "Add backpressure and scale GPU / API capacity",
  ],
  none: ["No action needed — keep measuring"],
};

// Defaults for a metric that is absent (a missing signal exerts no pressure).
const DEFAULTS: Record<string, number> = {
  runs: 0.0,
  success_rate: 1.0,
  eval_score: 1.0,
  tokens_per_task: 0.0,
  cost_per_task: 0.0,
  latency_ms: 0.0,
  retrieval_ms: 0.0,
  model_ms: 0.0,
  retrieval_quality: 1.0,
  context_used: 0.0,
  missing_knowledge: 0.0,
  queue_depth: 0.0,
  concurrency: 0.0,
};

/** Round half-up to 3 decimals — matches Python `math.floor(v*1000+0.5)/1000`. */
function r3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clamp01(value: number): number {
  if (value < 0.0) return 0.0;
  if (value > 1.0) return 1.0;
  return value;
}

/** How far `value` is past `threshold`, as a 0-1 pressure. */
function over(value: number, threshold: number): number {
  if (threshold <= 0) return 0.0;
  return clamp01((value - threshold) / threshold);
}

/** How far `value` is below `threshold`, as a 0-1 pressure. */
function under(value: number, threshold: number): number {
  if (threshold <= 0) return 0.0;
  return clamp01((threshold - value) / threshold);
}

export type Metrics = Record<string, unknown>;

function metric(metrics: Metrics, key: string): number {
  const value = metrics[key];
  if (typeof value === "boolean" || value === null || value === undefined) return DEFAULTS[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return DEFAULTS[key];
}

export interface Diagnosis {
  agent_id: string;
  bound: Bound;
  label: string;
  confidence: number;
  headline: string;
  evidence: string[];
  actions: string[];
  signals: Record<string, number>;
}

/**
 * Diagnose which of the four bounds an agent is hitting.
 *
 * `metrics` is the aggregated per-agent view (see `agentSummary`): task success
 * / evaluation score, tokens / cost / latency, retrieval quality / context use,
 * and queue depth / concurrency. Latency is attributed to the retriever when
 * retrieval dominates the wall clock, so a slow *retriever* is diagnosed as
 * context-bound rather than efficiency-bound.
 */
export function classify(metrics: Metrics): Diagnosis {
  const agentId = String(metrics.agent_id || "unknown");
  const t = THRESHOLDS;

  const successRate = metric(metrics, "success_rate");
  const evalScore = metric(metrics, "eval_score");
  const tokens = metric(metrics, "tokens_per_task");
  const cost = metric(metrics, "cost_per_task");
  const latency = metric(metrics, "latency_ms");
  const retrievalMs = metric(metrics, "retrieval_ms");
  const retrievalQuality = metric(metrics, "retrieval_quality");
  const contextUsed = metric(metrics, "context_used");
  const missing = metric(metrics, "missing_knowledge");
  const queueDepth = metric(metrics, "queue_depth");
  const concurrency = metric(metrics, "concurrency");

  // --- Intelligence: the model cannot solve the task.
  const successGap = under(successRate, t.success_low);
  const scoreGap = under(evalScore, t.score_low);
  const pIntel = Math.max(successGap, scoreGap);

  // --- Efficiency: too much time or money (retrieval latency excluded below).
  const tokenP = over(tokens, t.tokens_high);
  const costP = over(cost, t.cost_high);
  const latencyP = over(latency, t.latency_high);
  const retrievalShare = latency > 0 ? retrievalMs / latency : 0.0;
  const retrievalDominated = retrievalShare >= RETRIEVAL_LATENCY_SHARE;
  const effLatencyP = retrievalDominated ? 0.0 : latencyP;
  const pEff = Math.max(tokenP, costP, effLatencyP);

  // --- Context: the agent lacks the right information.
  const retrievalP = under(retrievalQuality, t.retrieval_quality_low);
  const contextP = over(contextUsed, t.context_used_high);
  const missingP = missing > 0 ? clamp01(missing / t.missing_knowledge_high) : 0.0;
  const ctxLatencyP = retrievalDominated ? latencyP : 0.0;
  const pCtx = Math.max(retrievalP, contextP, missingP, ctxLatencyP);

  // --- Throughput: insufficient compute or concurrency.
  const queueP = over(queueDepth, t.queue_depth_high);
  const concP = over(concurrency, t.concurrency_high);
  const pThr = Math.max(queueP, concP);

  const pressure: Record<string, number> = {
    intelligence: pIntel,
    efficiency: pEff,
    context: pCtx,
    throughput: pThr,
  };

  // Dominant bound = the one under the most pressure (ties resolve by BOUNDS).
  let bound: Bound = "none";
  let top = 0.0;
  for (const key of BOUNDS) {
    if (pressure[key] > top) {
      top = pressure[key];
      bound = key;
    }
  }

  const evidence: string[] = [];
  if (bound === "intelligence") {
    if (successGap > 0) evidence.push("task success below threshold");
    if (scoreGap > 0) evidence.push("evaluation score below threshold");
  } else if (bound === "efficiency") {
    if (tokenP > 0) evidence.push("token usage above budget");
    if (costP > 0) evidence.push("cost per task above budget");
    if (effLatencyP > 0) evidence.push("latency above budget");
  } else if (bound === "context") {
    if (retrievalP > 0) evidence.push("retrieval quality below threshold");
    if (contextP > 0) evidence.push("context window saturated");
    if (missingP > 0) evidence.push("missing knowledge items");
    if (ctxLatencyP > 0) evidence.push("retrieval latency dominates");
  } else if (bound === "throughput") {
    if (queueP > 0) evidence.push("queue depth above limit");
    if (concP > 0) evidence.push("concurrency above limit");
  }

  let headline: string;
  if (bound === "none") {
    headline = `${agentId} is balanced: no bound exceeds its threshold.`;
  } else if (bound === "intelligence") {
    headline = `${agentId} is intelligence-bound: the model cannot solve the task.`;
  } else if (bound === "efficiency") {
    headline = `${agentId} is efficiency-bound: tasks cost too much time or money.`;
  } else if (bound === "throughput") {
    headline = `${agentId} is throughput-bound: insufficient compute or concurrency.`;
  } else if (ctxLatencyP > 0) {
    headline = `${agentId} is context-bound: retrieval latency, not the model, is the bottleneck.`;
  } else {
    headline = `${agentId} is context-bound: the agent lacks the right information.`;
  }

  const label = BOUNDS_META.find((m) => m.key === bound)?.label ?? "Balanced";
  const signals: Record<string, number> = {};
  for (const key of BOUNDS) signals[key] = r3(pressure[key]);
  return {
    agent_id: agentId,
    bound,
    label,
    confidence: bound !== "none" ? r3(top) : 0.0,
    headline,
    evidence,
    actions: ACTIONS[bound].slice(),
    signals,
  };
}

// --------------------------------------------------------------------------- //
// Observation store (JSONL-ish: one JSON array, newest trimmed)               //
// --------------------------------------------------------------------------- //
export interface Observation extends Record<string, unknown> {
  id?: string;
  ts?: string;
  agent_id?: string;
}

const LOAD_CACHE = new Map<string, { mtimeMs: number; size: number; observations: Observation[] }>();

/** Return the stored observations (oldest first); [] when absent/corrupt. */
export function loadObservations(path: string = TELEMETRY_FILE): Observation[] {
  let st;
  try {
    st = statSync(path);
  } catch {
    LOAD_CACHE.delete(path);
    return [];
  }
  const hit = LOAD_CACHE.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.observations.slice();
  }
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    const observations = Array.isArray(data) ? (data as Observation[]) : [];
    LOAD_CACHE.set(path, { mtimeMs: st.mtimeMs, size: st.size, observations });
    return observations.slice();
  } catch {
    return [];
  }
}

/** Append one observation, trimming the store to `MAX_OBSERVATIONS`. */
export function record(observation: Observation, path: string = TELEMETRY_FILE): Observation {
  const observations = loadObservations(path);
  const entry: Observation = { ts: new Date().toISOString(), ...observation };
  entry.id = entry.id ?? `${entry.ts}-${observations.length + 1}`;
  observations.push(entry);
  try {
    writeFileSync(path, JSON.stringify(observations.slice(-MAX_OBSERVATIONS), null, 2), "utf-8");
    LOAD_CACHE.delete(path);
  } catch {
    /* telemetry is best-effort; never fail a run over it */
  }
  return entry;
}

/** Derive a telemetry observation from a completed run record. */
export function observationFromRun(run: Record<string, unknown>): Observation {
  return {
    agent_id: String(run.agent_id || "nine-brain-agent-gym"),
    model: run.model || "",
    runtime: run.runtime || "",
    task_success: Boolean(run.task_success),
    evaluation_score: run.evaluation_score ?? null,
    latency_ms: run.latency_ms ?? null,
    failure_type: run.failure_type || "none",
    source: "run",
  };
}

/** Turn one observation into a single-run metrics view for `classify`. */
export function metricsFromObservation(observation: Observation): Metrics {
  const num = (key: string, fallback: number): number => {
    const value = observation[key];
    if (typeof value === "boolean" || typeof value !== "number") return fallback;
    return value;
  };

  const success = observation.task_success;
  return {
    agent_id: observation.agent_id || "unknown",
    runs: 1,
    success_rate: success !== null && success !== undefined ? (success ? 1.0 : 0.0) : 1.0,
    eval_score: num("evaluation_score", 1.0),
    tokens_per_task: num("tokens_per_task", 0.0),
    cost_per_task: num("cost_per_task", 0.0),
    latency_ms: num("latency_ms", 0.0),
    retrieval_ms: num("retrieval_ms", 0.0),
    model_ms: num("model_ms", 0.0),
    retrieval_quality: num("retrieval_quality", 1.0),
    context_used: num("context_used", 0.0),
    missing_knowledge: num("missing_knowledge", 0.0),
    queue_depth: num("queue_depth", 0.0),
    concurrency: num("concurrency", 0.0),
  };
}

function numbers(observations: Observation[], key: string): number[] {
  const out: number[] = [];
  for (const o of observations) {
    const value = o[key];
    if (typeof value === "boolean") continue;
    if (typeof value === "number") out.push(value);
  }
  return out;
}

function avg(values: number[], fallback: number): number {
  return values.length ? r3(values.reduce((a, b) => a + b, 0) / values.length) : fallback;
}

export interface AgentSummary extends Record<string, unknown> {
  agent_id: string;
  runs: number;
  diagnosis: Diagnosis;
}

function aggregate(agentId: string, observations: Observation[]): Record<string, unknown> {
  const success = observations
    .filter((o) => "task_success" in o)
    .map((o) => (o.task_success ? 1.0 : 0.0));
  const queue = numbers(observations, "queue_depth");
  const concurrency = numbers(observations, "concurrency");
  return {
    agent_id: agentId,
    runs: observations.length,
    success_rate: avg(success, 1.0),
    eval_score: avg(numbers(observations, "evaluation_score"), 1.0),
    tokens_per_task: avg(numbers(observations, "tokens_per_task"), 0.0),
    cost_per_task: avg(numbers(observations, "cost_per_task"), 0.0),
    latency_ms: avg(numbers(observations, "latency_ms"), 0.0),
    retrieval_ms: avg(numbers(observations, "retrieval_ms"), 0.0),
    model_ms: avg(numbers(observations, "model_ms"), 0.0),
    retrieval_quality: avg(numbers(observations, "retrieval_quality"), 1.0),
    context_used: avg(numbers(observations, "context_used"), 0.0),
    missing_knowledge: Math.trunc(numbers(observations, "missing_knowledge").reduce((a, b) => a + b, 0)),
    queue_depth: queue.length ? Math.trunc(Math.max(...queue)) : 0,
    concurrency: concurrency.length ? Math.trunc(Math.max(...concurrency)) : 0,
  };
}

/** Per-agent telemetry (four dimensions) plus its bound diagnosis. */
export function agentSummary(path: string = TELEMETRY_FILE): AgentSummary[] {
  const observations = loadObservations(path);
  const groups = new Map<string, Observation[]>();
  const order: string[] = [];
  for (const o of observations) {
    const agentId = String(o.agent_id || "unknown");
    if (!groups.has(agentId)) {
      groups.set(agentId, []);
      order.push(agentId);
    }
    groups.get(agentId)!.push(o);
  }
  const rows: AgentSummary[] = [];
  for (const agentId of order) {
    const metrics = aggregate(agentId, groups.get(agentId)!);
    rows.push({ ...(metrics as AgentSummary), diagnosis: classify(metrics) });
  }
  return rows;
}

export interface Bottlenecks {
  agents: Diagnosis[];
  counts: Record<string, number>;
  total_runs: number;
  bounds: BoundMeta[];
}

/** The actionable view: each agent's diagnosed bound, plus counts. */
export function bottlenecks(path: string = TELEMETRY_FILE): Bottlenecks {
  const rows = agentSummary(path);
  const counts: Record<string, number> = { intelligence: 0, efficiency: 0, context: 0, throughput: 0, none: 0 };
  const agents: Diagnosis[] = [];
  for (const row of rows) {
    const diagnosis = { ...row.diagnosis };
    counts[diagnosis.bound] = (counts[diagnosis.bound] ?? 0) + 1;
    agents.push(diagnosis);
  }
  return {
    agents,
    counts,
    total_runs: rows.reduce((sum, r) => sum + Math.trunc(r.runs), 0),
    bounds: BOUNDS_META,
  };
}

/** Describe the four bounds and the classifier thresholds. */
export function meta(): Record<string, unknown> {
  return {
    bounds: BOUNDS_META,
    thresholds: { ...THRESHOLDS },
    retrieval_latency_share: RETRIEVAL_LATENCY_SHARE,
  };
}
