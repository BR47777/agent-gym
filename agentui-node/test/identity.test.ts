/**
 * Tests for general actor identity (`wallet_engine.resolveActor`, B-0.2).
 *
 * Mirrors the Python suite in `agentui/tests/test_identity.py`. Covers the three
 * resolution paths (signed bearer token -> agent headers -> dev-only body actor)
 * and the tenant requirement.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createSignedIdentityToken,
  resolveActor,
  WalletError,
} from "../src/wallet_engine.js";

// --------------------------------------------------------------------------- //
// Bearer token                                                                 //
// --------------------------------------------------------------------------- //
test("identity: a token yields a fully-populated actor", () => {
  const token = createSignedIdentityToken({
    subject: "acme-bot",
    claims: { tenant: "acme", kind: "agent", owner: "acme-ops", scope: "memory:read" },
    roles: ["worker"],
  });
  assert.deepEqual(resolveActor({ Authorization: `Bearer ${token}` }), {
    actor_id: "acme-bot",
    kind: "agent",
    tenant: "acme",
    owner: "acme-ops",
    roles: ["worker"],
    scopes: ["memory:read"],
  });
});

test("identity: a token without a tenant is rejected with 400", () => {
  const token = createSignedIdentityToken({ subject: "u1", claims: { kind: "user" } });
  assert.throws(() => resolveActor({ Authorization: `Bearer ${token}` }), (e: any) => e instanceof WalletError && e.status === 400);
});

test("identity: an invalid token is rejected with 401", () => {
  assert.throws(() => resolveActor({ Authorization: "Bearer not-a-real-token" }), (e: any) => e instanceof WalletError && e.status === 401);
});

test("identity: an unknown kind defaults to user", () => {
  const token = createSignedIdentityToken({ subject: "acme-bot", claims: { tenant: "acme", kind: "robot" } });
  assert.equal(resolveActor({ Authorization: `Bearer ${token}` }).kind, "user");
});

// --------------------------------------------------------------------------- //
// Agent headers                                                                //
// --------------------------------------------------------------------------- //
test("identity: agent headers yield an agent actor", () => {
  const actor = resolveActor({
    "x-bazai-agent": "retriever",
    "x-bazai-tenant": "acme",
    "x-bazai-owner": "team-a",
  });
  assert.deepEqual(actor, {
    actor_id: "retriever",
    kind: "agent",
    tenant: "acme",
    owner: "team-a",
    roles: [],
    scopes: [],
  });
});

test("identity: header lookup is case-insensitive", () => {
  const actor = resolveActor({ "X-Bazai-Agent": "retriever", "X-Bazai-Tenant": "acme" });
  assert.equal(actor.tenant, "acme");
});

test("identity: an agent header without a tenant is rejected with 400", () => {
  assert.throws(() => resolveActor({ "x-bazai-agent": "retriever" }), (e: any) => e instanceof WalletError && e.status === 400);
});

// --------------------------------------------------------------------------- //
// Dev-only body actor + no-credentials                                         //
// --------------------------------------------------------------------------- //
test("identity: no credentials is rejected with 400", () => {
  assert.throws(() => resolveActor({}), (e: any) => e instanceof WalletError && e.status === 400);
});

test("identity: the body actor is ignored unless key-gated", () => {
  const body = { actor: { actor_id: "dev", tenant: "acme", kind: "user" } };
  const saved = process.env.AGENT_GYM_ALLOW_BODY_ACTOR;
  try {
    delete process.env.AGENT_GYM_ALLOW_BODY_ACTOR;
    assert.throws(() => resolveActor({}, body), WalletError);

    process.env.AGENT_GYM_ALLOW_BODY_ACTOR = "1";
    const actor = resolveActor({}, body);
    assert.equal(actor.actor_id, "dev");
    assert.equal(actor.tenant, "acme");
  } finally {
    if (saved === undefined) delete process.env.AGENT_GYM_ALLOW_BODY_ACTOR;
    else process.env.AGENT_GYM_ALLOW_BODY_ACTOR = saved;
  }
});
