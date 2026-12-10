/**
 * BAZAI MUSIC STUDIO — a small, dependency-free song-generation pilot
 * (Node runtime). Behaviour-identical mirror of `agentui/music_engine.py`.
 *
 *  1. Plan        — deterministically turn a prompt + style + language + length
 *                   into a structured song (genre, bpm, key, style tags, a
 *                   section timeline and a lyric scaffold) plus a backend payload.
 *  2. Evaluate    — score a rendered take across the dimensions that matter for
 *                   generated music: prompt adherence, song structure, mix
 *                   quality, lyric intelligibility and novelty.
 *  3. Generate    — a job queue with a lifecycle (queued → generating → mixing →
 *                   ready) that carries the plan and the provider payload.
 *  4. Providers   — describe the YuE backends (RunPod serverless / Replicate) and
 *                   build their request bodies.
 *
 * Pure functions operate on plain objects so both runtimes can be verified
 * against the same golden fixtures (`tests/fixtures/music_golden.json`).
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

export const MUSIC_FILE = process.env.AGENT_GYM_MUSIC_FILE || "music.json";
export const MAX_JOBS = 100;

export const GENRES: any[] = [
  { key: "pop", label: "Pop", bpm: 120, scale: "C major",
    tags: ["pop", "catchy", "radio-ready"],
    instruments: ["synth", "drums", "bass", "vocals"],
    keywords: ["pop", "chart", "hit", "love song"] },
  { key: "rock", label: "Rock", bpm: 132, scale: "E minor",
    tags: ["rock", "guitar", "driving"],
    instruments: ["electric guitar", "bass", "drums"],
    keywords: ["rock", "guitar", "band", "anthem"] },
  { key: "hip_hop", label: "Hip-hop", bpm: 90, scale: "F minor",
    tags: ["hip-hop", "boom bap", "808"],
    instruments: ["808", "hi-hats", "samples"],
    keywords: ["hip hop", "hip-hop", "rap", "beat", "trap"] },
  { key: "edm", label: "EDM", bpm: 128, scale: "A minor",
    tags: ["edm", "club", "drop"],
    instruments: ["synth lead", "kick", "bass"],
    keywords: ["edm", "dance", "club", "festival", "techno", "house"] },
  { key: "lo_fi", label: "Lo-fi", bpm: 80, scale: "D major",
    tags: ["lo-fi", "chill", "study"],
    instruments: ["vinyl keys", "soft drums"],
    keywords: ["lo-fi", "lofi", "chill", "study", "relax"] },
  { key: "cinematic", label: "Cinematic", bpm: 96, scale: "G minor",
    tags: ["cinematic", "epic", "trailer"],
    instruments: ["strings", "brass", "percussion"],
    keywords: ["cinematic", "epic", "trailer", "film", "orchestra", "score"] },
  { key: "folk", label: "Folk", bpm: 104, scale: "G major",
    tags: ["folk", "acoustic", "warm"],
    instruments: ["acoustic guitar", "fiddle", "vocals"],
    keywords: ["folk", "acoustic", "country", "campfire"] },
  { key: "jazz", label: "Jazz", bpm: 112, scale: "Bb major",
    tags: ["jazz", "swing", "smooth"],
    instruments: ["piano", "upright bass", "brushes"],
    keywords: ["jazz", "swing", "blues", "sax"] },
  { key: "bollywood", label: "Bollywood", bpm: 118, scale: "A major",
    tags: ["bollywood", "filmi", "dhol"],
    instruments: ["dhol", "tabla", "strings", "vocals"],
    keywords: ["bollywood", "filmi", "hindi", "desi"] },
  { key: "indian_classical", label: "Indian classical", bpm: 84, scale: "C# minor",
    tags: ["raga", "tanpura", "carnatic"],
    instruments: ["tanpura", "tabla", "veena"],
    keywords: ["raga", "classical", "carnatic", "hindustani", "sitar"] },
];

export const LANGUAGES = ["en", "hi", "te", "ur", "zh", "ja", "ko"];
export const LANGUAGES_META = [
  { key: "en", label: "English" },
  { key: "hi", label: "Hindi" },
  { key: "te", label: "Telugu" },
  { key: "ur", label: "Urdu" },
  { key: "zh", label: "Mandarin" },
  { key: "ja", label: "Japanese" },
  { key: "ko", label: "Korean" },
];

export const MOODS = [
  { key: "upbeat", words: ["happy", "upbeat", "party", "dance", "joy", "energetic", "bright"] },
  { key: "melancholy", words: ["sad", "melancholy", "lonely", "rain", "tears", "goodbye"] },
  { key: "romantic", words: ["love", "romance", "heart", "kiss", "darling"] },
  { key: "epic", words: ["epic", "hero", "battle", "victory", "rise"] },
  { key: "calm", words: ["calm", "peace", "dream", "soft", "gentle"] },
];

export const DIMENSIONS = [
  "prompt_adherence",
  "structure",
  "mix_quality",
  "intelligibility",
  "novelty",
];

export const DIMENSIONS_META = [
  { key: "prompt_adherence", label: "Prompt adherence",
    what_goes_wrong: "The song drifts away from the requested style or theme.",
    provides: "Stronger style tags, a seed lock, an evaluation rerun." },
  { key: "structure", label: "Song structure",
    what_goes_wrong: "Verses and choruses are unbalanced or the song rambles.",
    provides: "Section timeline, bar budget, a structure-aware prompt." },
  { key: "mix_quality", label: "Mix quality",
    what_goes_wrong: "The render clips, is muddy or is too quiet.",
    provides: "Loudness target, stem separation, a mastering pass." },
  { key: "intelligibility", label: "Lyric intelligibility",
    what_goes_wrong: "Vocals are hard to make out against the backing.",
    provides: "Vocal-forward mix, clearer lyric phrasing, re-render." },
  { key: "novelty", label: "Novelty",
    what_goes_wrong: "The output sounds like a copy of the training data.",
    provides: "Seed variation, style blending, dedupe against known songs." },
];

export const STAGES = ["queued", "generating", "mixing", "ready"];

export const PROVIDERS: any[] = [
  { key: "runpod_yue2", label: "YuE 2 (RunPod serverless)", env: "RUNPOD_API_KEY",
    base_url: null, docs: "https://github.com/Kilo-Loco/runpod-yue2",
    note: "YuE 2 wrapped as a RunPod serverless endpoint; supply your endpoint id + base URL." },
  { key: "replicate_yue", label: "YuE (Replicate)", env: "REPLICATE_API_TOKEN",
    base_url: "https://api.replicate.com/v1",
    docs: "https://github.com/multimodal-art-projection/YuE",
    note: "Host the YuE weights on Replicate and call the prediction endpoint." },
];

export const DEFAULT_DURATION_S = 120.0;
export const DURATION_MIN_S = 30.0;
export const DURATION_MAX_S = 300.0;

export const THRESHOLDS: Record<string, number> = {
  score_low: 0.7,
  prompt_adherence_low: 0.7,
  structure_low: 0.65,
  mix_quality_low: 0.65,
  intelligibility_low: 0.65,
  novelty_low: 0.55,
};

const SECTION_PLAN = [
  { name: "intro", label: "intro", start: 0.0, end: 0.08 },
  { name: "verse", label: "verse 1", start: 0.08, end: 0.28 },
  { name: "chorus", label: "chorus 1", start: 0.28, end: 0.52 },
  { name: "verse", label: "verse 2", start: 0.52, end: 0.72 },
  { name: "chorus", label: "chorus 2", start: 0.72, end: 1.0 },
];

const VERSE_LINES = [
  "We {0} beneath the {1}",
  "Every {2} turns to gold",
  "I hear the {1} calling",
  "And it never lets me go",
];
const CHORUS_LINES = [
  "{3} — we rise tonight",
  "Sing it out, {1}, so bright",
  "Nothing here can hold us down",
  "{1}, we own the light",
];

const STOP_WORDS = new Set([
  "a", "an", "the", "of", "to", "and", "in", "on", "for", "with", "my", "me",
  "i", "you", "at", "it", "is", "that", "this", "be", "so", "we", "as", "by",
]);
const THEME_FALLBACK = ["dream", "night", "fire"];

const DIM_HEADLINE: Record<string, string> = {
  prompt_adherence: "Prompt adherence is the weak point: the song drifts from the requested style or theme.",
  structure: "Song structure is the weak point: sections are unbalanced or the song rambles.",
  mix_quality: "Mix quality is the weak point: the render clips, is muddy or is too quiet.",
  intelligibility: "Lyric intelligibility is the weak point: the vocals are buried in the mix.",
  novelty: "Novelty is the weak point: the output leans on well-worn patterns.",
};

const DIM_ACTIONS: Record<string, string[]> = {
  prompt_adherence: ["Sharpen the style tags and keep the seed fixed.",
    "Add the genre + mood explicitly to the prompt.",
    "Re-run and compare against the plan."],
  structure: ["Follow the section timeline and bar budget.",
    "Cap the agent's verse length; give the chorus room.",
    "Re-plan with an explicit song structure."],
  mix_quality: ["Target a loudness (LUFS) window and avoid clipping.",
    "Separate stems, then master the vocal and backing.",
    "Lower the backing under the vocal."],
  intelligibility: ["Mix the vocal forward over the backing.",
    "Simplify lyric phrasing at the hook.",
    "Re-render with clearer vocal style tags."],
  novelty: ["Vary the seed and blend two style tags.",
    "Dedupe generated takes against known songs.",
    "Encourage a less common instrumentation."],
};

const DIM_EVIDENCE: Record<string, string> = {
  prompt_adherence: "style/theme match below target",
  structure: "section balance below target",
  mix_quality: "mix quality below target",
  intelligibility: "lyric clarity below target",
  novelty: "novelty below target",
};

// --------------------------------------------------------------------------- //
// Small helpers (kept identical to the Python mirror)                          //
// --------------------------------------------------------------------------- //
function r3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function r1(v: number): number {
  return Math.round(v * 10) / 10;
}

function roundInt(v: number): number {
  return Math.round(v);
}

function clamp01(v: number): number {
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function num(v: any, def = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function avg(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

function ts(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}Z`;
}

function cap(s: string): string {
  return s.slice(0, 1).toUpperCase() + s.slice(1);
}

function seed(prompt: string): number {
  return parseInt(createHash("sha256").update(prompt).digest("hex").slice(0, 8), 16);
}

function fmt(tpl: string, vals: string[]): string {
  return tpl.replace(/\{(\d)\}/g, (_m, i) => vals[Number(i)] ?? "");
}

function providerOf(key?: string | null): any {
  for (const p of PROVIDERS) if (p.key === key) return p;
  return PROVIDERS[0];
}

// --------------------------------------------------------------------------- //
// 1. Plan — prompt → structured song                                           //
// --------------------------------------------------------------------------- //
function kwHit(text: string, kw: string): boolean {
  const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![a-z0-9])" + esc + "(?![a-z0-9])").test(text);
}

function pickGenre(prompt: string, style?: string | null): any {
  const text = (prompt || "").toLowerCase();
  if (style) {
    const sk = String(style).trim().toLowerCase().replace(/ /g, "_").replace(/-/g, "_");
    for (const g of GENRES) if (g.key === sk) return g;
    const sl = String(style).trim().toLowerCase();
    for (const g of GENRES) if (g.label.toLowerCase() === sl) return g;
  }
  // Whole-word matching keeps "beat" out of "upbeat"/"beats"; longest match
  // wins so specific genres (e.g. `lo_fi`) beat generic ones (`hip_hop`).
  let best: any = null;
  let bestScore = 0;
  for (const g of GENRES) {
    let score = 0;
    for (const kw of g.keywords) if (kwHit(text, kw) && kw.length > score) score = kw.length;
    if (score > bestScore) {
      bestScore = score;
      best = g;
    }
  }
  if (best) return best;
  return GENRES[0];
}

function pickMoods(prompt: string): string[] {
  const text = (prompt || "").toLowerCase();
  return MOODS.filter((m) => m.words.some((w) => text.includes(w))).map((m) => m.key);
}

function themeWords(prompt: string): string[] {
  const text = (prompt || "").toLowerCase();
  const words = (text.match(/[a-z0-9]+/g) || []).filter((w) => !STOP_WORDS.has(w));
  const theme = words.slice(0, 3);
  for (const fallback of THEME_FALLBACK) {
    if (theme.length >= 3) break;
    theme.push(fallback);
  }
  return theme.slice(0, 3);
}

export function plan(prompt: string, style?: string | null, language?: string | null,
                     durationS?: number | null, backend?: string | null): any {
  prompt = (prompt || "").trim();
  const genre = pickGenre(prompt, style);
  const lang = language && LANGUAGES.includes(language) ? language : "en";
  const prov = providerOf(backend);

  let dur = durationS != null ? num(durationS, DEFAULT_DURATION_S) : DEFAULT_DURATION_S;
  if (dur < DURATION_MIN_S) dur = DURATION_MIN_S;
  if (dur > DURATION_MAX_S) dur = DURATION_MAX_S;
  dur = r1(dur);

  const bpm = genre.bpm;
  const theme = themeWords(prompt);
  const tags = [...genre.tags, ...pickMoods(prompt)];

  const sections = SECTION_PLAN.map((part) => {
    const start = r1(part.start * dur);
    const end = r1(part.end * dur);
    return { name: part.name, label: part.label, start_s: start, end_s: end,
             bars: roundInt(((end - start) * bpm) / 240) };
  });

  const lyrics = sections.map((sec) => {
    let lines: string[];
    if (sec.name === "intro" || sec.name === "outro") {
      lines = ["[instrumental]"];
    } else if (sec.name === "verse") {
      lines = VERSE_LINES.map((ln) => fmt(ln, [theme[0], theme[1], theme[2], cap(theme[1])]));
    } else {
      lines = CHORUS_LINES.map((ln) => fmt(ln, [theme[0], theme[1], theme[2], cap(theme[1])]));
    }
    return { section: sec.label, lines };
  });

  const lyricParts: string[] = [];
  for (const item of lyrics) {
    lyricParts.push(`[${item.section}]`);
    lyricParts.push(...item.lines);
  }
  const lyricsText = lyricParts.join("\n");

  return {
    prompt,
    genre: genre.key,
    genre_label: genre.label,
    language: lang,
    duration_s: dur,
    bpm,
    musical_key: genre.scale,
    style_tags: tags,
    instruments: [...genre.instruments],
    seed: seed(prompt),
    structure: sections.map((s) => s.label).join(" · "),
    sections,
    lyrics,
    lyrics_text: lyricsText,
    backend: prov.key,
  };
}

// --------------------------------------------------------------------------- //
// 2. Evaluate — score a rendered take                                          //
// --------------------------------------------------------------------------- //
export function evaluate(take?: any): any {
  take = take || {};
  const jobId = take.job_id || "music-job";
  const language = take.language || "en";
  const dimsIn = take.dimensions || {};
  const dims: Record<string, number> = {};
  for (const d of DIMENSIONS) dims[d] = r3(clamp01(num(dimsIn[d], 0)));
  const score = r3(Object.values(dims).reduce((a, b) => a + b, 0) / DIMENSIONS.length);
  const th = THRESHOLDS;

  const passed = score >= th.score_low && DIMENSIONS.every((d) => dims[d] >= th[`${d}_low`]);

  let worst = DIMENSIONS[0];
  for (const d of DIMENSIONS) {
    if (dims[d] < dims[worst]) worst = d;
  }
  const failing = dims[worst] < th[`${worst}_low`] || score < th.score_low;
  const evidence: string[] = [];
  if (failing) evidence.push(DIM_EVIDENCE[worst]);
  evidence.push("weakest of five dimensions");

  const meta = DIMENSIONS_META.find((m) => m.key === worst);
  return {
    job_id: jobId,
    language,
    score,
    passed,
    dimensions: dims,
    metrics: { ...(take.metrics || {}) },
    diagnosis: {
      dimension: worst,
      label: meta ? meta.label : worst,
      headline: DIM_HEADLINE[worst],
      evidence,
      actions: [...DIM_ACTIONS[worst]],
      confidence: r3(1 - dims[worst]),
    },
  };
}

// --------------------------------------------------------------------------- //
// 3. Generate — job queue                                                      //
// --------------------------------------------------------------------------- //
export function providerPayload(planObj?: any, provider?: string | null): any {
  planObj = planObj || {};
  const prov = providerOf(provider || planObj.backend);
  const input: any = {
    prompt: (planObj.style_tags || []).join(", "),
    lyrics: planObj.lyrics_text || "",
    duration: planObj.duration_s || 0,
    seed: planObj.seed || 0,
    language: planObj.language || "en",
  };
  if (prov.key === "replicate_yue") input.output_format = "mp3";
  return { provider: prov.key, input };
}

type LoadCacheEntry = { mtime: number; size: number; data: any };
const LOAD_CACHE = new Map<string, LoadCacheEntry>();

function load(path: string = MUSIC_FILE): any {
  const key = resolve(path);
  let st;
  try {
    st = statSync(path);
  } catch {
    LOAD_CACHE.delete(key);
    return { jobs: [] };
  }
  const cached = LOAD_CACHE.get(key);
  if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) return cached.data;
  let data: any;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    data = { jobs: Array.isArray(raw.jobs) ? raw.jobs : [] };
  } catch {
    data = { jobs: [] };
  }
  LOAD_CACHE.set(key, { mtime: st.mtimeMs, size: st.size, data });
  return data;
}

function save(path: string, data: any): void {
  writeFileSync(path, JSON.stringify(data, null, 2), "utf-8");
}

export function loadJobs(path: string = MUSIC_FILE): any[] {
  return load(path).jobs;
}

export function createJob(job: any, path: string = MUSIC_FILE): any {
  const prompt = (job.prompt || "").trim();
  if (!prompt) return { ok: false, error: "a prompt is required" };
  const planObj = plan(prompt, job.style, job.language, job.duration_s, job.backend);
  const payload = providerPayload(planObj, planObj.backend);
  const data = load(path);
  const now = ts();
  const entry = {
    id: `${now}-${data.jobs.length + 1}`,
    created_at: now,
    status: "queued",
    stage: "queued",
    backend: planObj.backend,
    plan: planObj,
    payload,
    audio_url: null,
    history: [{ from: null, to: "queued", at: now }],
  };
  data.jobs.push(entry);
  data.jobs = data.jobs.slice(-MAX_JOBS);
  save(path, data);
  return { ok: true, job: entry };
}

export function advance(jobId: string, payload?: any, path: string = MUSIC_FILE): any {
  payload = payload || {};
  const data = load(path);
  for (const job of data.jobs) {
    if (job.id !== jobId) continue;
    const idx = STAGES.indexOf(job.stage);
    if (idx >= STAGES.length - 1) return { ok: false, error: "job is already ready" };
    const target = payload.to || STAGES[idx + 1];
    if (!STAGES.includes(target)) return { ok: false, error: `unknown stage: ${target}` };
    if (STAGES.indexOf(target) !== idx + 1) return { ok: false, error: "stages advance one step at a time" };
    if (payload.audio_url) job.audio_url = payload.audio_url;
    job.history.push({ from: job.stage, to: target, at: ts() });
    job.stage = target;
    job.status = target;
    save(path, data);
    return { ok: true, job };
  }
  return { ok: false, error: "job not found" };
}

// --------------------------------------------------------------------------- //
// Meta                                                                         //
// --------------------------------------------------------------------------- //
export function meta(): any {
  return {
    genres: GENRES.map((g) => ({ key: g.key, label: g.label, bpm: g.bpm,
                                musical_key: g.scale, tags: g.tags })),
    languages: LANGUAGES_META,
    dimensions: DIMENSIONS_META,
    stages: STAGES,
    thresholds: { ...THRESHOLDS },
    providers: PROVIDERS.map((p) => ({ key: p.key, label: p.label, env: p.env,
                                       base_url: p.base_url, docs: p.docs, note: p.note })),
  };
}
