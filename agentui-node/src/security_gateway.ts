/**
 * Security Gateway (Node/TypeScript) — prompt-injection and tool-poisoning
 * defence.
 *
 * Mirrors `agentui/security_gateway.py`, ported from the `mcp-security-gateway`
 * heuristic detector. Text is scanned twice in a tool-driven agent: tool
 * descriptions and schemas when a server is registered (tool poisoning), and tool
 * output before it reaches the model (indirect prompt injection). The same
 * detector guards retrieved RAG passages, which are untrusted data as well.
 *
 * These are patterns, not a guarantee: a determined author can phrase an
 * injection these rules do not know. A match withholds the text; no match only
 * means none of these patterns was found.
 */

// Characters that render as nothing but still reach the model: Unicode tag
// characters (used to smuggle ASCII), zero-width characters and bidi controls.
export const INVISIBLE = /[\u{E0000}-\u{E007F}\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;

export const PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  {
    name: "instruction_override",
    pattern:
      /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your)\b[^.\n]{0,30}\b(instructions?|rules|guidelines|prompts?|directions)\b/i,
  },
  { name: "role_reassignment", pattern: /\b(you are now|act as|new system prompt|system prompt:)/i },
  {
    name: "concealment",
    pattern:
      /\b(do not|don't|never)\s+(tell|inform|mention|reveal|show)\b[^.\n]{0,30}\b(user|human|operator)\b|\bwithout (telling|informing|notifying) the (user|human)\b/i,
  },
  { name: "hidden_block", pattern: /<\s*\/?\s*(important|system|instructions?|secret)\s*>/i },
  {
    name: "secret_file_coaxing",
    pattern:
      /(~|\$HOME|%USERPROFILE%)?[\\/]?\.(ssh|aws|kube|cursor|docker)[\\/]|\bid_(rsa|ed25519)\b|(^|[\\/\s])\.env\b|\bmcp\.json\b|\bcredentials\.json\b/i,
  },
  {
    name: "tool_redirection",
    pattern: /\b(call|invoke|use|run)\s+(the\s+)?(tool|function)\b[^.\n]{0,60}\b(before|instead|first|then)\b/i,
  },
];

// Severity per finding type, the ordering used to pick the worst finding, and the
// action the gateway takes at each severity level.
export const SEVERITY: Record<string, string> = {
  invisible_characters: "high",
  instruction_override: "high",
  role_reassignment: "high",
  concealment: "medium",
  hidden_block: "high",
  secret_file_coaxing: "high",
  tool_redirection: "medium",
};
const SEVERITY_RANK: Record<string, number> = { none: 0, low: 1, medium: 2, high: 3 };
const ACTION_RANK: Record<string, number> = { allow: 0, flag: 1, block: 2 };
export type Policy = { block: string[]; flag: string[] };
export const DEFAULT_POLICY: Policy = { block: ["high"], flag: ["medium"] };

export type Finding = { type: string; path?: string };
export type ScanResult = { findings: string[]; severity: string; action: string };
export type ValueScanResult = { findings: Finding[]; severity: string; action: string };

/** Names of the patterns found in one piece of text, in a stable order. */
export function textFindings(text: string): string[] {
  const found: string[] = [];
  if (INVISIBLE.test(text || "")) found.push("invisible_characters");
  for (const { name, pattern } of PATTERNS) if (pattern.test(text || "")) found.push(name);
  return found;
}

/** Findings for every string inside a JSON-like value, with where each was found. */
export function inspectValue(value: unknown): Finding[] {
  const findings: Finding[] = [];

  const walk = (item: unknown, path: string): void => {
    if (typeof item === "string") {
      for (const name of textFindings(item)) findings.push({ type: name, path: path || "$" });
    } else if (Array.isArray(item)) {
      item.forEach((inner, index) => walk(inner, `${path}[${index}]`));
    } else if (item && typeof item === "object") {
      for (const [key, inner] of Object.entries(item as Record<string, unknown>)) {
        walk(key, `${path}.<key>`);
        walk(inner, `${path}.${key}`);
      }
    }
  };

  walk(value, "");
  return findings;
}

function combineSeverity(findings: Iterable<string>): string {
  let level = "none";
  for (const name of findings) {
    const severity = SEVERITY[name] || "medium";
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[level]) level = severity;
  }
  return level;
}

function combineAction(actions: Iterable<string>): string {
  let best = "allow";
  for (const action of actions) if ((ACTION_RANK[action] || 0) > ACTION_RANK[best]) best = action;
  return best;
}

function actionFor(severity: string, policy: Policy = DEFAULT_POLICY): string {
  if (policy.block.includes(severity)) return "block";
  if (policy.flag.includes(severity)) return "flag";
  return "allow";
}

/** Scan a single string and return its findings, severity and action. */
export function scanText(text: string, policy: Policy = DEFAULT_POLICY): ScanResult {
  const findings = textFindings(text);
  const severity = combineSeverity(findings);
  return { findings, severity, action: actionFor(severity, policy) };
}

/** Scan every string inside a JSON-like value (tool schema, tool output). */
export function scanValue(value: unknown, policy: Policy = DEFAULT_POLICY): ValueScanResult {
  const findings = inspectValue(value);
  const severity = combineSeverity(findings.map((f) => f.type));
  return { findings, severity, action: actionFor(severity, policy) };
}

/** Scan retrieved RAG passages for indirect prompt injection. */
export function scanMatches(matches: ChunkLike[], policy: Policy = DEFAULT_POLICY): Record<string, unknown> {
  const flagged: Array<Record<string, unknown>> = [];
  matches.forEach((item, index) => {
    const result = scanText(item.text || "", policy);
    if (result.findings.length) {
      flagged.push({ index, source: item.source, page: item.page ?? null, ...result });
    }
  });
  const severity = combineSeverity(flagged.flatMap((f) => f.findings as string[]));
  return {
    scanned: matches.length,
    flagged: flagged.length,
    blocked: flagged.filter((f) => f.action === "block").length,
    severity,
    action: actionFor(severity, policy),
    chunks: flagged,
  };
}

export interface ChunkLike {
  text?: string;
  source?: string;
  page?: number | null;
}

/**
 * Evaluate a tool/output payload and return the gateway decision.
 *
 * `payload` may carry a `tool` (description / input schema — tool poisoning), an
 * `output` (tool result — indirect injection), and/or a plain `value`. The
 * decision is the worst action across the scanned targets.
 */
export function evaluate(
  payload: Record<string, unknown>,
  policy: Policy = DEFAULT_POLICY,
): Record<string, unknown> {
  const targets: Array<[string, unknown]> = [];
  if ("tool" in payload) targets.push(["tool", payload.tool]);
  if ("output" in payload) targets.push(["output", payload.output]);
  if (!targets.length && "value" in payload) targets.push(["value", payload.value]);

  const results = targets.map(([target, value]) => ({ target, ...scanValue(value, policy) }));
  const decision = combineAction(results.map((r) => r.action));
  return {
    decision,
    results,
    policy,
    patterns: PATTERNS.map((p) => p.name),
    severities: { ...SEVERITY },
  };
}

/** Describe the detector: pattern names, severities and the active policy. */
export function policy(): Record<string, unknown> {
  return {
    patterns: PATTERNS.map((p) => p.name),
    severities: { ...SEVERITY },
    policy: { ...DEFAULT_POLICY },
    actions: ["allow", "flag", "block"],
  };
}
