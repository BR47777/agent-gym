/**
 * Parity + gate tests for the Nine-Brain Agent Gym (Node runtime).
 *
 * Reads the shared golden fixtures in `tests/fixtures/golden.json` and asserts
 * the Node evaluators / governance logic match them exactly. The Python suite
 * (`agentui/tests/test_parity.py`) reads the same file, so the two runtimes are
 * guarded against drifting apart.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { codeEvaluate, verify, rootCause, compactMemory, MEMORY_WINDOW } from "../src/gym.js";
import { governanceSignals, promotionGate } from "../src/telemetry.js";
import { baselineScore, loadRuns, recentRuns, recordRun, metrics } from "../src/run_history.js";
import { SURFACE_ID, buildRunMessages, buildGovernanceMessages } from "../src/a2ui.js";
import * as integrations from "../src/integrations.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "golden.json"), "utf-8"),
);
const A2UI_GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "a2ui_golden.json"), "utf-8"),
);

for (const c of GOLDEN.code_cases) {
  test(`code_evaluate: ${c.name}`, () => {
    assert.deepEqual(codeEvaluate(c.state), c.expected);
  });
}

for (const c of GOLDEN.governance_cases) {
  test(`governance_signals: ${c.name}`, () => {
    const signals: any = governanceSignals(c.code, c.judge, c.baseline_score);
    for (const [key, value] of Object.entries(c.expected_signals)) {
      assert.deepEqual(signals[key], value, `${key}: ${signals[key]} != ${value}`);
    }
  });

  test(`promotion_gate: ${c.name}`, () => {
    const signals = governanceSignals(c.code, c.judge, c.baseline_score);
    const gate = promotionGate(
      signals.evaluation_score,
      signals.risk_score,
      signals.regression_passed,
      signals.regression_reason,
    );
    assert.equal(gate.decision, c.expected_gate.decision);
    assert.deepEqual(gate.reasons, c.expected_gate.reasons);
  });
}

test("run_history roundtrip", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "agym-")), "runs.json");
  assert.deepEqual(loadRuns(file), []);
  assert.equal(baselineScore(file), null);

  recordRun({ evaluation_score: 0.8, decision: "BLOCK" }, file);
  recordRun({ evaluation_score: 0.95, decision: "PROMOTE" }, file);

  assert.equal(baselineScore(file), 0.95);
  assert.deepEqual(
    recentRuns(10, file).map((r) => r.evaluation_score),
    [0.95, 0.8],
  );
});

test("run_history metrics", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "agym-")), "runs.json");
  assert.deepEqual(metrics(file), { runs: 0, promoted: 0, blocked: 0, avg_score: null, baseline_score: null });

  recordRun({ evaluation_score: 0.8, decision: "BLOCK" }, file);
  recordRun({ evaluation_score: 1.0, decision: "PROMOTE" }, file);

  assert.deepEqual(metrics(file), { runs: 2, promoted: 1, blocked: 1, avg_score: 0.9, baseline_score: 1.0 });
});

test("a2ui: matches the shared golden fixture", () => {
  const messages = buildRunMessages(A2UI_GOLDEN.state, A2UI_GOLDEN.history);
  assert.deepEqual(messages, A2UI_GOLDEN.messages);
});

test("a2ui: governance messages fill the judge + gate cards", () => {
  const messages = buildGovernanceMessages(
    { citation_present: 1.0 },
    { overall: 5, failure_type: "none", reason: "clean" },
    { decision: "PROMOTE", reasons: [] },
  );
  assert.deepEqual(
    messages.map((m: any) => m.updateDataModel.path),
    ["/judgeScoreText", "/judgeReason", "/govDecision", "/govReasons"],
  );
  const byPath: Record<string, any> = {};
  for (const m of messages as any[]) byPath[m.updateDataModel.path] = m.updateDataModel.value;
  assert.equal(byPath["/govReasons"], "No blocking reasons.");
  assert.ok(String(byPath["/govDecision"]).includes("PROMOTE"));
});

test("a2ui: surface id + tree shape", () => {
  const messages = buildRunMessages(
    { goal: "g", status: "passed", execution: { result: "answer" } },
    [],
  );
  const create = messages.find((m: any) => m.createSurface)!.createSurface;
  assert.equal(create.surfaceId, SURFACE_ID);
  const components = messages.find((m: any) => m.updateComponents)!.updateComponents.components;
  const ids = new Set(components.map((c: any) => c.id));
  assert.ok(ids.has("root"));
  const order = components.map((c: any) => c.id);
  assert.equal(order[order.length - 1], "root");
  for (const node of components as any[]) {
    const children = [...(node.children ?? []), ...(node.child ? [node.child] : [])];
    for (const child of children) {
      assert.ok(ids.has(child), `dangling child ref: ${child}`);
      assert.ok(order.indexOf(child) < order.indexOf(node.id), `child ${child} after parent ${node.id}`);
    }
  }
});

// --- integration registry: mirrors the Python loader --------------------------

test("integrations: registry is mirrored byte-for-byte across runtimes", () => {
  const py = readFileSync(path.resolve(__dirname, "..", "..", "agentui", "integrations.json"));
  const node = readFileSync(path.resolve(__dirname, "..", "integrations.json"));
  assert.ok(py.equals(node), "agentui/integrations.json and agentui-node/integrations.json differ");
});

test("integrations: summary shape + per-group counts", () => {
  const s = integrations.summary();
  assert.deepEqual(Object.keys(s).sort(), ["counts", "groups", "providers", "version", "wired"]);
  assert.ok(s.version);
  const keys = s.providers.map((p) => p.key);
  assert.ok(keys.length > 0 && keys.length === new Set(keys).size, "provider keys must be unique");
  for (const g of s.groups) {
    const members = s.providers.filter((p) => p.group === g.key);
    assert.equal(s.counts[g.key], members.length);
  }
});

test("integrations: llm providers resolve to OpenAI-compatible specs", () => {
  for (const p of integrations.llmProviders()) {
    const spec = integrations.resolve(p.key);
    assert.equal(spec.key, p.key);
    assert.equal(spec.openai_compatible, true);
  }
  const fallback = integrations.resolve("totally-unknown");
  assert.equal(fallback.openai_compatible, true);
  assert.equal(fallback.base_url, "");
});

// --- optimization helpers: pre-stop verification / dependency graph / memory --

function cleanState(): any {
  return {
    execution: { result: "A004 is duplicated and A003 has a missing amount." },
    critic: { passed: true, objections: [] },
  };
}

test("verify: passes a grounded run", () => {
  const result = verify(cleanState());
  assert.equal(result.passed, true);
  assert.deepEqual(result.reasons, []);
});

test("verify: flags fabricated ids", () => {
  const state = cleanState();
  state.execution.result = "A004 is duplicated and A999 is suspect.";
  const result = verify(state);
  assert.equal(result.passed, false);
  assert.ok(result.reasons.includes("no_fabricated_ids"));
});

test("verify: flags a missing citation", () => {
  const state = cleanState();
  state.execution.result = "The dataset has duplicate rows and missing values.";
  const result = verify(state);
  assert.equal(result.passed, false);
  assert.ok(result.reasons.includes("citation_present"));
});

test("rootCause: attributes failed checks to owning brains", () => {
  const owners = rootCause({ passed: false, reasons: ["no_fabricated_ids", "result_present"] });
  assert.ok(owners.includes("reasoning_brain") && owners.includes("execution_brain"));
});

test("compactMemory: folds overflow into a digest", () => {
  const state: any = { iteration: 0, critic: { objections: [] }, next_tasks: [], memory: { records: [], digest: "" } };
  for (let i = 0; i < MEMORY_WINDOW + 2; i++) {
    state.iteration = i;
    state.memory = compactMemory(state, 0.5, false);
  }
  assert.equal(state.memory.records.length, MEMORY_WINDOW);
  assert.ok(String(state.memory.digest).includes("r1:failed@0.5"));
});
