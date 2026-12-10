/**
 * Tests for the Node Voice Intelligence engine (`src/voice_engine.ts`).
 *
 * Mirrors the Python suite in `agentui/tests/test_voice.py`: evaluation, the
 * multilingual benchmark, the consent/provenance registry, two-channel capture
 * and the annotation pipeline. The pure `evaluate` / `benchmark` / `check`
 * functions are asserted against the shared golden fixture in `parity.test.ts`,
 * so this module focuses on behaviour over the store.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DIMENSIONS,
  LANGUAGES,
  CONSENT_SCOPES,
  STAGES,
  evaluate,
  benchmark,
  grant,
  revoke,
  check,
  gate,
  createSession,
  addUtterance,
  finalizeSession,
  createTask,
  advance,
  annotationSummary,
  meta,
} from "../src/voice_engine.js";

function tempFile(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "agym-voice-")), "voice.json");
}

function conversation(language = "en"): any {
  // A balanced four-turn exchange (matching the healthy English case).
  return {
    agent_id: "voice-agent",
    language,
    turns: [
      { speaker: "user", channel: 0, start_ms: 0, end_ms: 1200, text: "book a table", asr_confidence: 0.95 },
      { speaker: "agent", channel: 1, start_ms: 1350, end_ms: 2600, text: "For how many?", asr_confidence: 0.9 },
      { speaker: "user", channel: 0, start_ms: 2750, end_ms: 3900, text: "Four at eight", asr_confidence: 0.92 },
      { speaker: "agent", channel: 1, start_ms: 4050, end_ms: 5400, text: "Confirmed", asr_confidence: 0.93 },
    ],
  };
}

// --------------------------------------------------------------------------- //
// Evaluation                                                                   //
// --------------------------------------------------------------------------- //
test("evaluate: healthy conversation", () => {
  const result: any = evaluate(conversation());
  assert.equal(result.agent_id, "voice-agent");
  assert.equal(result.language, "en");
  assert.equal(result.passed, true);
  assert.equal(result.score, 0.94);
  assert.equal(result.metrics.turns, 4);
  assert.equal(result.metrics.interruptions, 0);
  assert.deepEqual(Object.keys(result.dimensions).sort(), [...DIMENSIONS].sort());
  assert.equal(result.diagnosis.dimension, "latency");
});

test("evaluate: flags a latency-bound conversation", () => {
  // Agent takes 2 s to start speaking after the user stops (above the 1.2 s target).
  const conv = {
    agent_id: "slow-agent",
    language: "en",
    turns: [
      { speaker: "user", channel: 0, start_ms: 0, end_ms: 1000, text: "book a table", asr_confidence: 0.95 },
      { speaker: "agent", channel: 1, start_ms: 3000, end_ms: 4000, text: "For how many?", asr_confidence: 0.95 },
    ],
  };
  const result: any = evaluate(conv);
  assert.equal(result.passed, false);
  assert.equal(result.diagnosis.dimension, "latency");
  assert.ok(result.diagnosis.evidence.includes("average response gap above target"));
});

test("evaluate: flags an accent-bound conversation", () => {
  const conv = conversation();
  conv.turns[0].asr_confidence = 0.42;
  conv.turns[2].asr_confidence = 0.38;
  const result: any = evaluate(conv);
  assert.equal(result.diagnosis.dimension, "accent_robustness");
  assert.equal(result.metrics.accent_robustness, 0.4);
});

test("evaluate: counts code-switched turns", () => {
  const conv = conversation("te");
  conv.turns[0].lang = "te";
  conv.turns[1].lang = "en";
  conv.turns[2].lang = "te";
  conv.turns[3].lang = "en";
  const result: any = evaluate(conv);
  assert.equal(result.metrics.code_switched_turns, 2);
});

test("evaluate: empty conversation is not a crash", () => {
  const result: any = evaluate({});
  assert.equal(result.metrics.turns, 0);
  assert.equal(result.passed, false);
  assert.equal(result.diagnosis.dimension, "turn_taking");
});

// --------------------------------------------------------------------------- //
// Benchmark (per-language scoreboard)                                          //
// --------------------------------------------------------------------------- //
test("benchmark: groups by language", () => {
  const bench: any = benchmark([conversation("en"), conversation("en"), conversation("te")]);
  assert.equal(bench.ok, true);
  assert.equal(bench.runs, 3);
  const byLang: Record<string, any> = {};
  for (const r of bench.languages) byLang[r.language] = r;
  assert.deepEqual(Object.keys(byLang).sort(), ["en", "te"]);
  assert.equal(byLang["en"].runs, 2);
  assert.equal(byLang["te"].label, "Telugu");
  assert.deepEqual(bench.languages.map((r: any) => r.language), ["te", "en"]); // canonical order
});

test("benchmark: empty input", () => {
  assert.deepEqual(benchmark([]), { ok: true, languages: [], runs: 0, avg_score: null, pass_rate: 0.0 });
});

// --------------------------------------------------------------------------- //
// Consent / provenance registry                                                //
// --------------------------------------------------------------------------- //
test("consent: grant, check, revoke", () => {
  const file = tempFile();
  const entry: any = grant({ subject: "s1", scopes: ["recording", "transcription", "training"] }, file);
  assert.equal(entry.status, "active");
  assert.equal(entry.prev_hash, "genesis");
  assert.deepEqual(entry.scopes, ["recording", "transcription", "training"]);
  assert.ok(entry.hash);

  const ok: any = check([entry.id], ["recording", "transcription", "training"], file);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missing, []);

  const missing: any = check([entry.id], ["recording", "voice_cloning"], file);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ["voice_cloning"]);

  const revoked: any = revoke(entry.id, "withdrawn", file);
  assert.equal(revoked.status, "revoked");
  const after: any = check([entry.id], ["recording"], file);
  assert.equal(after.ok, false);
  assert.deepEqual(after.missing, ["recording"]);
});

test("consent: scopes are canonical and de-duplicated", () => {
  const file = tempFile();
  const entry: any = grant({ subject: "s", scopes: ["training", "recording", "recording", "bogus"] }, file);
  assert.deepEqual(entry.scopes, ["recording", "training"]);
});

test("consent: expired records are excluded", () => {
  const file = tempFile();
  const entry: any = grant({ subject: "s", scopes: ["recording"], expires_at: "2000-01-01T00:00:00Z" }, file);
  const res: any = check([entry.id], ["recording"], file);
  assert.equal(res.ok, false);
  assert.deepEqual(res.expired, [entry.id]);
});

test("consent: records are hash-chained", () => {
  const file = tempFile();
  const first: any = grant({ subject: "a", scopes: ["recording"] }, file);
  const second: any = grant({ subject: "b", scopes: ["recording"] }, file);
  assert.equal(second.prev_hash, first.hash);
});

test("gate: reports the missing scopes when blocked", () => {
  const file = tempFile();
  const g: any = gate([], ["recording", "transcription"], file);
  assert.equal(g.allowed, false);
  assert.equal(g.reason, "missing consent scopes: recording, transcription");
});

// --------------------------------------------------------------------------- //
// Two-channel capture                                                          //
// --------------------------------------------------------------------------- //
function grantPair(file: string): [any, any] {
  const a = grant({ subject: "a", scopes: ["recording", "transcription"] }, file);
  const b = grant({ subject: "b", scopes: ["recording", "transcription"] }, file);
  return [a, b];
}

test("capture: create requires two participants", () => {
  const file = tempFile();
  const [a] = grantPair(file);
  const res: any = createSession({ participants: [{ name: "a", channel: 0, consent_id: a.id }] }, file);
  assert.equal(res.ok, false);
  assert.ok(String(res.error).includes("two participants"));
});

test("capture: create is gated on consent", () => {
  const file = tempFile();
  const res: any = createSession(
    { participants: [{ name: "a", consent_id: "nope" }, { name: "b", consent_id: "nope" }] },
    file,
  );
  assert.equal(res.ok, false);
  assert.ok(String(res.error).includes("recording"));
});

test("capture: finalize emits a conversation", () => {
  const file = tempFile();
  const [a, b] = grantPair(file);
  const created: any = createSession(
    {
      agent_id: "cap-agent",
      language: "te",
      participants: [
        { name: "a", channel: 0, consent_id: a.id },
        { name: "b", channel: 1, consent_id: b.id },
      ],
    },
    file,
  );
  assert.equal(created.ok, true);
  const sid = created.session.id;

  addUtterance(sid, { channel: 0, speaker: "user", start_ms: 0, end_ms: 1200, text: "hi", asr_confidence: 0.9 }, file);
  addUtterance(sid, { channel: 1, speaker: "agent", start_ms: 1350, end_ms: 2600, text: "hello", asr_confidence: 0.9 }, file);
  const fin: any = finalizeSession(sid, file);
  assert.equal(fin.ok, true);
  assert.equal(fin.session.status, "captured");
  assert.equal(fin.conversation.agent_id, "cap-agent");
  assert.equal(fin.conversation.language, "te");
  assert.equal(fin.conversation.turns.length, 2);
});

test("capture: finalize requires two channels", () => {
  const file = tempFile();
  const [a, b] = grantPair(file);
  const sid: string = (createSession(
    {
      participants: [
        { name: "a", channel: 0, consent_id: a.id },
        { name: "b", channel: 1, consent_id: b.id },
      ],
    },
    file,
  ) as any).session.id;
  addUtterance(sid, { channel: 0, speaker: "user", start_ms: 0, end_ms: 500 }, file);
  const res: any = finalizeSession(sid, file);
  assert.equal(res.ok, false);
  assert.ok(String(res.error).includes("two channels"));
});

// --------------------------------------------------------------------------- //
// Annotation pipeline                                                          //
// --------------------------------------------------------------------------- //
test("annotation: advances one step at a time", () => {
  const file = tempFile();
  const task: any = (createTask({ session_id: "s1", language: "te" }, file) as any).task;
  assert.equal(task.stage, "queued");

  const step: any = advance(task.id, { labels: { diarization: "2-speaker" } }, file);
  assert.equal(step.ok, true);
  assert.equal(step.task.stage, "transcribed");
  assert.deepEqual(step.task.labels, { diarization: "2-speaker" });

  const skip: any = advance(task.id, { to: "approved" }, file);
  assert.equal(skip.ok, false);
  assert.ok(String(skip.error).includes("one step"));
});

test("annotation: summary counts per stage", () => {
  const file = tempFile();
  const t1: any = (createTask({ language: "en" }, file) as any).task;
  createTask({ language: "en" }, file);
  advance(t1.id, {}, file);
  const summary: any = annotationSummary(file);
  assert.equal(summary.total, 2);
  assert.equal(summary.stages.queued, 1);
  assert.equal(summary.stages.transcribed, 1);
  assert.equal(summary.stages.approved, 0);
});

// --------------------------------------------------------------------------- //
// Meta                                                                         //
// --------------------------------------------------------------------------- //
test("meta: describes languages, dimensions, scopes and stages", () => {
  const info: any = meta();
  assert.deepEqual(info.languages.map((m: any) => m.key), [...LANGUAGES]);
  assert.deepEqual(info.dimensions.map((d: any) => d.key), [...DIMENSIONS]);
  assert.deepEqual(info.scopes.map((s: any) => s.key), [...CONSENT_SCOPES]);
  assert.deepEqual(info.stages, [...STAGES]);
  assert.equal(info.marketplace, false);
});
