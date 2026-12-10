/**
 * Tests for the Node AI Systems Observability engine (`src/telemetry_engine.ts`).
 *
 * Mirrors the Python suite in `agentui/tests/test_telemetry.py`: the observation
 * store, the run -> observation bridge, per-agent aggregation and the actionable
 * bottleneck view. The pure four-bound classifier is asserted against the shared
 * golden fixture in `parity.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BOUNDS,
  MAX_OBSERVATIONS,
  agentSummary,
  bottlenecks,
  loadObservations,
  meta,
  metricsFromObservation,
  observationFromRun,
  record,
} from "../src/telemetry_engine.js";

function tempFile(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "agym-tel-")), "telemetry.json");
}

test("load: missing file returns empty", () => {
  assert.deepEqual(loadObservations(path.join(tmpdir(), `nope-${Date.now()}.json`)), []);
});

test("load: corrupt file returns empty", () => {
  const file = tempFile();
  writeFileSync(file, "{ not json", "utf-8");
  assert.deepEqual(loadObservations(file), []);
});

test("record: appends and stamps id + ts", () => {
  const file = tempFile();
  const entry = record({ agent_id: "a", task_success: true }, file);
  assert.ok(entry.id && entry.ts);
  const stored = loadObservations(file);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].agent_id, "a");
});

test("record: trims the store to MAX_OBSERVATIONS", () => {
  const file = tempFile();
  const seed: any[] = [];
  for (let i = 0; i < MAX_OBSERVATIONS; i++) seed.push({ agent_id: `seed${i}` });
  writeFileSync(file, JSON.stringify(seed), "utf-8");

  record({ agent_id: "newest" }, file);
  const stored = loadObservations(file);
  assert.equal(stored.length, MAX_OBSERVATIONS);
  assert.equal(stored[0].agent_id, "seed1");
  assert.equal(stored[stored.length - 1].agent_id, "newest");
});

test("observationFromRun: fills defaults", () => {
  const obs = observationFromRun({ runtime: "node", evaluation_score: 0.9 });
  assert.equal(obs.agent_id, "nine-brain-agent-gym");
  assert.equal(obs.task_success, false);
  assert.equal(obs.failure_type, "none");
  assert.equal(obs.source, "run");
});

test("metricsFromObservation: single-run view", () => {
  const m: any = metricsFromObservation({ agent_id: "a", task_success: true, evaluation_score: 0.8 });
  assert.equal(m.runs, 1);
  assert.equal(m.success_rate, 1.0);
  assert.equal(m.eval_score, 0.8);
  assert.equal(m.latency_ms, 0.0);
});

test("agentSummary: groups by agent and diagnoses", () => {
  const file = tempFile();
  record({ agent_id: "a", task_success: true, evaluation_score: 0.95 }, file);
  record({ agent_id: "a", task_success: true, evaluation_score: 0.85 }, file);
  record({ agent_id: "b", task_success: false, evaluation_score: 0.2 }, file);

  const rows = agentSummary(file);
  const byId: Record<string, any> = {};
  for (const r of rows) byId[r.agent_id] = r;
  assert.deepEqual(Object.keys(byId).sort(), ["a", "b"]);
  assert.equal(byId["a"].runs, 2);
  assert.equal(byId["a"].success_rate, 1.0);
  assert.equal(byId["a"].diagnosis.bound, "none");
  assert.equal(byId["b"].diagnosis.bound, "intelligence");
});

test("bottlenecks: counts each diagnosed bound", () => {
  const file = tempFile();
  record({ agent_id: "a", tokens_per_task: 16000 }, file);
  record({ agent_id: "b", queue_depth: 9 }, file);

  const view = bottlenecks(file);
  assert.equal(view.total_runs, 2);
  assert.equal(view.counts.efficiency, 1);
  assert.equal(view.counts.throughput, 1);
  assert.equal(view.agents.length, 2);
  assert.deepEqual(view.bounds.map((m) => m.key), [...BOUNDS]);
});

test("meta: describes the four bounds and thresholds", () => {
  const info: any = meta();
  assert.deepEqual(info.bounds.map((m: any) => m.key), [...BOUNDS]);
  assert.equal(info.retrieval_latency_share, 0.5);
  assert.ok("success_low" in info.thresholds);
});
