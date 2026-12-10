/**
 * Tenant isolation enforcement tests (B-0.3, invariant I2).
 *
 * Mirrors the Python suite in `agentui/tests/test_tenant.py`. Two tenants with
 * overlapping ids share a store root; each actor only ever sees its own tenant's
 * records. A cross-tenant read returns "not found" with no existence leak and
 * writes a `decision:"deny"` audit event.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { Store, StoreError } from "../src/store.js";
import { resolveActor } from "../src/wallet_engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "tenant_golden.json"), "utf-8"),
);

function tmpRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "agym-tenant-"));
}

function seed(root: string, tenant: string, actorId: string): Store {
  const actor = resolveActor({ "x-bazai-agent": actorId, "x-bazai-tenant": tenant });
  const store = Store.forActor(actor, root);
  for (const [collection, records] of Object.entries(GOLDEN.tenants[tenant] as Record<string, any[]>)) {
    for (const rec of records) store.append(collection, { ...rec });
  }
  return store;
}

test("tenant: each tenant sees only its own records", () => {
  const root = tmpRoot();
  const acme = seed(root, "acme", "acme-bot");
  const globex = seed(root, "globex", "globex-bot");
  assert.deepEqual(acme.list("memory").map((r) => r.text), ["acme-secret", "acme-extra"]);
  assert.deepEqual(globex.list("memory").map((r) => r.text), ["globex-secret"]);
});

test("tenant: overlapping ids resolve to each tenant's own row", () => {
  const root = tmpRoot();
  const acme = seed(root, "acme", "acme-bot");
  const globex = seed(root, "globex", "globex-bot");
  const shared = GOLDEN.overlap.id;
  assert.equal(acme.read("memory", shared).text, "acme-secret");
  assert.equal(globex.read("memory", shared).text, "globex-secret");
});

test("tenant: a cross-tenant read is not found and is audited", () => {
  const root = tmpRoot();
  seed(root, "acme", "acme-bot");
  const globex = seed(root, "globex", "globex-bot");
  assert.deepEqual(globex.auditEvents(), []); // own seeding is never denied

  assert.equal(globex.read("memory", "acme-only"), null); // no existence leak
  const events = globex.auditEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].decision, GOLDEN.deny.decision);
  assert.equal(events[0].reason, GOLDEN.deny.reason);
  assert.equal(events[0].requested_id, "acme-only");
  assert.equal(events[0].actor_id, "globex-bot");
  assert.equal(events[0].tenant, "globex");
});

test("tenant: an own unique id reads without denial", () => {
  const acme = seed(tmpRoot(), "acme", "acme-bot");
  assert.equal(acme.read("memory", "acme-only").text, "acme-extra");
  assert.deepEqual(acme.auditEvents(), []);
});

test("tenant: the tenant scope covers every collection", () => {
  const root = tmpRoot();
  assert.equal(seed(root, "acme", "acme-bot").list("tasks")[0].status, "open");
  assert.equal(seed(root, "globex", "globex-bot").list("tasks")[0].status, "done");
});

test("tenant: a store cannot be built without a tenant", () => {
  assert.throws(() => Store.forActor({ actor_id: "u1" }, tmpRoot()), StoreError);
});
