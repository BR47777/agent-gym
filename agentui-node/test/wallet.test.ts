/**
 * Tests for the Node Wallet engine (`src/wallet_engine.ts`).
 *
 * Mirrors `agentui/tests/test_wallet_engine.py`: signed identity tokens, the
 * intent compiler, the policy / risk / authorization / verification engines,
 * the evidence hash chain, the approval workflow (roles + separation of duties +
 * server-priced checkouts), the six adversarial scenarios and the audit export.
 * No network or disk access.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_MAX_AMOUNT,
  DEMO_USERS,
  EvidenceLedger,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  WORKFLOW_STEPS,
  WalletError,
  WalletStore,
  assessRisk,
  authorize,
  buildAguiSession,
  buildApprovalCard,
  compileIntent,
  createSignedIdentityToken,
  evaluatePolicy,
  evaluateTransaction,
  getScenario,
  listScenarios,
  login,
  resolveIntent,
  verifySignedIdentityToken,
  verifyTransaction,
} from "../src/wallet_engine.js";

function identity(username: string): any {
  const account = DEMO_USERS[username];
  return { sub: username, roles: [...account.roles], groups: [...account.groups] };
}

// --------------------------------------------------------------------------- //
// Identity tokens                                                              //
// --------------------------------------------------------------------------- //
test("token round trip", () => {
  const token = createSignedIdentityToken({ subject: "shopper", roles: ["shopper"] });
  const payload = verifySignedIdentityToken(token);
  assert.ok(payload);
  assert.equal(payload.sub, "shopper");
  assert.equal(payload.iss, TOKEN_ISSUER);
  assert.equal(payload.aud, TOKEN_AUDIENCE);
  assert.deepEqual(payload.roles, ["shopper"]);
});

test("token rejects tampering and wrong secret", () => {
  const token = createSignedIdentityToken({ subject: "shopper" });
  const [head, payload, sig] = token.split(".");
  const tampered = sig.slice(0, -1) + (sig.endsWith("x") ? "y" : "x");
  assert.equal(verifySignedIdentityToken(`${head}.${payload}.${tampered}`), null);
  assert.equal(verifySignedIdentityToken(token, { secret: "a-different-secret" }), null);
});

test("token rejects expired", () => {
  const token = createSignedIdentityToken({ subject: "shopper", expiresIn: -1 });
  assert.equal(verifySignedIdentityToken(token), null);
});

test("login issues a token and rejects a bad password", () => {
  const out = login("approver", "approver-demo");
  assert.equal(out.token_type, "bearer");
  assert.deepEqual(out.user.roles, ["approver"]);
  assert.equal(verifySignedIdentityToken(out.access_token).sub, "approver");
  assert.throws(() => login("approver", "wrong"), (e: any) => e instanceof WalletError && e.status === 401);
});

// --------------------------------------------------------------------------- //
// Intent compiler                                                              //
// --------------------------------------------------------------------------- //
test("compileIntent infers category and limit", () => {
  const intent = compileIntent("Buy groceries for dinner under ₹4,000", { userId: "shopper" });
  assert.equal(intent.category, "groceries");
  assert.equal(intent.max_amount, 4000.0);
  assert.equal(intent.approval, "required");
  assert.equal(intent.currency, "INR");
});

test("compileIntent without a limit is auto", () => {
  const intent = compileIntent("Buy something nice", { userId: "shopper" });
  assert.equal(intent.max_amount, 0.0);
  assert.equal(intent.approval, "auto");
});

test("resolveIntent normalizes strings and objects", () => {
  assert.equal(resolveIntent("Buy milk under ₹500").max_amount, 500.0);
  const normalized = resolveIntent({ customer_id: "c1", amount: 12.5 });
  assert.equal(normalized.user_id, "c1");
  assert.equal(normalized.max_amount, 12.5);
});

// --------------------------------------------------------------------------- //
// Policy / risk / authorization / verification                                 //
// --------------------------------------------------------------------------- //
test("authorize requires subject and action", () => {
  assert.equal(authorize({ action: "checkout" }).granted, false);
  assert.equal(authorize({ identity: { subject: "u" } }).granted, false);
  assert.equal(authorize({ identity: { subject: "u" }, action: "checkout" }).granted, true);
});

test("authorize blocks over max amount", () => {
  const intent = compileIntent("Buy groceries under ₹4,000");
  const out = authorize({ intent, action: "checkout", amount: 8420.0 });
  assert.equal(out.granted, false);
  assert.match(out.rationale, /exceeds the authorized maximum/);
});

test("evaluatePolicy flags violations", () => {
  const ok = evaluatePolicy({ facts: { customer_id: "u", amount: 100, max_amount: 500 } });
  assert.equal(ok.allowed, true);
  const bad = evaluatePolicy({ facts: { customer_id: "u", amount: 900, max_amount: 500,
    category: "electronics", allowed_categories: ["groceries"] } });
  assert.equal(bad.allowed, false);
  assert.ok(bad.reasons.includes("amount exceeds authorized maximum"));
  assert.ok(bad.reasons.includes("category is not permitted"));
});

test("assessRisk levels", () => {
  assert.equal(assessRisk({ score: 0.1 }).level, "low");
  assert.equal(assessRisk({ score: 0.5 }).level, "medium");
  assert.equal(assessRisk({ score: 0.9 }).level, "high");
  const intent = compileIntent("Buy groceries under ₹1,000");
  const escalated = assessRisk({ intent, amount: 8420.0, merchant: "m", category: "groceries" });
  assert.equal(escalated.level, "high");
  assert.ok(escalated.signals.includes("amount exceeds intent"));
});

test("verifyTransaction validity", () => {
  const intent = compileIntent("Buy groceries under ₹4,000");
  const good = verifyTransaction({ facts: { identity: true, intent: true, authorization: true },
    intent, total: 3180.0, category: "groceries" });
  assert.equal(good.valid, true);
  const bad = verifyTransaction({ facts: { identity: true, intent: true, authorization: true },
    intent, total: 8420.0, category: "groceries" });
  assert.equal(bad.valid, false);
  assert.ok(bad.checks.includes("amount_mismatch"));
});

test("evaluateTransaction end to end", () => {
  const approved = evaluateTransaction({ prompt: "Buy groceries for dinner under ₹4,000",
    userId: "shopper", merchant: "FreshMart", cartTotal: 3180.0 });
  assert.equal(approved.status, "approved");
  const blocked = evaluateTransaction({ prompt: "Buy groceries for dinner under ₹4,000",
    userId: "shopper", merchant: "FreshMart", cartTotal: 8420.0 });
  assert.equal(blocked.status, "blocked");
});

// --------------------------------------------------------------------------- //
// Evidence ledger                                                              //
// --------------------------------------------------------------------------- //
test("EvidenceLedger links hashes", () => {
  const ledger = new EvidenceLedger();
  const first = ledger.append({ kind: "intent.created", content: { a: 1 } });
  const second = ledger.append({ kind: "policy.evaluated", content: { b: 2 } });
  assert.equal(first.previous_hash, null);
  assert.equal(second.previous_hash, first.hash_value);
  assert.equal(ledger.latest().kind, "policy.evaluated");
});

// --------------------------------------------------------------------------- //
// Scenarios + approval cards                                                   //
// --------------------------------------------------------------------------- //
test("scenario library", () => {
  const scenarios = listScenarios();
  assert.equal(scenarios.length, 6);
  const ids = new Set(scenarios.map((s) => s.id));
  assert.deepEqual([...ids].sort(), ["fake_agent", "merchant_mismatch", "price_manipulation",
    "prompt_injection", "replay_attack", "safe"].sort());
  for (const s of scenarios) assert.ok(["approved", "blocked"].includes(s.expected_status));
  assert.equal(getScenario("safe").risk_level, "low");
  assert.equal(getScenario("nope"), null);
});

test("buildApprovalCard and session", () => {
  const scenario = getScenario("safe");
  const checkout = { checkout_id: "co-1", merchant: "FreshMart", currency: "INR",
    subtotal: 3180.0, items: [{ product_name: "box", quantity: 1 }] };
  const card = buildApprovalCard({ approvalId: "ap-1", scenario, checkout,
    status: "pending_review", requester: "shopper", approvalGroup: "standard_approvers" });
  assert.equal(card.total, 3180.0);
  assert.equal(card.risk_level, "low");
  assert.equal(card.expected_status, "approved");
  const session = buildAguiSession({ approvalId: "ap-1", scenarioId: "safe" });
  assert.deepEqual(session.workflow_steps, WORKFLOW_STEPS);
  assert.deepEqual(session.events.map((e: any) => e.type), ["agent.analysis", "mesh.authorization"]);
});

// --------------------------------------------------------------------------- //
// Store: checkouts, approvals, evidence, audit                                 //
// --------------------------------------------------------------------------- //
test("createCheckout is server-priced", () => {
  const store = new WalletStore();
  const checkout = store.createCheckout({ userId: "shopper", merchantId: "freshmart",
    items: [{ product_id: "freshmart-grocery-box", quantity: 2 }] });
  assert.equal(checkout.subtotal, 6360.0);
  assert.equal(checkout.currency, "INR");
  assert.throws(() => store.createCheckout({ userId: "shopper", merchantId: "nope",
    items: [{ product_id: "freshmart-grocery-box", quantity: 1 }] }),
    (e: any) => e instanceof WalletError && e.status === 404);
});

test("createApproval requires the shopper role", () => {
  const store = new WalletStore();
  assert.throws(() => store.createApproval(identity("auditor"), { scenario_id: "safe" }),
    (e: any) => e instanceof WalletError && e.status === 403);
  const out = store.createApproval(identity("shopper"), { scenario_id: "safe" });
  assert.equal(out.status, "pending_review");
  assert.equal(out.approval_group, "standard_approvers");
  assert.equal(out.decision, "approved");
  assert.equal(out.card.expected_status, "approved");
});

test("approval separation of duties and group membership", () => {
  const store = new WalletStore();
  const created = store.createApproval(identity("shopper"), { scenario_id: "safe" });
  const approvalId = created.approval_id;
  assert.throws(() => store.decideApproval(approvalId, identity("shopper"), true),
    (e: any) => e instanceof WalletError && e.status === 403);
  const attack = store.createApproval(identity("shopper"), { scenario_id: "price_manipulation" });
  assert.equal(attack.decision, "blocked");
  assert.equal(attack.approval_group, "security_reviewers");
  assert.throws(() => store.decideApproval(attack.approval_id, identity("security-reviewer"), true),
    (e: any) => e instanceof WalletError && e.status === 409);
  assert.throws(() => store.decideApproval(attack.approval_id, identity("approver"), false),
    (e: any) => e instanceof WalletError && e.status === 403);
});

test("approval decision and evidence chain", () => {
  const store = new WalletStore();
  const created = store.createApproval(identity("shopper"), { scenario_id: "safe" });
  const approvalId = created.approval_id;
  const decision = store.decideApproval(approvalId, identity("approver"), true);
  assert.equal(decision.status, "approved");
  assert.ok(decision.record.checkout_id in store.checkouts);
  const event = store.getEvidence(approvalId, identity("shopper"));
  assert.ok(event.chain_length >= 8);
  assert.equal(event.authorization_bypasses, 0);
  const chain = event.chain;
  assert.equal(chain[0].previous_hash, null);
  for (let i = 1; i < chain.length; i++) assert.equal(chain[i].previous_hash, chain[i - 1].event_hash);
});

test("audit export requires the auditor role", () => {
  const store = new WalletStore();
  store.audit("shopper", "checkout.created", "co-1", { total: 3180.0 });
  assert.throws(() => store.exportAudit(identity("shopper"), "json"),
    (e: any) => e instanceof WalletError && e.status === 403);
  const [body, media, filename] = store.exportAudit(identity("auditor"), "json");
  assert.equal(media, "application/json");
  assert.equal(filename, "audit-events.json");
  assert.equal(JSON.parse(body).events[0].event_type, "checkout.created");
  const [csvBody, csvMedia, csvName] = store.exportAudit(identity("admin"), "csv");
  assert.equal(csvMedia, "text/csv");
  assert.equal(csvName, "audit-events.csv");
  assert.ok(csvBody.includes("event_type"));
});

test("listApprovals is scoped to the caller's groups", () => {
  const store = new WalletStore();
  store.createApproval(identity("shopper"), { scenario_id: "safe" });
  store.createApproval(identity("shopper"), { scenario_id: "price_manipulation" });
  assert.equal(store.listApprovals(identity("approver")).approvals.length, 1);
  assert.equal(store.listApprovals(identity("security-reviewer")).approvals.length, 2);
  assert.throws(() => store.listApprovals(identity("shopper")), (e: any) => e instanceof WalletError);
});

test("DEFAULT_MAX_AMOUNT is exported", () => {
  assert.equal(DEFAULT_MAX_AMOUNT, 4000.0);
});
