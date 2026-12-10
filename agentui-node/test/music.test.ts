/**
 * Tests for the Node Music Studio engine (`src/music_engine.ts`).
 *
 * Mirrors the Python suite in `agentui/tests/test_music.py`: the deterministic
 * planner, take evaluation, the provider payload builder and the generation job
 * queue. The pure `plan` / `evaluate` / `providerPayload` functions are asserted
 * against the shared golden fixture in `parity.test.ts`, so this module focuses
 * on behaviour over the store.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  STAGES,
  MAX_JOBS,
  plan,
  evaluate,
  providerPayload,
  loadJobs,
  createJob,
  advance,
  meta,
} from "../src/music_engine.js";

function tempFile(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "agym-music-")), "music.json");
}

// --------------------------------------------------------------------------- //
// Planning                                                                     //
// --------------------------------------------------------------------------- //
test("plan detects genre from the prompt", () => {
  const result = plan("a cinematic epic trailer score");
  assert.equal(result.genre, "cinematic");
  assert.equal(result.musical_key, "G minor");
  assert.equal(result.bpm, 96);
  assert.ok(result.style_tags.includes("cinematic"));
});

test("plan style overrides prompt keywords", () => {
  assert.equal(plan("a chill song", "jazz").genre, "jazz");
});

test("plan style accepts a label", () => {
  assert.equal(plan("anything", "Bollywood").genre, "bollywood");
});

test("plan language falls back to english", () => {
  assert.equal(plan("x", null, "te").language, "te");
  assert.equal(plan("x", null, "fr").language, "en");
});

test("plan clamps duration", () => {
  assert.equal(plan("x", null, null, 5).duration_s, 30.0);
  assert.equal(plan("x", null, null, 9999).duration_s, 300.0);
  assert.equal(plan("x").duration_s, 120.0);
});

test("plan seed is stable and prompt specific", () => {
  assert.equal(plan("same").seed, plan("same").seed);
  assert.notEqual(plan("a").seed, plan("b").seed);
});

test("plan section timeline is contiguous", () => {
  const sections = plan("a pop song", null, null, 120).sections;
  assert.deepEqual(sections.map((s: any) => s.label),
    ["intro", "verse 1", "chorus 1", "verse 2", "chorus 2"]);
  assert.equal(sections[0].start_s, 0.0);
  assert.equal(sections[sections.length - 1].end_s, 120.0);
  for (let i = 0; i < sections.length - 1; i++) {
    assert.equal(sections[i].end_s, sections[i + 1].start_s);
  }
});

test("plan lyrics scaffold", () => {
  const result = plan("a pop song about love");
  assert.deepEqual(result.lyrics.map((l: any) => l.section),
    ["intro", "verse 1", "chorus 1", "verse 2", "chorus 2"]);
  assert.deepEqual(result.lyrics[0].lines, ["[instrumental]"]);
  assert.ok(result.lyrics_text.startsWith("[intro]"));
  assert.ok(result.lyrics_text.includes("[chorus 1]"));
});

// --------------------------------------------------------------------------- //
// Evaluation                                                                   //
// --------------------------------------------------------------------------- //
test("evaluate healthy take passes", () => {
  const result = evaluate({ dimensions: {
    prompt_adherence: 0.9, structure: 0.9, mix_quality: 0.9,
    intelligibility: 0.9, novelty: 0.9 } });
  assert.equal(result.passed, true);
  assert.equal(result.score, 0.9);
});

test("evaluate flags the lowest dimension", () => {
  const result = evaluate({ dimensions: {
    prompt_adherence: 0.9, structure: 0.9, mix_quality: 0.9,
    intelligibility: 0.9, novelty: 0.3 } });
  assert.equal(result.passed, false);
  assert.equal(result.diagnosis.dimension, "novelty");
  assert.equal(result.diagnosis.label, "Novelty");
});

test("evaluate empty defaults to zero", () => {
  const result = evaluate({});
  assert.equal(result.score, 0.0);
  assert.equal(result.passed, false);
});

test("evaluate clamps out of range", () => {
  const result = evaluate({ dimensions: { prompt_adherence: 1.4, novelty: -1 } });
  assert.equal(result.dimensions.prompt_adherence, 1.0);
  assert.equal(result.dimensions.novelty, 0.0);
});

// --------------------------------------------------------------------------- //
// Provider payloads                                                            //
// --------------------------------------------------------------------------- //
test("provider payload defaults to runpod", () => {
  const payload = providerPayload(plan("a pop song"));
  assert.equal(payload.provider, "runpod_yue2");
  assert.equal(payload.input.language, "en");
  assert.ok(!("output_format" in payload.input));
});

test("provider payload replicate adds mp3", () => {
  const payload = providerPayload(plan("a pop song"), "replicate_yue");
  assert.equal(payload.provider, "replicate_yue");
  assert.equal(payload.input.output_format, "mp3");
});

// --------------------------------------------------------------------------- //
// Generation queue                                                             //
// --------------------------------------------------------------------------- //
test("create job requires a prompt", () => {
  assert.equal(createJob({ prompt: "  " }, tempFile()).ok, false);
});

test("create job plans and queues", () => {
  const file = tempFile();
  const result = createJob({ prompt: "a lo-fi chill beat", language: "en" }, file);
  assert.equal(result.ok, true);
  const job = result.job;
  assert.equal(job.stage, "queued");
  assert.equal(job.plan.genre, "lo_fi");
  assert.equal(job.payload.provider, "runpod_yue2");
  assert.deepEqual(loadJobs(file), [job]);
});

test("advance one stage at a time", () => {
  const file = tempFile();
  const job = createJob({ prompt: "a pop song" }, file).job;
  assert.equal(advance(job.id, { to: "mixing" }, file).ok, false);
  assert.equal(advance(job.id, undefined, file).job.stage, "generating");
  assert.equal(advance(job.id, {}, file).job.stage, "mixing");
  const ready = advance(job.id, { audio_url: "https://x/a.mp3" }, file);
  assert.equal(ready.job.stage, "ready");
  assert.equal(ready.job.audio_url, "https://x/a.mp3");
  assert.equal(advance(job.id, {}, file).ok, false);
});

test("advance unknown job", () => {
  assert.equal(advance("nope", {}, tempFile()).ok, false);
});

test("create job trims to max", () => {
  const file = tempFile();
  const jobs = Array.from({ length: MAX_JOBS + 5 }, (_, i) => ({ id: `seed-${i}`, stage: "queued" }));
  writeFileSync(file, JSON.stringify({ jobs }), "utf-8");
  createJob({ prompt: "a pop song" }, file);
  assert.equal(loadJobs(file).length, MAX_JOBS);
});

test("meta shape", () => {
  const info = meta();
  assert.deepEqual(info.genres.slice(0, 2).map((g: any) => g.key), ["pop", "rock"]);
  assert.deepEqual(info.providers.map((p: any) => p.key), ["runpod_yue2", "replicate_yue"]);
  assert.deepEqual(info.stages, STAGES);
  assert.equal(info.thresholds.score_low, 0.7);
});
