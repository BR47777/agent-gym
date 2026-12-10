/**
 * Tests for the Node Decision Desk (`src/decision_engine.ts`).
 *
 * Mirrors the Python suite in `agentui/tests/test_decision_engine.py`: the typed
 * decision evaluators (choice / predicate / score) and the cost-aware model
 * router. No network calls are made.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  TASK_MODELS,
  classifySupportRequest,
  choose,
  evaluate,
  evaluateCoverage,
  evaluatePredicate,
  estimateCost,
  estimateInputTokens,
  meta,
  pickModel,
  route,
} from "../src/decision_engine.js";

test("account access takes priority over invoice", () => {
  const result: any = classifySupportRequest("I cannot sign in to download the invoice.");
  assert.equal(result.type, "choice");
  assert.equal(result.value, "account_access");
});

test("billing requests route to billing", () => {
  assert.equal((classifySupportRequest("I was charged twice and need a refund.") as any).value, "billing");
});

test("unrecognized requests route to review", () => {
  const result: any = classifySupportRequest("The weather is nice today.");
  assert.equal(result.value, "needs_review");
  assert.equal(result.ambiguous, true);
});

test("choice probabilities are normalised", () => {
  const result: any = classifySupportRequest("I was charged twice and need a refund.");
  const total = Object.values(result.probabilities as Record<string, number>).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 1) < 0.02);
});

test("predicate returns a probability", () => {
  const result: any = evaluatePredicate("Create a replacement key, update services, then revoke the old key.");
  assert.equal(result.type, "predicate");
  assert.ok(result.probability > 0.5);
  assert.ok(result.confidence >= 0 && result.confidence <= 1);
});

test("coverage returns a probability-weighted score", () => {
  const result: any = evaluateCoverage("Create a replacement key, update services, then revoke the old key.");
  assert.equal(result.type, "score");
  assert.ok(result.score >= 0 && result.score <= 2);
  const sum = (result.probabilities as number[]).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-4);
});

test("generic choose picks the matching option", () => {
  const result: any = choose("I want to reset my password", [
    { value: "account", label: "Account", description: "reset password and sign in" },
    { value: "billing", label: "Billing", description: "charges and refunds" },
  ]);
  assert.equal(result.value, "account");
});

test("evaluate dispatches on type", () => {
  assert.equal((evaluate("predicate", "then update") as any).result.type, "predicate");
  assert.equal((evaluate("score", "nothing here") as any).result.type, "score");
  assert.equal((evaluate("choice", "refund please") as any).result.type, "choice");
  assert.throws(() => evaluate("ranking", "x"));
});

test("cost matches example rates", () => {
  assert.ok(Math.abs(estimateCost("gpt-6-luna", 1000, 500) - 0.00035) < 1e-9);
  assert.ok(Math.abs(estimateCost("gpt-6.1-terra", 1000, 500) - 0.0035) < 1e-9);
});

test("selects cheapest allowed model", () => {
  assert.equal(pickModel("summary", 1000), "gpt-6-luna");
  assert.equal(pickModel("reasoning", 1000), "gpt-6.1-terra");
  assert.equal(pickModel("coding", 1000), "gpt-6.1-terra");
});

test("input estimate has a minimum of one", () => {
  assert.equal(estimateInputTokens(""), 1);
  assert.equal(estimateInputTokens("abcdefgh"), 2);
});

test("route reports choice and candidates", () => {
  const result: any = route("summary", "Summarize this incident report.", 300);
  assert.equal(result.model, "gpt-6-luna");
  assert.ok(result.estimated_input_tokens >= 1);
  const models = (result.candidates as Array<{ model: string }>).map((c) => c.model);
  assert.ok(models.includes("gpt-6-luna"));
  assert.equal(result.candidates.length, TASK_MODELS.summary.length);
});

test("rejects unknown task and negative usage", () => {
  assert.throws(() => pickModel("translation", 100));
  assert.throws(() => estimateCost("gpt-6-luna", -1, 0));
  assert.throws(() => route("summary", "   "));
});

test("meta describes the desk", () => {
  const info: any = meta();
  assert.deepEqual([...info.types].sort(), ["choice", "predicate", "score"]);
  assert.ok((info.routes as Array<{ value: string }>).some((r) => r.value === "account_access"));
  assert.ok("gpt-6-luna" in info.models);
});
