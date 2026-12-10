/**
 * Decision Desk (Node/TypeScript) — typed decisions and cost-aware model routing.
 *
 * Mirrors `agentui/decision_engine.py`, ported from the OpenAI Decisions API
 * demo. An agent can ask *typed* questions and get *typed* answers back:
 *
 * - `choice`    — pick one of N options, with a probability per option;
 * - `predicate` — answer a yes/no question with a probability;
 * - `score`     — score a passage against an ordered rubric.
 *
 * A deterministic local evaluator runs with no API key (the default). A live
 * mode forwards the same typed request to an OpenAI-compatible `/decisions`
 * endpoint. The same module routes a task to the cheapest allowed model and
 * estimates its cost from per-million-token prices.
 */

// --------------------------------------------------------------------------- //
// Typed decisions                                                             //
// --------------------------------------------------------------------------- //
export const DECISION_TYPES = ["choice", "predicate", "score"] as const;

export type Route = { value: string; label: string; description: string };

/** Default choice routes for support-triage (the reference demo's question). */
export const ROUTES: Route[] = [
  { value: "account_access", label: "Account access", description: "The customer cannot sign in or recover access" },
  { value: "billing", label: "Billing", description: "The customer needs help with a charge or invoice" },
  { value: "technical_support", label: "Technical support", description: "A product operation fails after the customer signs in" },
  { value: "needs_review", label: "Needs review", description: "The request is unclear or does not fit the available routes" },
];

const ACCOUNT_TERMS = ["sign in", "signin", "login", "log in", "password", "account", "locked", "access", "recover"];
const BILLING_TERMS = ["charge", "charged", "invoice", "refund", "payment", "subscription", "card", "bill"];
const TECHNICAL_TERMS = ["crash", "error", "bug", "broken", "fails", "failure", "technical", "cannot", "can't", "slow"];

type Scored = Route & { score: number };

function normalize(input: unknown): string {
  return String(input ?? "").toLowerCase();
}

function round(value: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/** Turn a list of scored routes (sorted, highest first) into a choice result. */
function finalize(ranked: Scored[]): Record<string, unknown> {
  const winner = ranked[0];
  const second = ranked.length > 1 ? ranked[1].score : 0;
  const others = Math.max(1, ranked.length - 1);

  if (winner.score === 0 || winner.score === second) {
    // Ambiguous input: prefer an explicit review route, else keep the winner.
    const review = ranked.find((r) => ["needs_review", "review", "unknown"].includes(r.value)) || winner;
    const probabilities: Record<string, number> = {};
    for (const r of ranked) probabilities[r.value] = r.value === review.value ? 0.82 : 0.06;
    return { type: "choice", value: review.value, label: review.label, confidence: 0.82, probabilities, ambiguous: true };
  }

  const probability = Math.min(0.96, 0.58 + winner.score * 0.07);
  const remaining = round((1 - probability) / others);
  const probabilities: Record<string, number> = {};
  for (const r of ranked) probabilities[r.value] = r.value === winner.value ? round(probability) : remaining;
  return { type: "choice", value: winner.value, label: winner.label, confidence: round(probability), probabilities, ambiguous: false };
}

/** Route a support request across the default routes (a `choice` decision). */
export function classifySupportRequest(input: unknown): Record<string, unknown> {
  const text = normalize(input);
  const scores: Record<string, number> = { account_access: 0, billing: 0, technical_support: 0, needs_review: 0 };

  for (const term of ACCOUNT_TERMS) if (text.includes(term)) scores.account_access += 1;
  for (const term of BILLING_TERMS) if (text.includes(term)) scores.billing += 1;
  for (const term of TECHNICAL_TERMS) if (text.includes(term)) scores.technical_support += 1;

  if (text.includes("can't sign in") || text.includes("cannot sign in") || (text.includes("download") && text.includes("sign"))) {
    scores.account_access += 2;
  }

  const ranked: Scored[] = ROUTES.map((route) => ({ ...route, score: scores[route.value] }))
    .sort((a, b) => b.score - a.score);
  return finalize(ranked);
}

function terms(option: Partial<Route>): string[] {
  const text = `${option.value ?? ""} ${option.label ?? ""} ${option.description ?? ""}`.toLowerCase();
  return text.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
}

/** Generic `choice`: score each option by how many of its own terms appear. */
export function choose(input: unknown, options: Partial<Route>[]): Record<string, unknown> {
  const text = normalize(input);
  const ranked: Scored[] = options
    .map((option) => ({
      value: option.value ?? "",
      label: option.label ?? option.value ?? "",
      description: option.description ?? "",
      score: [...new Set(terms(option))].filter((term) => text.includes(term)).length,
    }))
    .sort((a, b) => b.score - a.score);
  return finalize(ranked);
}

/** Answer a yes/no question about the input with a probability (`predicate`). */
export function evaluatePredicate(input: unknown, instructions = ""): Record<string, unknown> {
  const text = normalize(input);
  const positive = ["create", "replace", "update", "revoke", "rotate", "step", "then"];
  const negative = ["mention", "does not", "not explain", "unknown"];
  let probability = 0.5;
  for (const term of positive) if (text.includes(term)) probability += 0.06;
  for (const term of negative) if (text.includes(term)) probability -= 0.08;
  probability = Math.max(0.02, Math.min(0.98, probability));
  return {
    type: "predicate",
    probability: round(probability),
    confidence: probability >= 0.75 || probability <= 0.25 ? 0.88 : 0.54,
    instructions: instructions || "",
  };
}

/** Score a passage against an ordered coverage rubric (`score` decision). */
export function evaluateCoverage(input: unknown): Record<string, unknown> {
  const text = normalize(input);
  const levels = [
    { index: 0, label: "No coverage", keywords: [] as string[] },
    { index: 1, label: "Partial coverage", keywords: ["mention", "overview", "general"] },
    { index: 2, label: "Complete coverage", keywords: ["create", "update", "revoke", "then", "steps"] },
  ];
  const scores = [0.08, 0.27, 0.65];
  if (!text.includes("create") && !text.includes("step")) {
    scores[0] += 0.38;
    scores[1] += 0.12;
    scores[2] -= 0.5;
  } else if (!text.includes("revoke") && !text.includes("update")) {
    scores[0] -= 0.05;
    scores[1] += 0.32;
    scores[2] -= 0.27;
  }
  const total = scores.reduce((sum, value) => sum + Math.max(0.01, value), 0);
  const probabilities = scores.map((value) => Math.max(0.01, value) / total);
  const score = probabilities.reduce((sum, probability, index) => sum + probability * index, 0);
  return {
    type: "score",
    score: round(score),
    confidence: round(Math.max(...probabilities)),
    levels,
    probabilities: probabilities.map((p) => round(p, 6)),
  };
}

/** Dispatcher: evaluate one typed decision in local mode. */
export function evaluate(
  decisionType: string | undefined,
  input: unknown,
  options?: Partial<Route>[],
  instructions?: string,
): Record<string, unknown> {
  const kind = (decisionType || "choice").trim().toLowerCase();
  let result: Record<string, unknown>;
  if (kind === "predicate") result = evaluatePredicate(input, instructions);
  else if (kind === "score") result = evaluateCoverage(input);
  else if (kind === "choice") result = options && options.length ? choose(input, options) : classifySupportRequest(input);
  else throw new Error(`Unknown decision type: ${decisionType}`);
  return { mode: "local", result };
}

// --------------------------------------------------------------------------- //
// Cost-aware model routing                                                    //
// --------------------------------------------------------------------------- //
// Example per-million-token USD prices. These are demonstration values, not a
// claim about current availability or pricing — verify before relying on them.
export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  "gpt-6-luna": { input: 0.1, output: 0.5 },
  "gpt-6.1-terra": { input: 1.0, output: 5.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
};

/** Which models a task is allowed to use (cheapest wins). */
export const TASK_MODELS: Record<string, readonly string[]> = {
  summary: ["gpt-6-luna", "gpt-4o-mini", "gpt-6.1-terra"],
  extraction: ["gpt-6-luna", "gpt-4o-mini", "gpt-6.1-terra"],
  reasoning: ["gpt-6.1-terra"],
  coding: ["gpt-6.1-terra"],
};

/** Estimate USD cost from per-million-token prices. */
export function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
  const price = MODEL_PRICES[model];
  if (!price) throw new Error(`Unknown model: ${model}`);
  if (inputTokens < 0 || outputTokens < 0) throw new Error("Token counts must be non-negative.");
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

/** Roughly estimate tokens at one token per four characters. */
export function estimateInputTokens(prompt: string): number {
  return Math.max(1, Math.floor((prompt || "").length / 4));
}

/** Choose the cheapest model permitted for a task. */
export function pickModel(task: string, inputTokens: number, outputTokens = 300): string {
  const candidates = TASK_MODELS[task];
  if (!candidates) throw new Error(`Unknown task: ${task}`);
  return candidates.reduce((best, model) =>
    estimateCost(model, inputTokens, outputTokens) < estimateCost(best, inputTokens, outputTokens) ? model : best);
}

/** Route a prompt to the cheapest allowed model and estimate the cost. */
export function route(task: string, prompt: string, outputTokens = 300): Record<string, unknown> {
  if (!(prompt || "").trim()) throw new Error("Prompt must not be empty.");
  const budget = Math.max(1, Math.trunc(Number(outputTokens) || 300));
  const inputTokens = estimateInputTokens(prompt);
  const model = pickModel(task, inputTokens, budget);
  const candidates = TASK_MODELS[task].map((m) => ({
    model: m,
    cost_usd: Math.round(estimateCost(m, inputTokens, budget) * 1e8) / 1e8,
  }));
  return {
    task,
    model,
    estimated_input_tokens: inputTokens,
    output_tokens: budget,
    estimated_cost_usd: Math.round(estimateCost(model, inputTokens, budget) * 1e8) / 1e8,
    candidates,
  };
}

// --------------------------------------------------------------------------- //
// Live Decisions API (optional)                                               //
// --------------------------------------------------------------------------- //
export const DEFAULT_DECISIONS_MODEL = "gpt-6-luna";
export const DEFAULT_DECISIONS_URL = "https://api.openai.com/v1/decisions";

/** Typed `choice` request body for a Decisions API. */
export function buildChoiceRequest(input: string, options?: Route[], model?: string): Record<string, unknown> {
  const opts = options && options.length ? options : ROUTES;
  return {
    model: model || DEFAULT_DECISIONS_MODEL,
    input,
    questions: [{
      type: "choice",
      name: "support_route",
      instructions: "Choose the first team that should handle this request.",
      answers: opts.map((o) => ({ value: o.value, description: o.description || "" })),
    }],
  };
}

/** Typed `predicate` request body for a Decisions API. */
export function buildPredicateRequest(input: string, instructions = "", model?: string): Record<string, unknown> {
  return {
    model: model || DEFAULT_DECISIONS_MODEL,
    input,
    questions: [{ type: "predicate", name: "answers_query", instructions }],
  };
}

/** Typed `score` request body for a Decisions API. */
export function buildScoreRequest(input: string, model?: string): Record<string, unknown> {
  return {
    model: model || DEFAULT_DECISIONS_MODEL,
    input,
    questions: [{
      type: "score",
      name: "coverage",
      instructions: "Rate the passage against the coverage rubric.",
      levels: [
        { name: "no_coverage", description: "The passage provides no concrete coverage." },
        { name: "partial_coverage", description: "The passage provides some but incomplete coverage." },
        { name: "complete_coverage", description: "The passage provides complete, concrete coverage." },
      ],
    }],
  };
}

/** POST a typed request to an OpenAI-compatible `/decisions` endpoint. */
export async function callDecisionsApi(payload: Record<string, unknown>, apiKey: string, url?: string): Promise<Record<string, unknown>> {
  if (!(apiKey || "").trim()) throw new Error("An API key is required for live mode.");
  const endpoint = (url || DEFAULT_DECISIONS_URL).trim();
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const err = (body.error as { message?: string } | undefined)?.message;
    throw new Error(err || `Decisions API returned ${response.status}`);
  }
  return body;
}

/** Describe the Decision Desk: types, routes, tasks and model prices. */
export function meta(): Record<string, unknown> {
  const tasks: Record<string, string[]> = {};
  for (const [task, models] of Object.entries(TASK_MODELS)) tasks[task] = [...models];
  const models: Record<string, { input: number; output: number }> = {};
  for (const [model, price] of Object.entries(MODEL_PRICES)) models[model] = { ...price };
  return {
    types: [...DECISION_TYPES],
    routes: ROUTES.map((r) => ({ ...r })),
    tasks,
    models,
    modes: ["local", "live"],
    default_model: DEFAULT_DECISIONS_MODEL,
  };
}
