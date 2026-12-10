/**
 * BAZAI VOICE INTELLIGENCE — a small, dependency-free pilot engine for
 * multilingual conversational voice agents (Node runtime).
 *
 * It does four things, matching the Voice Intelligence roadmap (the licensed
 * dataset marketplace is intentionally out of scope until demand is proven):
 *
 *   1. Evaluation  — score a two-speaker conversation on the dimensions the
 *                    article calls out: interruptions, turn-taking, response
 *                    latency, accent robustness and conversational quality.
 *   2. Benchmark   — aggregate evaluations into a per-language scoreboard
 *                    (Telugu / Hindi / Urdu / English), counting code-switching.
 *   3. Consent     — a provenance registry. Every recording must carry explicit,
 *                    documented scopes (recording, transcription, training,
 *                    commercial licensing, voice cloning, retention) before it can
 *                    be captured or used. Permission to record is NOT permission
 *                    to sell or clone.
 *   4. Capture + annotation — two-channel capture sessions and a review pipeline
 *                    (queued → transcribed → diarized → labeled → reviewed →
 *                    approved).
 *
 * Pure functions operate on plain objects so the Python and Node runtimes can be
 * verified against the same golden fixtures (`tests/fixtures/voice_golden.json`).
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, statSync } from "node:fs";

export const VOICE_FILE = process.env.AGENT_GYM_VOICE_FILE || "voice.json";
export const MAX_SESSIONS = 200;

export const LANGUAGES = ["te", "hi", "ur", "en"] as const;
export const LANGUAGES_META = [
  { key: "te", label: "Telugu", script: "Telugu" },
  { key: "hi", label: "Hindi", script: "Devanagari" },
  { key: "ur", label: "Urdu", script: "Arabic (RTL)" },
  { key: "en", label: "English", script: "Latin" },
];

export const DIMENSIONS = [
  "interruption",
  "turn_taking",
  "latency",
  "accent_robustness",
  "conversational_quality",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export const DIMENSIONS_META = [
  {
    key: "interruption",
    label: "Interruption control",
    what_goes_wrong: "Talkers overlap; the agent does not yield on barge-in.",
    provides: "Barge-in policy, overlap detection, VAD tuning.",
  },
  {
    key: "turn_taking",
    label: "Turn-taking",
    what_goes_wrong: "One side dominates; turns are unbalanced.",
    provides: "Turn-length balancing, acknowledgements, turn caps.",
  },
  {
    key: "latency",
    label: "Response latency",
    what_goes_wrong: "The agent is slow to start speaking.",
    provides: "Faster first token, early streaming, pre-warmed context.",
  },
  {
    key: "accent_robustness",
    label: "Accent robustness",
    what_goes_wrong: "ASR confidence drops on the target accent.",
    provides: "Accent fine-tuning, multilingual acoustic layer, re-ask.",
  },
  {
    key: "conversational_quality",
    label: "Conversational quality",
    what_goes_wrong: "The conversation feels unnatural overall.",
    provides: "Prompt tuning, rubric pass, benchmark replay.",
  },
];

export const CONSENT_SCOPES = [
  "recording",
  "transcription",
  "training",
  "commercial_licensing",
  "voice_cloning",
  "retention",
] as const;

export const CONSENT_SCOPES_META = [
  { key: "recording", label: "Record & store the audio", required: true },
  { key: "transcription", label: "Transcribe the speech", required: true },
  { key: "training", label: "Use in AI model training", required: false },
  { key: "commercial_licensing", label: "Commercially license / redistribute", required: false },
  { key: "voice_cloning", label: "Voice cloning (separate opt-in)", required: false },
  { key: "retention", label: "Retention window agreed", required: false },
];

// The dataset marketplace is deferred; these are the stages it would consume.
export const STAGES = ["queued", "transcribed", "diarized", "labeled", "reviewed", "approved"] as const;

export const THRESHOLDS: Record<string, number> = {
  latency_high_ms: 1200.0,
  interruption_rate_high: 0.25,
  turn_balance_low: 0.6,
  accent_robustness_low: 0.7,
  quality_low: 0.7,
  score_low: 0.7,
};

const DIM_HEADLINE: Record<string, string> = {
  interruption: "Interruptions dominate: talkers overlap instead of the agent yielding on barge-in.",
  turn_taking: "Turn-taking is unbalanced: one side dominates the conversation.",
  latency: "Response latency is the weak point: the agent is slow to start speaking.",
  accent_robustness: "Accent robustness is low: speech recognition confidence drops on the target accent.",
  conversational_quality: "Conversational quality is the weakest dimension overall.",
};

const DIM_ACTIONS: Record<string, string[]> = {
  interruption: [
    "Add a barge-in policy: stop, yield, then re-queue the agent turn.",
    "Detect overlap before the agent finishes and shorten the reply.",
    "Tune VAD end-of-turn thresholds for fast talkers.",
  ],
  turn_taking: [
    "Rebalance turn length; avoid agent monologues.",
    "Insert acknowledgements so the user keeps the floor.",
    "Cap the agent's turn duration.",
  ],
  latency: [
    "Trim agent think-time before the first token.",
    "Stream partial speech earlier so the reply starts sooner.",
    "Pre-warm the retrieval/cache used at turn start.",
  ],
  accent_robustness: [
    "Fine-tune ASR on the target accent(s).",
    "Add a Telugu/Hindi/Urdu acoustic layer.",
    "Re-ask when ASR confidence is below the threshold.",
  ],
  conversational_quality: [
    "Tighten the system prompt for natural acknowledgements.",
    "Add an evaluation-rubric pass before replying.",
    "Replay failing conversations against the benchmark.",
  ],
};

const DIM_EVIDENCE: Record<string, string> = {
  interruption: "interruption rate above target",
  turn_taking: "talk-time imbalanced",
  latency: "average response gap above target",
  accent_robustness: "ASR confidence below target",
  conversational_quality: "composite quality below target",
};

// --------------------------------------------------------------------------- //
// Small numeric helpers (kept identical to the Python mirror)                  //
// --------------------------------------------------------------------------- //
/** Round half-up to 3 decimals — matches Python `math.floor(v*1000+0.5)/1000`. */
function r3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Round half-up to 1 decimal — matches Python `math.floor(v*10+0.5)/10`. */
function r1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clamp01(value: number): number {
  if (value < 0.0) return 0.0;
  if (value > 1.0) return 1.0;
  return value;
}

function num(value: unknown, fallback = 0.0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function avg(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0.0;
}

function ts(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}Z`
  );
}

function hash(prev: string, payload: string): string {
  return createHash("sha256").update(`${prev}|${payload}`, "utf-8").digest("hex").slice(0, 16);
}

/** Keep only known scopes, de-duplicated, in canonical order. */
function scopes(values: unknown): string[] {
  const seen = new Set((Array.isArray(values) ? values : []).map((s) => String(s)));
  return CONSENT_SCOPES.filter((s) => seen.has(s));
}

function langLabel(key: string): string {
  return LANGUAGES_META.find((m) => m.key === key)?.label ?? String(key).toUpperCase();
}

// --------------------------------------------------------------------------- //
// 1. Evaluation                                                                //
// --------------------------------------------------------------------------- //
export interface Turn {
  speaker: string;
  channel: unknown;
  start_ms: number;
  end_ms: number;
  text: string;
  lang: unknown;
  asr_confidence: unknown;
}

function turns(conversation: Record<string, unknown>): Turn[] {
  const out: Turn[] = [];
  const list = Array.isArray(conversation.turns) ? (conversation.turns as Record<string, unknown>[]) : [];
  for (const t of list) {
    out.push({
      speaker: String(t.speaker || "user"),
      channel: t.channel ?? null,
      start_ms: num(t.start_ms),
      end_ms: num(t.end_ms),
      text: String(t.text || ""),
      lang: t.lang ?? null,
      asr_confidence: t.asr_confidence ?? null,
    });
  }
  out.sort((a, b) => a.start_ms - b.start_ms);
  return out;
}

export interface Diagnosis {
  dimension: Dimension;
  label: string;
  headline: string;
  evidence: string[];
  actions: string[];
  confidence: number;
}

export interface Evaluation {
  agent_id: string;
  language: string;
  score: number;
  passed: boolean;
  dimensions: Record<string, number>;
  metrics: Record<string, number>;
  diagnosis: Diagnosis;
}

/** Score one conversation across the five voice-agent dimensions. */
export function evaluate(conversation?: Record<string, unknown> | null): Evaluation {
  const conv = conversation || {};
  const agentId = String(conv.agent_id || "voice-agent");
  const language = String(conv.language || "en");
  const list = turns(conv);
  const n = list.length;
  const th = THRESHOLDS;

  let interruptions = 0;
  const gaps: number[] = [];
  const talk: Record<string, number> = {};
  for (let i = 0; i < n; i += 1) {
    const t = list[i];
    talk[t.speaker] = (talk[t.speaker] ?? 0) + Math.max(0.0, t.end_ms - t.start_ms);
    if (i === 0) continue;
    const prev = list[i - 1];
    if (t.speaker !== prev.speaker) {
      if (t.start_ms < prev.end_ms) {
        interruptions += 1;
        gaps.push(0.0);
      } else {
        gaps.push(t.start_ms - prev.end_ms);
      }
    }
  }

  const pairs = Math.max(1, n - 1);
  const interruptionRate = interruptions / pairs;
  const avgGap = avg(gaps);
  const maxGap = gaps.length ? Math.max(...gaps) : 0.0;

  const userMs = talk.user ?? 0.0;
  const agentMs = talk.agent ?? 0.0;
  const totalTalk = userMs + agentMs;
  const balance = totalTalk > 0 ? 1.0 - Math.abs(userMs - agentMs) / totalTalk : 0.0;

  const confs: number[] = [];
  for (const t of list) {
    if (t.speaker === "user" && t.asr_confidence !== null && t.asr_confidence !== undefined) {
      confs.push(num(t.asr_confidence));
    }
  }
  const accent = confs.length ? avg(confs) : 0.9;

  let codeSwitched = 0;
  for (const t of list) {
    if (t.lang && t.lang !== language) codeSwitched += 1;
  }

  const latencyScore = clamp01(1.0 - avgGap / th.latency_high_ms);
  const interruptionScore = clamp01(1.0 - interruptionRate);
  const turnScore = clamp01(balance);
  const accentScore = clamp01(accent);
  const quality = r3(0.3 * latencyScore + 0.3 * interruptionScore + 0.2 * turnScore + 0.2 * accentScore);

  const dims: Record<string, number> = {
    interruption: r3(interruptionScore),
    turn_taking: r3(turnScore),
    latency: r3(latencyScore),
    accent_robustness: r3(accentScore),
    conversational_quality: quality,
  };
  let sum = 0.0;
  for (const d of DIMENSIONS) sum += dims[d];
  const score = r3(sum / DIMENSIONS.length);

  const passed =
    interruptionRate <= th.interruption_rate_high &&
    balance >= th.turn_balance_low &&
    avgGap <= th.latency_high_ms &&
    accent >= th.accent_robustness_low &&
    quality >= th.quality_low;

  let worst: Dimension = DIMENSIONS[0];
  for (const d of DIMENSIONS) {
    if (dims[d] < dims[worst]) worst = d;
  }
  const failing = {
    interruption: interruptionRate > th.interruption_rate_high,
    turn_taking: balance < th.turn_balance_low,
    latency: avgGap > th.latency_high_ms,
    accent_robustness: accent < th.accent_robustness_low,
    conversational_quality: quality < th.quality_low,
  }[worst];
  const evidence: string[] = [];
  if (failing) evidence.push(DIM_EVIDENCE[worst]);
  evidence.push("weakest of five dimensions");

  const metrics: Record<string, number> = {
    turns: n,
    interruptions,
    interruption_rate: r3(interruptionRate),
    avg_response_ms: r1(avgGap),
    max_response_ms: r1(maxGap),
    turn_balance: r3(balance),
    accent_robustness: r3(accent),
    user_talk_ms: r1(userMs),
    agent_talk_ms: r1(agentMs),
    duration_ms: n ? r1(list[n - 1].end_ms - list[0].start_ms) : 0.0,
    code_switched_turns: codeSwitched,
  };

  return {
    agent_id: agentId,
    language,
    score,
    passed,
    dimensions: dims,
    metrics,
    diagnosis: {
      dimension: worst,
      label: DIMENSIONS_META.find((m) => m.key === worst)?.label ?? worst,
      headline: DIM_HEADLINE[worst],
      evidence,
      actions: DIM_ACTIONS[worst].slice(),
      confidence: r3(1.0 - dims[worst]),
    },
  };
}

// --------------------------------------------------------------------------- //
// 2. Benchmark (per-language scoreboard)                                       //
// --------------------------------------------------------------------------- //
export interface BenchmarkRow {
  language: string;
  label: string;
  runs: number;
  avg_score: number;
  pass_rate: number;
  dimensions: Record<string, number>;
  code_switched_turns: number;
}

export interface Benchmark {
  ok: boolean;
  languages: BenchmarkRow[];
  runs: number;
  avg_score: number | null;
  pass_rate: number;
}

/** Aggregate evaluations into a Telugu/Hindi/Urdu/English scoreboard. */
export function benchmark(cases?: Record<string, unknown>[] | null): Benchmark {
  interface Group {
    runs: number;
    scores: number[];
    passed: number;
    dims: Record<string, number[]>;
    code_switched: number;
  }
  const groups = new Map<string, Group>();
  const order: string[] = [];
  for (const c of cases || []) {
    const lang = String(c.language || "en");
    const result = evaluate(c);
    let g = groups.get(lang);
    if (!g) {
      g = { runs: 0, scores: [], passed: 0, dims: {}, code_switched: 0 };
      for (const d of DIMENSIONS) g.dims[d] = [];
      groups.set(lang, g);
      order.push(lang);
    }
    g.runs += 1;
    g.scores.push(result.score);
    if (result.passed) g.passed += 1;
    for (const d of DIMENSIONS) g.dims[d].push(result.dimensions[d]);
    g.code_switched += result.metrics.code_switched_turns;
  }

  const ordered = [
    ...LANGUAGES.filter((l) => groups.has(l)),
    ...order.filter((l) => !(LANGUAGES as readonly string[]).includes(l)),
  ];
  const rows: BenchmarkRow[] = [];
  const allScores: number[] = [];
  let passedTotal = 0;
  for (const lang of ordered) {
    const g = groups.get(lang)!;
    const dims: Record<string, number> = {};
    for (const d of DIMENSIONS) dims[d] = r3(avg(g.dims[d]));
    rows.push({
      language: lang,
      label: langLabel(lang),
      runs: g.runs,
      avg_score: r3(avg(g.scores)),
      pass_rate: r3(g.passed / g.runs),
      dimensions: dims,
      code_switched_turns: g.code_switched,
    });
    allScores.push(...g.scores);
    passedTotal += g.passed;
  }

  const total = rows.reduce((s, r) => s + r.runs, 0);
  return {
    ok: true,
    languages: rows,
    runs: total,
    avg_score: allScores.length ? r3(avg(allScores)) : null,
    pass_rate: total ? r3(passedTotal / total) : 0.0,
  };
}

// --------------------------------------------------------------------------- //
// Store (one JSON file: consents / sessions / tasks)                           //
// --------------------------------------------------------------------------- //
export interface ConsentEntry {
  id: string;
  subject: string;
  scopes: string[];
  granted_at: string;
  status: string;
  expires_at?: unknown;
  retention_days?: unknown;
  purposes: string[];
  prev_hash: string;
  hash: string;
  revoked_at?: string;
  revoke_reason?: string;
}

export interface SessionEntry {
  id: string;
  created_at: string;
  agent_id: string;
  languages: string[];
  participants: { name: string; channel: unknown; consent_id: unknown }[];
  two_channel: boolean;
  utterances: Record<string, unknown>[];
  status: string;
}

export interface TaskEntry {
  id: string;
  created_at: string;
  session_id: unknown;
  language: string;
  stage: string;
  labels: Record<string, unknown>;
  reviewer: unknown;
  history: { from: string; to: string; at: string }[];
}

interface Store {
  consents: ConsentEntry[];
  sessions: SessionEntry[];
  tasks: TaskEntry[];
}

const LOAD_CACHE = new Map<string, { mtimeMs: number; size: number; data: Store }>();

function emptyStore(): Store {
  return { consents: [], sessions: [], tasks: [] };
}

function load(path: string = VOICE_FILE): Store {
  let st;
  try {
    st = statSync(path);
  } catch {
    LOAD_CACHE.delete(path);
    return emptyStore();
  }
  const hit = LOAD_CACHE.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
  let data: Store;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    data = {
      consents: Array.isArray(raw.consents) ? raw.consents : [],
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
      tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    };
  } catch {
    data = emptyStore();
  }
  LOAD_CACHE.set(path, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

function save(path: string, data: Store): void {
  writeFileSync(path, JSON.stringify(data, null, 2), "utf-8");
  LOAD_CACHE.delete(path);
}

export function loadConsents(path: string = VOICE_FILE): ConsentEntry[] {
  return load(path).consents;
}

export function loadSessions(path: string = VOICE_FILE): SessionEntry[] {
  return load(path).sessions;
}

export function loadTasks(path: string = VOICE_FILE): TaskEntry[] {
  return load(path).tasks;
}

// --------------------------------------------------------------------------- //
// 3. Consent / provenance registry                                             //
// --------------------------------------------------------------------------- //
/** Register a consent record; returns the stored entry (hash-chained). */
export function grant(record: Record<string, unknown>, path: string = VOICE_FILE): ConsentEntry {
  const data = load(path);
  const consents = data.consents;
  const prev = consents.length ? consents[consents.length - 1].hash : "genesis";
  const now = ts();
  const subject = String(record.subject || "unknown");
  const scopeList = scopes(record.scopes);
  const entry: ConsentEntry = {
    id: `${now}-${consents.length + 1}`,
    subject,
    scopes: scopeList,
    granted_at: now,
    status: "active",
    expires_at: record.expires_at ?? null,
    retention_days: record.retention_days ?? null,
    purposes: Array.isArray(record.purposes) ? (record.purposes as string[]) : [],
    prev_hash: prev,
    hash: hash(prev, `${subject}|${scopeList.join(",")}|${now}`),
  };
  consents.push(entry);
  data.consents = consents;
  save(path, data);
  return entry;
}

/** Mark a consent record revoked; returns it, or null when unknown. */
export function revoke(consentId: string, reason = "", path: string = VOICE_FILE): ConsentEntry | null {
  const data = load(path);
  for (const entry of data.consents) {
    if (entry.id === consentId) {
      entry.status = "revoked";
      entry.revoked_at = ts();
      entry.revoke_reason = reason || "";
      save(path, data);
      return entry;
    }
  }
  return null;
}

export interface ConsentCheck {
  ok: boolean;
  required: string[];
  covered: string[];
  missing: string[];
  expired: string[];
}

/** Is every required scope covered by an active, unexpired consent? */
export function check(consentIds?: string[] | null, requiredScopes?: string[] | null, path: string = VOICE_FILE): ConsentCheck {
  const data = load(path);
  const byId = new Map(data.consents.map((c) => [c.id, c]));
  const now = ts();
  const covered = new Set<string>();
  const expired: string[] = [];
  for (const cid of consentIds || []) {
    const c = byId.get(cid);
    if (!c || c.status !== "active") continue;
    if (c.expires_at && String(c.expires_at) <= now) {
      expired.push(cid);
      continue;
    }
    for (const s of c.scopes || []) covered.add(s);
  }
  const required = scopes(requiredScopes);
  const missing = required.filter((s) => !covered.has(s));
  return {
    ok: missing.length === 0,
    required,
    covered: CONSENT_SCOPES.filter((s) => covered.has(s)),
    missing,
    expired,
  };
}

export interface Gate {
  allowed: boolean;
  reason: string;
  check: ConsentCheck;
}

/** The capture/use gate: allowed only when consent is satisfied. */
export function gate(consentIds?: string[] | null, requiredScopes?: string[] | null, path: string = VOICE_FILE): Gate {
  const res = check(consentIds, requiredScopes, path);
  const reason = res.ok ? "consent satisfied" : "missing consent scopes: " + res.missing.join(", ");
  return { allowed: res.ok, reason, check: res };
}

// --------------------------------------------------------------------------- //
// 4a. Two-channel capture                                                      //
// --------------------------------------------------------------------------- //
/** Open a two-channel capture session; gated on recording + transcription. */
export function createSession(session: Record<string, unknown>, path: string = VOICE_FILE): Record<string, unknown> {
  const participants = Array.isArray(session.participants) ? (session.participants as Record<string, unknown>[]) : [];
  const cids = participants
    .map((p) => (p.consent_id === null || p.consent_id === undefined ? null : String(p.consent_id)))
    .filter((x): x is string => x !== null);
  const g = gate(cids, ["recording", "transcription"], path);
  if (!g.allowed) return { ok: false, error: g.reason, check: g.check };
  if (participants.length < 2) {
    return { ok: false, error: "two participants are required for a two-channel recording" };
  }

  const data = load(path);
  const now = ts();
  let languages: string[];
  if (Array.isArray(session.languages)) languages = session.languages.map(String);
  else if (session.language) languages = [String(session.language)];
  else languages = ["en"];
  const entry: SessionEntry = {
    id: `${now}-${data.sessions.length + 1}`,
    created_at: now,
    agent_id: String(session.agent_id || "voice-agent"),
    languages,
    participants: participants.map((p, i) => ({
      name: String(p.name || ""),
      channel: p.channel ?? i,
      consent_id: p.consent_id ?? null,
    })),
    two_channel: session.two_channel === undefined ? true : Boolean(session.two_channel),
    utterances: [],
    status: "capturing",
  };
  data.sessions.push(entry);
  data.sessions = data.sessions.slice(-MAX_SESSIONS);
  save(path, data);
  return { ok: true, session: entry };
}

/** Append one timed utterance to a capture session. */
export function addUtterance(sessionId: string, utterance: Record<string, unknown>, path: string = VOICE_FILE): Record<string, unknown> {
  const data = load(path);
  for (const s of data.sessions) {
    if (s.id === sessionId) {
      s.utterances.push({
        channel: utterance.channel ?? 0,
        speaker: String(utterance.speaker || "user"),
        start_ms: num(utterance.start_ms),
        end_ms: num(utterance.end_ms),
        text: String(utterance.text || ""),
        lang: utterance.lang ?? null,
        asr_confidence: utterance.asr_confidence ?? null,
      });
      save(path, data);
      return { ok: true, session: s };
    }
  }
  return { ok: false, error: "session not found" };
}

/** Close a session and emit a conversation ready for `evaluate`. */
export function finalizeSession(sessionId: string, path: string = VOICE_FILE): Record<string, unknown> {
  const data = load(path);
  for (const s of data.sessions) {
    if (s.id !== sessionId) continue;
    const channels = new Set(s.utterances.map((u) => u.channel));
    if (s.two_channel && channels.size < 2) {
      return { ok: false, error: "expected two channels before finalizing" };
    }
    s.status = "captured";
    save(path, data);
    const conversation = {
      agent_id: s.agent_id,
      language: (s.languages.length ? s.languages : ["en"])[0],
      turns: s.utterances,
    };
    return { ok: true, session: s, conversation };
  }
  return { ok: false, error: "session not found" };
}

// --------------------------------------------------------------------------- //
// 4b. Annotation pipeline                                                      //
// --------------------------------------------------------------------------- //
/** Queue an annotation task (transcription / diarization / labels). */
export function createTask(task: Record<string, unknown>, path: string = VOICE_FILE): Record<string, unknown> {
  const data = load(path);
  const now = ts();
  const entry: TaskEntry = {
    id: `${now}-${data.tasks.length + 1}`,
    created_at: now,
    session_id: task.session_id ?? null,
    language: String(task.language || "en"),
    stage: "queued",
    labels: {},
    reviewer: null,
    history: [],
  };
  data.tasks.push(entry);
  save(path, data);
  return { ok: true, task: entry };
}

/** Advance a task one stage (optionally attaching labels / a reviewer). */
export function advance(taskId: string, payload: Record<string, unknown>, path: string = VOICE_FILE): Record<string, unknown> {
  const data = load(path);
  for (const t of data.tasks) {
    if (t.id !== taskId) continue;
    const idx = (STAGES as readonly string[]).indexOf(t.stage);
    if (idx >= STAGES.length - 1) return { ok: false, error: "task is already approved" };
    const target = String(payload.to || STAGES[idx + 1]);
    if (!(STAGES as readonly string[]).includes(target)) return { ok: false, error: `unknown stage: ${target}` };
    if ((STAGES as readonly string[]).indexOf(target) !== idx + 1) {
      return { ok: false, error: "stages advance one step at a time" };
    }
    if (payload.labels && typeof payload.labels === "object") {
      Object.assign(t.labels, payload.labels as Record<string, unknown>);
    }
    if (payload.reviewer) t.reviewer = payload.reviewer;
    t.history.push({ from: t.stage, to: target, at: ts() });
    t.stage = target;
    save(path, data);
    return { ok: true, task: t };
  }
  return { ok: false, error: "task not found" };
}

/** Counts per pipeline stage. */
export function annotationSummary(path: string = VOICE_FILE): Record<string, unknown> {
  const tasks = load(path).tasks;
  const stages: Record<string, number> = {};
  for (const s of STAGES) stages[s] = tasks.filter((t) => t.stage === s).length;
  return { ok: true, stages, total: tasks.length };
}

// --------------------------------------------------------------------------- //
// Meta                                                                         //
// --------------------------------------------------------------------------- //
/** Describe the Voice Intelligence pilot: languages, dimensions, scopes. */
export function meta(): Record<string, unknown> {
  return {
    languages: LANGUAGES_META,
    dimensions: DIMENSIONS_META,
    scopes: CONSENT_SCOPES_META,
    stages: STAGES,
    thresholds: { ...THRESHOLDS },
    marketplace: false,
  };
}
