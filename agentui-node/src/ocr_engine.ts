/**
 * PaddleOCR document-OCR engine (Node/TypeScript) — the Knowledge Hub upgrade
 * that makes scanned PDFs and images searchable.
 *
 * Mirrors `agentui/ocr_engine.py`. The Node runtime uses the **service**
 * backend only: a self-hosted PaddleOCR / PaddleX HTTP serving endpoint
 * (`POST {base}/ocr` with `{"file": "<base64>", "fileType": 0|1}`). The
 * Python-only **local** backend (the `paddleocr` package) is reported as
 * unavailable here and reachable by switching to the Python runtime.
 *
 * Both runtimes normalise the payload to one shape so the RAG engine stays
 * backend-agnostic:
 *   { backend, engine, text, pages, page_texts: [...], lines: [...] }
 */

export const DEFAULT_SERVICE_URL = "http://127.0.0.1:8080/ocr";

export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp", ".gif"];

export const DEFAULT_LANG = "ch";

export interface OcrLine {
  text: string;
  score: number | null;
  box: number[] | null;
}

export interface OcrResult {
  backend: string;
  engine: string;
  text: string;
  pages: number;
  page_texts: string[];
  lines: OcrLine[];
}

export class OcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OcrError";
  }
}

// --------------------------------------------------------------------------- //
// Small helpers                                                                //
// --------------------------------------------------------------------------- //
export function extOf(filename: string): string {
  const name = (filename || "").split(/[\\/]/).pop() || "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

/** PaddleX serving fileType: 0 = PDF, 1 = image. */
export function fileType(filename: string): number {
  return extOf(filename) === ".pdf" ? 0 : 1;
}

function asList(value: any): any[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** Turn a 4-point polygon (or a flat [x1,y1,x2,y2] box) into an xyxy box. */
export function boxFrom(poly: any): number[] | null {
  const pts = asList(poly);
  if (!pts.length) return null;
  const coords: number[] = [];
  for (const p of pts) {
    const pair = asList(p);
    if (pair.length >= 2) {
      const x = Number(pair[0]);
      const y = Number(pair[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      coords.push(x, y);
    } else {
      const v = Number(pair[0]);
      if (!Number.isFinite(v)) return null;
      coords.push(v);
    }
  }
  if (coords.length < 2) return null;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < coords.length; i += 2) {
    xs.push(coords[i]);
    if (i + 1 < coords.length) ys.push(coords[i + 1]);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

// --------------------------------------------------------------------------- //
// Normalisation of the PaddleOCR / PaddleX payloads                            //
// --------------------------------------------------------------------------- //
export function linesFromResult(result: any): OcrLine[] {
  const texts = asList(result?.rec_texts);
  const scores = asList(result?.rec_scores);
  const polys =
    asList(result?.rec_polys).length ? asList(result?.rec_polys)
    : asList(result?.dt_polys).length ? asList(result?.dt_polys)
    : asList(result?.rec_boxes).length ? asList(result?.rec_boxes)
    : asList(result?.text_boxes);
  const lines: OcrLine[] = [];
  for (let i = 0; i < texts.length; i++) {
    const text = String(texts[i] ?? "").trim();
    if (!text) continue;
    const rawScore = i < scores.length ? Number(scores[i]) : NaN;
    lines.push({
      text,
      score: Number.isFinite(rawScore) ? rawScore : null,
      box: i < polys.length ? boxFrom(polys[i]) : null,
    });
  }
  return lines;
}

export function pageText(result: any, lines: OcrLine[]): string {
  if (lines.length) return lines.map((l) => l.text).join("\n");
  const markdown = result?.markdown;
  if (typeof markdown === "string" && markdown.trim()) return markdown.trim();
  for (const block of asList(result?.parsing_res_list)) {
    const content = String(block?.content ?? "").trim();
    if (content) return content;
  }
  return "";
}

export function normalizePayload(raw: any, backend: string, engine: string): OcrResult {
  const results = Array.isArray(raw) ? raw : [raw];
  const page_texts: string[] = [];
  const lines: OcrLine[] = [];
  for (const res of results) {
    const resLines = linesFromResult(res);
    page_texts.push(pageText(res, resLines));
    lines.push(...resLines);
  }
  return {
    backend,
    engine,
    text: page_texts.filter((t) => t).join("\n").trim(),
    pages: page_texts.length,
    page_texts,
    lines,
  };
}

// --------------------------------------------------------------------------- //
// Backend: PaddleOCR / PaddleX HTTP serving                                    //
// --------------------------------------------------------------------------- //
export async function ocrService(
  data: Buffer,
  filename: string,
  serviceUrl = "",
  apiKey = "",
  timeoutMs = 180_000,
): Promise<OcrResult> {
  const url = (serviceUrl || "").trim() || DEFAULT_SERVICE_URL;
  const payload = { file: data.toString("base64"), fileType: fileType(filename) };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if ((apiKey || "").trim()) headers["Authorization"] = `Bearer ${apiKey.trim()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let body: any;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new OcrError(`OCR service returned HTTP ${resp.status} at ${url}`);
    }
    body = await resp.json();
  } catch (e: any) {
    if (e instanceof OcrError) throw e;
    throw new OcrError(`OCR service unreachable at ${url}: ${String(e?.message ?? e).slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }

  const errorCode = body?.errorCode;
  if (errorCode !== null && errorCode !== undefined && errorCode !== 0) {
    throw new OcrError(`OCR service error ${errorCode}: ${body?.errorMsg}`);
  }
  const result = body?.result ?? {};
  let parsed = (result.ocrResults ?? []).map((item: any) =>
    item && typeof item === "object" && "prunedResult" in item ? item.prunedResult : item,
  );
  if (!parsed.length) parsed = [result];
  return normalizePayload(parsed, "service", "PaddleX-serving");
}

// --------------------------------------------------------------------------- //
// Backend: local paddleocr (Python runtime only)                               //
// --------------------------------------------------------------------------- //
export function localAvailable(): boolean {
  return false;
}

export async function ocrLocal(): Promise<OcrResult> {
  throw new OcrError(
    "Local PaddleOCR runs in the Python runtime only. Use the OCR service backend, " +
      "or run the Python app (agentui) for local PaddleOCR.",
  );
}

// --------------------------------------------------------------------------- //
// Dispatch + RAG helpers                                                       //
// --------------------------------------------------------------------------- //
export async function runOcr(
  data: Buffer,
  filename: string,
  opts: { backend?: string; serviceUrl?: string; apiKey?: string; lang?: string; timeoutMs?: number } = {},
): Promise<OcrResult> {
  const choice = (opts.backend || "service").trim().toLowerCase();
  if (["local", "paddleocr", "python"].includes(choice)) {
    return ocrLocal();
  }
  if (["service", "http", "paddlex", "serving"].includes(choice)) {
    return ocrService(data, filename, opts.serviceUrl ?? "", opts.apiKey ?? "", opts.timeoutMs ?? 180_000);
  }
  throw new OcrError(`Unknown OCR backend: ${opts.backend} (use 'service' or 'local')`);
}

export function elementsFromOcr(filename: string, result: OcrResult): Array<Record<string, any>> {
  const source = (filename || "document").split(/[\\/]/).pop() || "document";
  const out: Array<Record<string, any>> = [];
  (result.page_texts || []).forEach((text, i) => {
    if (String(text || "").trim()) {
      out.push({
        source,
        page: i + 1,
        element_type: "ocr",
        section: null,
        text: String(text).trim(),
        sequence: null,
      });
    }
  });
  if (out.length) return out;
  const text = String(result.text || "").trim();
  if (text) {
    return [{ source, page: 1, element_type: "ocr", section: null, text, sequence: null }];
  }
  return [];
}

export function backendInfo(): Record<string, any> {
  return {
    local: localAvailable(),
    service: true,
    default_service_url: DEFAULT_SERVICE_URL,
    image_exts: [...IMAGE_EXTS].sort(),
  };
}
