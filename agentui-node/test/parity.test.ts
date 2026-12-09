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

import { codeEvaluate } from "../src/gym.js";
import { governanceSignals, promotionGate } from "../src/telemetry.js";
import { baselineScore, loadRuns, recentRuns, recordRun } from "../src/run_history.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "golden.json"), "utf-8"),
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
