/**
 * Vision / Vision-Language engine (Node twin of agentui/vision_engine.py).
 *
 * Two interchangeable backends:
 *  - Nebius Token Factory VLM (OpenAI-compatible chat with an image_url part).
 *  - Ultralytics Platform VLM-2B (POST https://api.ultralytics.com/v1/predict).
 *
 * Shared helpers parse detections, compute class/confidence analytics and export
 * YOLO labels / CSV / JSON so both backends feed the same workspace.
 */
import { dig } from "./model_registry.js";

export const ULTRALYTICS_API_URL = "https://api.ultralytics.com/v1/predict";
export const ULTRALYTICS_MODEL = "vlm-2b";

export const DEFAULT_CLASSES = [
  "person", "safety helmet", "high visibility safety vest", "safety gloves",
  "safety glasses", "face", "ear", "hand", "tool",
];

export const VISION_PROMPT =
  "You are a vision-language inspector. Describe the image, then list every " +
  "object you can see with its class name, a bounding box, and a confidence " +
  "between 0 and 1.";

/** Minimal client shape so a real OpenAI client stays assignable. */
export interface ChatClient {
  chat: {
    completions: {
      create(args: any): Promise<{ choices?: Array<{ message?: { content?: string | null } }>; usage?: any }>;
    };
  };
}

/** Encode image bytes as a base64 data URL for an OpenAI-style content part. */
export function dataUrl(imageBytes: Buffer | Uint8Array, mime = "image/jpeg"): string {
  return `data:${mime || "image/jpeg"};base64,${Buffer.from(imageBytes).toString("base64")}`;
}

function num(value: any, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Ask a Nebius vision-language model about an image. */
export async function analyzeNebius(client: ChatClient, model: string, imageDataUrl: string,
                                    prompt = "", maxTokens = 700): Promise<any> {
  const text = (prompt || "").trim() || VISION_PROMPT;
  const resp = await client.chat.completions.create({
    model,
    messages: [{
      role: "user",
      content: [
        { type: "text", text },
        { type: "image_url", image_url: { url: imageDataUrl } },
      ],
    }],
    max_tokens: maxTokens,
  });
  const content = resp?.choices?.[0]?.message?.content ?? "";
  return { status: "ok", model, text: content, usage: resp?.usage ?? null };
}

/** Call the Ultralytics Platform VLM-2B detection endpoint. */
export async function predictUltralytics(apiKey: string, imageBytes: Buffer | Uint8Array,
                                         filename = "image.jpg", classes?: string[],
                                         modelId = ULTRALYTICS_MODEL,
                                         apiUrl = ULTRALYTICS_API_URL,
                                         timeoutMs = 120_000): Promise<any> {
  const key = (apiKey || "").trim();
  if (!key) throw new Error("Ultralytics API key is required");
  const form = new FormData();
  form.append("model", modelId);
  for (const c of classes || DEFAULT_CLASSES) form.append("classes", c);
  form.append("file", new Blob([new Uint8Array(imageBytes)]), filename);
  const res = await fetch((apiUrl || ULTRALYTICS_API_URL).trim(), {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Normalize an Ultralytics-style payload into a flat list of detections. */
export function extractDetections(payload: any): any[] {
  const out: any[] = [];
  let images = Array.isArray(payload?.images) ? payload.images : (payload ? [payload] : []);
  for (const img of images) {
    const results = dig(img, "results", "detections", "objects");
    if (!Array.isArray(results)) continue;
    results.forEach((det: any, i: number) => {
      if (!det || typeof det !== "object") return;
      let box = dig(det, "box", "bbox", "bounds");
      if (!box || typeof box !== "object") box = det;
      out.push({
        index: i,
        class_index: dig(det, "class"),
        name: dig(det, "name", "label", "class_name") || "object",
        confidence: num(dig(det, "confidence", "score", "conf"), 0),
        box: {
          x1: num(dig(box, "x1", "left")),
          y1: num(dig(box, "y1", "top")),
          x2: num(dig(box, "x2", "right")),
          y2: num(dig(box, "y2", "bottom")),
        },
      });
    });
  }
  return out;
}

/** Class counts + a 10-bin confidence histogram for the detections. */
export function analytics(detections: any[], classes?: string[]): any {
  const classCounts: Record<string, number> = {};
  const confidences: number[] = [];
  for (const det of detections || []) {
    const name = String(det?.name || "object");
    classCounts[name] = (classCounts[name] || 0) + 1;
    confidences.push(num(det?.confidence));
  }
  for (const name of classes || []) if (!(name in classCounts)) classCounts[name] = 0;

  const bins = new Array(10).fill(0);
  for (const c of confidences) bins[Math.min(9, Math.max(0, Math.floor(c * 10)))] += 1;
  const histogram = bins.map((count, i) => ({
    bin: `${(i / 10).toFixed(1)}-${((i + 1) / 10).toFixed(1)}`, count,
  }));

  const sorted = Object.entries(classCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return {
    total: detections.length,
    class_counts: Object.fromEntries(sorted),
    confidence: {
      min: confidences.length ? Math.min(...confidences) : null,
      max: confidences.length ? Math.max(...confidences) : null,
      mean: confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : null,
    },
    histogram,
  };
}

/** Render YOLO labels: one `class xc cy w h` line per detection (normalized). */
export function exportYoloLabels(detections: any[], classes: string[], imageSize: [number, number]): string {
  const width = num(imageSize?.[0], 1) || 1;
  const height = num(imageSize?.[1], 1) || 1;
  const indexOf: Record<string, number> = {};
  (classes || []).forEach((name, i) => { indexOf[name] = i; });
  const lines: string[] = [];
  for (const det of detections || []) {
    const name = String(det?.name || "object");
    const cls = name in indexOf ? indexOf[name] : Math.trunc(num(det?.class_index));
    const box = det?.box || {};
    const x1 = num(box.x1), y1 = num(box.y1), x2 = num(box.x2), y2 = num(box.y2);
    const xc = ((x1 + x2) / 2) / width;
    const yc = ((y1 + y2) / 2) / height;
    const w = Math.abs(x2 - x1) / width;
    const h = Math.abs(y2 - y1) / height;
    lines.push(`${cls} ${xc.toFixed(6)} ${yc.toFixed(6)} ${w.toFixed(6)} ${h.toFixed(6)}`);
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

/** Render detections as CSV suitable for a spreadsheet or label review. */
export function detectionsToCsv(detections: any[]): string {
  const rows = [["index", "name", "confidence", "x1", "y1", "x2", "y2"]];
  for (const det of detections || []) {
    const box = det?.box || {};
    rows.push([String(det?.index ?? ""), String(det?.name ?? ""), num(det?.confidence).toFixed(4),
      num(box.x1).toFixed(2), num(box.y1).toFixed(2), num(box.x2).toFixed(2), num(box.y2).toFixed(2)]);
  }
  return rows.map((r) => r.join(",")).join("\n") + "\n";
}

/** Bundle the raw payload + parsed detections as pretty JSON. */
export function detectionsToJson(payload: any, detections: any[], classes: string[]): string {
  return JSON.stringify({ classes, detections, analytics: analytics(detections, classes), raw: payload }, null, 2);
}
