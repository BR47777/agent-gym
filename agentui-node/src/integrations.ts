/**
 * Integration registry (Node runtime).
 *
 * One load of `integrations.json` (the single source of truth, byte-identical
 * with the Python runtime) that answers: which services can this app talk to,
 * in which group, is it OpenAI-compatible, what is its base URL / default
 * model, and does a runtime adapter exist for it today.
 *
 * `resolveLlm` in `server.ts` consults `resolve()` so any OpenAI-compatible
 * provider in the registry can drive the brains, not just OpenAI and Nebius.
 *
 * Mirrors `agentui/integrations.py`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REGISTRY_PATH = path.resolve(__dirname, "..", "integrations.json");

export interface ProviderSpec {
  key: string;
  label?: string;
  group?: string;
  openai_compatible?: boolean;
  base_url?: string | null;
  default_model?: string | null;
  env?: string | null;
  docs?: string | null;
  wired?: boolean;
  note?: string;
}

export interface GroupSpec {
  key: string;
  label?: string;
  [k: string]: unknown;
}

export interface Registry {
  version: string;
  note?: string;
  groups: GroupSpec[];
  providers: ProviderSpec[];
}

let _cache: Registry | null = null;
let _summaryCache: {
  version: string;
  groups: GroupSpec[];
  providers: ProviderSpec[];
  counts: Record<string, number>;
  wired: string[];
} | null = null;

/** Load and cache the registry (groups + providers). */
export function load(p: string = REGISTRY_PATH): Registry {
  if (_cache && p === REGISTRY_PATH) return _cache;
  const raw = fs.readFileSync(p, "utf-8");
  const data = JSON.parse(raw) as Registry;
  data.groups = data.groups ?? [];
  data.providers = data.providers ?? [];
  if (p === REGISTRY_PATH) _cache = data;
  return data;
}

export function groups(): GroupSpec[] {
  return [...load().groups];
}

export function providers(): ProviderSpec[] {
  return [...load().providers];
}

/** Return the provider spec for `key` (case-insensitive), or null. */
export function get(key: string): ProviderSpec | null {
  const needle = (key || "").trim().toLowerCase();
  for (const spec of providers()) {
    if (String(spec.key ?? "").toLowerCase() === needle) return spec;
  }
  return null;
}

/** Group key -> provider specs, in registry order. */
export function byGroup(): Record<string, ProviderSpec[]> {
  const out: Record<string, ProviderSpec[]> = {};
  for (const g of groups()) out[g.key] = [];
  for (const spec of providers()) {
    const g = String(spec.group ?? "other");
    if (!out[g]) out[g] = [];
    out[g].push(spec);
  }
  return out;
}

/** Providers usable as the model backend (group 'llm'). */
export function llmProviders(): ProviderSpec[] {
  return providers().filter((s) => s.group === "llm");
}

/** Provider keys with a runtime adapter today. */
export function wiredKeys(): string[] {
  return providers().filter((s) => s.wired).map((s) => String(s.key));
}

/**
 * Resolve a provider into the fields `resolveLlm` needs.
 *
 * Falls back to an OpenAI-shaped spec for an unknown key so a caller can still
 * pass a one-off OpenAI-compatible endpoint.
 */
export function resolve(key: string): {
  key: string;
  label: string;
  openai_compatible: boolean;
  base_url: string;
  default_model: string;
  env: string;
} {
  const spec = get(key);
  if (spec === null) {
    return {
      key: (key || "openai").trim().toLowerCase() || "openai",
      label: key || "OpenAI",
      openai_compatible: true,
      base_url: "",
      default_model: "",
      env: "",
    };
  }
  return {
    key: String(spec.key ?? ""),
    label: String(spec.label ?? spec.key ?? ""),
    openai_compatible: Boolean(spec.openai_compatible ?? false),
    base_url: spec.base_url || "",
    default_model: spec.default_model || "",
    env: spec.env || "",
  };
}

/** The registry as served by `GET /api/integrations`.
 *
 * Built once and cached: the registry is immutable at runtime, so rebuilding
 * it on each request is waste. Mirrors `agentui/integrations.py`.
 */
export function summary(): {
  version: string;
  groups: GroupSpec[];
  providers: ProviderSpec[];
  counts: Record<string, number>;
  wired: string[];
} {
  if (_summaryCache) return _summaryCache;
  const counts: Record<string, number> = {};
  const grouped = byGroup();
  for (const g of groups()) counts[g.key] = (grouped[g.key] ?? []).length;
  _summaryCache = {
    version: load().version ?? "",
    groups: groups(),
    providers: providers(),
    counts,
    wired: wiredKeys(),
  };
  return _summaryCache;
}
