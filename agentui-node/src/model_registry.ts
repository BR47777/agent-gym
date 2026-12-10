/**
 * Nebius Token Factory model registry (Node twin of agentui/model_registry.py).
 *
 * Discovers every model the Token Factory exposes, classifies each one into a
 * capability (chat, reasoning, tool-calling, vision-language, embedding,
 * reranker, image-generation) and caches the result to disk so the embeddings
 * and vision-language models are "downloaded" and available offline.
 *
 * Source of truth: GET {base}/models?verbose=true (OpenAI-compatible envelope
 * `{ data: [...] }` of RichModel objects). The classifier is tolerant of the
 * verbose field names and falls back to well-known model-id patterns.
 */
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";
export const CACHE_PATH = process.env.AGENT_GYM_MODELS_FILE || "nebius_models.json";

export const CAP_CHAT = "chat";
export const CAP_REASONING = "reasoning";
export const CAP_TOOLS = "tool_calling";
export const CAP_VISION = "vision_language";
export const CAP_EMBEDDING = "embedding";
export const CAP_RERANK = "reranker";
export const CAP_IMAGE = "image_generation";

export const ALL_CAPABILITIES = [
  CAP_CHAT, CAP_REASONING, CAP_TOOLS, CAP_VISION, CAP_EMBEDDING, CAP_RERANK, CAP_IMAGE,
] as const;

export const PREFERRED: Record<string, string[]> = {
  [CAP_CHAT]: ["Qwen/Qwen3-30B-A3B-Instruct-2507", "Qwen/Qwen3.8-27B"],
  [CAP_EMBEDDING]: ["Qwen/Qwen3-Embedding-8B", "Qwen/Qwen3-Embedding-4B"],
  [CAP_VISION]: [
    "Qwen/Qwen2.5-VL-72B-Instruct", "Qwen/Qwen2-VL-72B-Instruct",
    "Qwen/Qwen2.5-VL-7B-Instruct", "Qwen/Qwen2-VL-7B-Instruct",
  ],
};

const VISION_ID_HINTS = ["-vl", "vl-", "vision", "llava", "pixtral", "internvl",
  "minicpm-v", "omni", "gemma-3", "gemma3", "multimodal"];
const IMAGE_ID_HINTS = ["image", "diffusion", "flux", "sd3", "stable-diffusion"];
const EMBED_ID_HINTS = ["embed"];
const RERANK_ID_HINTS = ["rerank"];

/** Return the first present value among `keys`, searching nested dicts/lists. */
export function dig(obj: any, ...keys: string[]): any {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) return obj[key];
    for (const value of Object.values(obj)) {
      const found = dig(value, ...keys);
      if (found !== undefined && found !== null) return found;
    }
  } else if (Array.isArray(obj)) {
    for (const value of obj) {
      const found = dig(value, ...keys);
      if (found !== undefined && found !== null) return found;
    }
  }
  return undefined;
}

/** Lower-cased concatenation of every key and scalar value in `obj`. */
export function flatten(obj: any): string {
  const parts: string[] = [];
  const walk = (node: any): void => {
    if (node && typeof node === "object" && !Array.isArray(node)) {
      for (const [key, value] of Object.entries(node)) { parts.push(key); walk(value); }
    } else if (Array.isArray(node)) {
      for (const value of node) walk(value);
    } else if (node !== undefined && node !== null) {
      parts.push(String(node));
    }
  };
  walk(obj);
  return parts.join(" ").toLowerCase();
}

function modalities(model: any): { ins: string[]; outs: string[] } {
  const arch = dig(model, "architecture");
  const rawIn = dig(model, "input_modalities", "inputModalities", "modality_in") ??
    (arch && typeof arch === "object" ? dig(arch, "input_modalities", "input") : undefined);
  const rawOut = dig(model, "output_modalities", "outputModalities", "modality_out") ??
    (arch && typeof arch === "object" ? dig(arch, "output_modalities", "output") : undefined);
  const toList = (v: any): string[] =>
    Array.isArray(v) ? v.map((x) => String(x).toLowerCase())
      : v ? [String(v).toLowerCase()] : [];
  return { ins: toList(rawIn), outs: toList(rawOut) };
}

function hasCapability(model: any, ...names: string[]): boolean {
  for (const container of ["capabilities", "features", "metadata", "capability"]) {
    const blob = model?.[container];
    if (blob && typeof blob === "object") {
      for (const name of names) {
        if (blob[name] === true) return true;
        if (blob[name] && typeof blob[name] === "object" && blob[name].supported === true) return true;
      }
    }
  }
  return false;
}

function truthyCapabilityNames(model: any): string[] {
  const names: string[] = [];
  for (const container of ["capabilities", "features", "capability"]) {
    const blob = model?.[container];
    if (blob && typeof blob === "object") {
      for (const [key, value] of Object.entries(blob)) if (value === true) names.push(key);
    }
  }
  return names;
}

/** Classify a RichModel into one or more capability keys. */
export function classifyModel(model: any): string[] {
  const low = String(model?.id ?? "").toLowerCase();
  const blob = flatten(model);
  const { ins, outs } = modalities(model);

  const isEmbedding = truthyCapabilityNames(model).includes(CAP_EMBEDDING) ||
    blob.includes("embedding") || EMBED_ID_HINTS.some((h) => low.includes(h));
  const isRerank = blob.includes("rerank") || RERANK_ID_HINTS.some((h) => low.includes(h));
  const outputImage = outs.some((m) => m.includes("image"));
  const isImage = outputImage || IMAGE_ID_HINTS.some((h) => low.includes(h)) ||
    hasCapability(model, "image_generation", "text_to_image");

  if (isEmbedding || isRerank || isImage) {
    const caps = new Set<string>();
    if (isEmbedding) caps.add(CAP_EMBEDDING);
    if (isRerank) caps.add(CAP_RERANK);
    if (isImage && !(isEmbedding || isRerank)) caps.add(CAP_IMAGE);
    return [...caps].sort();
  }

  const caps = new Set<string>([CAP_CHAT]);
  if (hasCapability(model, "function_calling", "tools", "tool_use", "tool_calling") ||
    ["function_calling", "tool_use", "tool-calling", "tool calling", "tool_calling", "agentic tool"]
      .some((h) => blob.includes(h))) {
    caps.add(CAP_TOOLS);
  }
  if (hasCapability(model, "reasoning", "thinking") ||
    ["reasoning", "chain-of-thought", "chain of thought", "thinking"].some((h) => blob.includes(h))) {
    caps.add(CAP_REASONING);
  }
  if (hasCapability(model, "vision", "image_input") || ins.some((m) => m.includes("image")) ||
    VISION_ID_HINTS.some((h) => low.includes(h))) {
    caps.add(CAP_VISION);
  }
  return [...caps].sort();
}

function summary(model: any): any {
  const caps = classifyModel(model);
  const { ins, outs } = modalities(model);
  return {
    id: model.id,
    owned_by: dig(model, "owned_by", "provider", "vendor") ?? model.owned_by,
    created: model.created,
    context_length: dig(model, "context_length", "max_context_length", "context_window",
      "max_model_len", "max_tokens"),
    pricing: dig(model, "pricing", "price", "cost"),
    capabilities: caps,
    tools: caps.includes(CAP_TOOLS),
    input_modalities: ins,
    output_modalities: outs,
    description: dig(model, "description", "summary"),
  };
}

/** Turn a raw `/v1/models` list into a classified, grouped catalog. */
export function buildCatalog(rawModels: any[]): any {
  const models = (rawModels || []).filter((m) => m && typeof m === "object" && m.id).map(summary);
  const byCapability: Record<string, any[]> = {};
  for (const cap of ALL_CAPABILITIES) byCapability[cap] = [];
  for (const m of models) for (const cap of m.capabilities) (byCapability[cap] ||= []).push(m);

  const defaults: Record<string, string | null> = {};
  for (const cap of ALL_CAPABILITIES) {
    const ids = (byCapability[cap] || []).map((m) => m.id);
    defaults[cap] = (PREFERRED[cap] || []).find((p) => ids.includes(p)) ?? (ids[0] ?? null);
  }

  const counts: Record<string, number> = {};
  for (const cap of ALL_CAPABILITIES) counts[cap] = (byCapability[cap] || []).length;

  return {
    fetched_at: Date.now() / 1000,
    count: models.length,
    counts,
    defaults,
    by_capability: byCapability,
    models,
  };
}

/** Fetch the live model list (verbose) from Token Factory. */
export async function fetchModels(apiKey: string, baseUrl = "", timeoutMs = 30_000): Promise<any[]> {
  const key = (apiKey || "").trim();
  if (!key) throw new Error("Nebius Token Factory API key is required");
  const base = ((baseUrl || "").trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const res = await fetch(`${base}/models?verbose=true`, {
    headers: { Authorization: `Bearer ${key}`, accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const payload: any = await res.json();
  const data = Array.isArray(payload) ? payload : payload?.data;
  return Array.isArray(data) ? data : [];
}

/** Persist the catalog to disk (the 'downloaded' models). */
export function saveCatalog(catalog: any, cachePath: string = CACHE_PATH): string {
  const target = path.resolve(cachePath);
  fs.writeFileSync(target, JSON.stringify(catalog, null, 2), "utf8");
  return target;
}

/** Load a previously-cached catalog, or null when there is none. */
export function loadCatalog(cachePath: string = CACHE_PATH): any | null {
  const target = path.resolve(cachePath);
  if (!fs.existsSync(target)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(target, "utf8"));
    return data && data.models ? data : null;
  } catch {
    return null;
  }
}

/** Fetch the live catalog, classify it, and cache it to disk. */
export async function refresh(apiKey: string, baseUrl = "", cachePath: string = CACHE_PATH): Promise<any> {
  const catalog = buildCatalog(await fetchModels(apiKey, baseUrl));
  catalog.cached_path = saveCatalog(catalog, cachePath);
  return catalog;
}

/** Return the catalog, using the disk cache unless `force` or it is absent. */
export async function getCatalog(apiKey: string, baseUrl = "", cachePath: string = CACHE_PATH,
                                 force = false): Promise<any> {
  if (!force) {
    const cached = loadCatalog(cachePath);
    if (cached) return { ...cached, cached: true };
  }
  return { ...(await refresh(apiKey, baseUrl, cachePath)), cached: false };
}
