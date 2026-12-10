/**
 * Resource governor + budget gateway (B-2.5) — Node twin of
 * `agentui/resource_governor.py`. Keep behaviour in sync.
 *
 * Platform-enforced limits that an agent **cannot** raise: token, spend, duration
 * and retry caps per tenant / agent / workflow. The governor decides whether a
 * run may continue (`allow`), should shed optional work (`degrade`, at 80% of a
 * limit), or must pause for approval (`pause`, at/over a limit). It also prices
 * model calls so spend can be accrued before the next step.
 *
 * `tighten` is the enforcement primitive: an agent's requested limits are clamped
 * to the platform's, so a caller can only ever make limits *stricter*, never
 * looser.
 */
export const DEFAULT_LIMITS: Record<string, number> = {
  max_tokens: 200000,
  max_api_spend_usd: 5.0,
  max_duration_s: 3600,
  max_retries: 3,
};
export const DEGRADE_RATIO = 0.8;
export const ACTIONS = ["allow", "degrade", "pause"] as const;
export const SCOPES = ["tenant", "agent", "workflow"] as const;

/** USD per 1M tokens, as `{input, output}`. Mirrors the Decision Desk price shape. */
export const PRICES: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "meta-llama/Llama-3.3-70B-Instruct": { input: 0.13, output: 0.4 },
  "Qwen/Qwen3-30B-A3B-Instruct-2507": { input: 0.2, output: 0.6 },
};
export const DEFAULT_PRICE = { input: 1.0, output: 3.0 };

/** usage key -> the limit it is measured against */
const USAGE_TO_LIMIT: Record<string, string> = {
  tokens: "max_tokens",
  cost_usd: "max_api_spend_usd",
  duration_s: "max_duration_s",
  retries: "max_retries",
};

/** A malformed usage or limit payload. */
export class GovernorError extends Error {}

/** Round half-up to 6 decimals — mirrors Python's `_r6`. */
function r6(value: number): number {
  return Math.floor(Number(value) * 1e6 + 0.5) / 1e6;
}

export type Limits = Record<string, number>;
export type Usage = Record<string, number>;

/** Describe the governor: limits, thresholds, actions, scopes and prices. */
export function meta(): object {
  return {
    default_limits: { ...DEFAULT_LIMITS },
    degrade_ratio: DEGRADE_RATIO,
    actions: [...ACTIONS],
    scopes: [...SCOPES],
    prices: Object.fromEntries(Object.entries(PRICES).map(([k, v]) => [k, { ...v }])),
    default_price: { ...DEFAULT_PRICE },
  };
}

export function priceFor(model?: string | null): { input: number; output: number } {
  return { ...(PRICES[String(model ?? "")] ?? DEFAULT_PRICE) };
}

/** Estimate a call's USD cost from the price table (rounded to 6 decimals). */
export function estimateCost(model?: string | null, inputTokens = 0, outputTokens = 0): number {
  const price = priceFor(model);
  const cost = (Number(inputTokens) * price.input + Number(outputTokens) * price.output) / 1_000_000;
  return r6(cost);
}

/** Merge limit sources (tenant -> agent -> workflow); later sources win. */
export function resolveLimits(...sources: (Partial<Limits> | null | undefined)[]): Limits {
  const limits: Limits = { ...DEFAULT_LIMITS };
  for (const src of sources) {
    if (!src) continue;
    for (const key of Object.keys(DEFAULT_LIMITS)) {
      const value = (src as Record<string, number | undefined>)[key];
      if (value !== undefined && value !== null) limits[key] = value;
    }
  }
  return limits;
}

/**
 * Clamp `requested` to the platform `limits` — an agent can only tighten.
 *
 * Every key in `DEFAULT_LIMITS` is a "max" cap, so the effective value is the
 * minimum of the platform limit and the request; anything the caller tried to
 * raise is reported under `clamped`.
 */
export function tighten(limits: Limits, requested?: Partial<Limits> | null): { limits: Limits; clamped: Limits } {
  const req = requested ?? {};
  const effective: Limits = { ...limits };
  const clamped: Limits = {};
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    const wanted = (req as Record<string, number | undefined>)[key];
    if (wanted === undefined || wanted === null) continue;
    const allowed = limits[key] ?? (DEFAULT_LIMITS as Record<string, number>)[key];
    if (wanted > allowed) {
      clamped[key] = allowed;
      effective[key] = allowed;
    } else {
      effective[key] = wanted;
    }
  }
  return { limits: effective, clamped };
}

/** Decide allow / degrade / pause for `usage` against `limits`. */
export function check(
  usage?: Usage | null,
  limits?: Limits | null,
): {
  action: string;
  breaches: { limit: string; limit_value: number; used: number; ratio: number }[];
  ratios: Record<string, number>;
  remaining: Record<string, number>;
} {
  const use = usage ?? {};
  const lim = limits ?? DEFAULT_LIMITS;
  const ratios: Record<string, number> = {};
  const breaches: { limit: string; limit_value: number; used: number; ratio: number }[] = [];
  const remaining: Record<string, number> = {};
  let worst = 0;
  for (const [useKey, limitKey] of Object.entries(USAGE_TO_LIMIT)) {
    const limitValue = Number(lim[limitKey] ?? (DEFAULT_LIMITS as Record<string, number>)[limitKey]);
    const used = Number(use[useKey] ?? 0) || 0;
    const ratio = limitValue > 0 ? r6(used / limitValue) : 0;
    ratios[limitKey] = ratio;
    remaining[limitKey] = r6(Math.max(0, limitValue - used));
    if (ratio >= 1.0) breaches.push({ limit: limitKey, limit_value: limitValue, used, ratio });
    worst = Math.max(worst, ratio);
  }
  let action: string;
  if (worst >= 1.0) action = "pause";
  else if (worst >= DEGRADE_RATIO) action = "degrade";
  else action = "allow";
  breaches.sort((a, b) => (a.limit < b.limit ? -1 : a.limit > b.limit ? 1 : 0));
  return { action, breaches, ratios, remaining };
}

/** Add one call's `delta` (tokens/cost_usd/duration_s/retries) to `usage`. */
export function accrue(usage?: Usage | null, delta?: Usage | null): Usage {
  const out: Usage = {
    tokens: Number(usage?.tokens ?? 0) || 0,
    cost_usd: Number(usage?.cost_usd ?? 0) || 0,
    duration_s: Number(usage?.duration_s ?? 0) || 0,
    retries: Math.trunc(Number(usage?.retries ?? 0) || 0),
  };
  const d = delta ?? {};
  out.tokens = r6(out.tokens + (Number(d.tokens ?? 0) || 0));
  out.cost_usd = r6(out.cost_usd + (Number(d.cost_usd ?? 0) || 0));
  out.duration_s = r6(out.duration_s + (Number(d.duration_s ?? 0) || 0));
  out.retries = out.retries + Math.trunc(Number(d.retries ?? 0) || 0);
  return out;
}
