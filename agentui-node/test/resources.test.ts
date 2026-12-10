/**
 * Tests for the Node resource governor + budget gateway (`src/resource_governor.ts`, B-2.5).
 *
 * Mirrors the Python suite in `agentui/tests/test_resources.py`, asserted against
 * the shared golden fixture `tests/fixtures/governor_golden.json`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  DEFAULT_LIMITS,
  DEGRADE_RATIO,
  GovernorError,
  accrue,
  check,
  estimateCost,
  meta,
  priceFor,
  resolveLimits,
  tighten,
} from "../src/resource_governor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "governor_golden.json"), "utf-8"),
);

// --------------------------------------------------------------------------- //
// Metadata (golden fixture)                                                     //
// --------------------------------------------------------------------------- //
test("governor: metadata matches the golden fixture", () => {
  const m = meta() as Record<string, unknown>;
  assert.deepEqual(m.default_limits, GOLDEN.default_limits);
  assert.equal(m.degrade_ratio, GOLDEN.degrade_ratio);
  assert.deepEqual(m.actions, GOLDEN.actions);
  assert.deepEqual(m.scopes, GOLDEN.scopes);
  assert.deepEqual(m.prices, GOLDEN.prices);
  assert.deepEqual(m.default_price, GOLDEN.default_price);
  assert.equal(DEGRADE_RATIO, GOLDEN.degrade_ratio);
  assert.ok(new GovernorError("x") instanceof Error);
});

// --------------------------------------------------------------------------- //
// Pricing                                                                       //
// --------------------------------------------------------------------------- //
test("governor: priceFor falls back to the default price", () => {
  assert.deepEqual(priceFor("gpt-4o-mini"), GOLDEN.prices["gpt-4o-mini"]);
  assert.deepEqual(priceFor("unknown-model"), GOLDEN.default_price);
  assert.deepEqual(priceFor(null), GOLDEN.default_price);
});

test("governor: estimateCost matches the golden fixture", () => {
  for (const c of GOLDEN.estimate_cases) {
    assert.equal(estimateCost(c.model, c.input_tokens, c.output_tokens), c.cost);
  }
});

// --------------------------------------------------------------------------- //
// Limits: resolve + tighten (an agent can only ever tighten)                    //
// --------------------------------------------------------------------------- //
test("governor: resolveLimits lets later sources win", () => {
  const merged = resolveLimits({ max_tokens: 10000, max_retries: 1 }, { max_tokens: 5000 });
  assert.equal(merged.max_tokens, 5000);
  assert.equal(merged.max_retries, 1);
  assert.equal(merged.max_api_spend_usd, DEFAULT_LIMITS.max_api_spend_usd);
  assert.deepEqual(resolveLimits(null, null), DEFAULT_LIMITS);
});

test("governor: tighten matches the golden fixture", () => {
  for (const c of GOLDEN.tighten_cases) {
    const out = tighten(c.limits, c.requested);
    assert.deepEqual(out.limits, c.effective);
    assert.deepEqual(out.clamped, c.clamped);
  }
});

test("governor: an agent cannot raise platform limits", () => {
  const out = tighten(DEFAULT_LIMITS, { max_tokens: 999999, max_api_spend_usd: 100.0 });
  assert.equal(out.limits.max_tokens, DEFAULT_LIMITS.max_tokens);
  assert.equal(out.limits.max_api_spend_usd, DEFAULT_LIMITS.max_api_spend_usd);
  assert.deepEqual(out.clamped, {
    max_tokens: DEFAULT_LIMITS.max_tokens,
    max_api_spend_usd: DEFAULT_LIMITS.max_api_spend_usd,
  });
});

// --------------------------------------------------------------------------- //
// check: allow / degrade / pause                                                //
// --------------------------------------------------------------------------- //
test("governor: check matches the golden fixture", () => {
  for (const c of GOLDEN.check_cases) {
    const out = check(c.usage, c.limits);
    assert.equal(out.action, c.action);
    assert.deepEqual(out.breaches, c.breaches);
    assert.deepEqual(out.ratios, c.ratios);
    assert.deepEqual(out.remaining, c.remaining);
  }
});

test("governor: check degrades at the threshold then pauses", () => {
  assert.equal(check({ tokens: 0 }, DEFAULT_LIMITS).action, "allow");
  assert.equal(check({ tokens: Math.trunc(DEFAULT_LIMITS.max_tokens * 0.8) }, DEFAULT_LIMITS).action, "degrade");
  const paused = check({ tokens: DEFAULT_LIMITS.max_tokens }, DEFAULT_LIMITS);
  assert.equal(paused.action, "pause");
  assert.equal(paused.breaches[0].limit, "max_tokens");
});

// --------------------------------------------------------------------------- //
// accrue                                                                        //
// --------------------------------------------------------------------------- //
test("governor: accrue matches the golden fixture", () => {
  for (const c of GOLDEN.accrue_cases) {
    assert.deepEqual(accrue(c.usage, c.delta), c.result);
  }
});
