/**
 * Tests for the Node tenant-scoped record store (`src/store.ts`).
 *
 * Mirrors the Python suite in `agentui/tests/test_store.py`: B-0.1 (append-only
 * JSONL store), B-0.2 (`Store.forActor`) and B-0.3 (tenant isolation), asserted
 * against the shared golden fixture `tests/fixtures/store_golden.json`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { COLLECTIONS, DEFAULT_ROOT, Store, StoreError, cosine } from "../src/store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "store_golden.json"), "utf-8"),
);

function tmpRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "agym-store-"));
}

// --------------------------------------------------------------------------- //
// Construction + guards                                                        //
// --------------------------------------------------------------------------- //
test("store: collections and root match the golden fixture", () => {
  assert.deepEqual([...COLLECTIONS], GOLDEN.collections);
  assert.equal(DEFAULT_ROOT, GOLDEN.default_root);
});

test("store: a missing tenant is rejected", () => {
  const root = tmpRoot();
  assert.throws(() => new Store({ root, tenant: "" }), StoreError);
  assert.throws(() => new Store({ root, tenant: "   " }), StoreError);
});

test("store: an unknown backend is rejected", () => {
  assert.throws(() => new Store({ root: tmpRoot(), tenant: "acme", backend: "postgres" }), StoreError);
});

test("store: an unknown collection is rejected", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  assert.throws(() => s.append("nope", { id: "x" }), StoreError);
});

// --------------------------------------------------------------------------- //
// append / read / list                                                         //
// --------------------------------------------------------------------------- //
test("store: append generates an id and stamps the tenant", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  const rec = s.append("memory", { text: "hello" });
  assert.ok(rec.id);
  assert.equal(rec.tenant, "acme");
  assert.ok(rec.created_at && rec.updated_at);
  assert.deepEqual(s.read("memory", rec.id), rec);
});

test("store: append preserves a caller-supplied id", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  assert.equal(s.append("memory", { id: "m1", text: "hello" }).id, "m1");
});

test("store: read returns null for a missing id", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  assert.equal(s.read("memory", "does-not-exist"), null);
});

test("store: list is scoped to the tenant of the store", () => {
  const root = tmpRoot();
  new Store({ root, tenant: "acme" }).append("memory", { id: "m1", text: "a" });
  assert.deepEqual(new Store({ root, tenant: "globex" }).list("memory"), []);
});

test("store: list honours filters and limit", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  s.append("tasks", { id: "t1", status: "open" });
  s.append("tasks", { id: "t2", status: "done" });
  s.append("tasks", { id: "t3", status: "open" });
  assert.deepEqual(
    s.list("tasks", { filters: { status: "open" } }).map((r) => r.id),
    ["t1", "t3"],
  );
  assert.deepEqual(
    s.list("tasks", { limit: 2 }).map((r) => r.id),
    ["t1", "t2"],
  );
});

test("store: fold keeps the last write and skips tombstones", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  for (const op of GOLDEN.fold.ops) {
    if (op.op === "append") s.append("memory", { id: op.id, value: op.value });
    else if (op.op === "tombstone") s.tombstone("memory", op.id);
  }
  const live = s.list("memory").map((r) => ({ id: r.id, value: r.value }));
  assert.deepEqual(live, GOLDEN.fold.live);
});

test("store: update merges and keeps created_at", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  const rec = s.append("agents", { id: "a1", name: "old", role: "critic" });
  const updated = s.update("agents", "a1", { name: "new" });
  assert.equal(updated.name, "new");
  assert.equal(updated.role, "critic");
  assert.equal(updated.created_at, rec.created_at);
});

test("store: update on a missing record throws", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  assert.throws(() => s.update("agents", "ghost", { name: "x" }), StoreError);
});

// --------------------------------------------------------------------------- //
// B-0.3 — tenant isolation                                                     //
// --------------------------------------------------------------------------- //
test("store: a cross-tenant read is denied and audited", () => {
  const root = tmpRoot();
  const iso = GOLDEN.isolation;
  new Store({ root, tenant: iso.tenant_b }).append("memory", { ...iso.record });

  const a = new Store({ root, tenant: iso.tenant_a });
  assert.equal(a.read("memory", iso.shared_id), null); // no existence leak
  const events = a.auditEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].decision, "deny");
  assert.equal(events[0].reason, "tenant_isolation");
  assert.equal(events[0].requested_id, iso.shared_id);
});

test("store: an own read is not audited", () => {
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  s.append("memory", { id: "m1", text: "a" });
  assert.notEqual(s.read("memory", "m1"), null);
  assert.deepEqual(s.auditEvents(), []);
});

test("store: forActor scopes the store", () => {
  const s = Store.forActor({ actor_id: "u1", tenant: "acme", kind: "user" }, tmpRoot());
  assert.equal(s.tenant, "acme");
  assert.equal(s.actorId, "u1");
});

test("store: forActor without a tenant is rejected", () => {
  assert.throws(() => Store.forActor({ actor_id: "u1" }, tmpRoot()), StoreError);
});

// --------------------------------------------------------------------------- //
// Concurrency (acceptance: two concurrent appends lose no line)                //
// --------------------------------------------------------------------------- //
test("store: concurrent appends lose no lines", async () => {
  const root = tmpRoot();
  new Store({ root, tenant: "acme" }); // create the root
  async function worker(marker: string): Promise<void> {
    const st = new Store({ root, tenant: "acme" });
    for (let i = 0; i < 25; i++) {
      st.append("tasks", { id: `t-${marker}-${i}`, n: i });
      await Promise.resolve();
    }
  }
  await Promise.all([worker("a"), worker("b")]);
  const raw = readFileSync(path.join(root, "acme.tasks.jsonl"), "utf-8").split(/\r?\n/);
  assert.equal(raw.filter((l) => l.trim()).length, 50);
  assert.equal(new Store({ root, tenant: "acme" }).list("tasks").length, 50);
});

// --------------------------------------------------------------------------- //
// Vector search                                                                //
// --------------------------------------------------------------------------- //
test("store: cosine matches the golden fixture", () => {
  for (const c of GOLDEN.cosine) {
    assert.ok(Math.abs(cosine(c.a, c.b) - c.score) < 1e-9, `cosine ${JSON.stringify(c)}`);
  }
});

test("store: queryVector matches the golden fixture", () => {
  const qv = GOLDEN.query_vector;
  const s = new Store({ root: tmpRoot(), tenant: "acme" });
  for (const rec of qv.records) s.append(qv.collection, { ...rec });
  const hits = s.queryVector(qv.collection, qv.query, qv.k);
  const got = hits.map(([rec, score]) => ({ id: rec.id, score }));
  assert.equal(got.length, qv.expect.length);
  got.forEach((row, i) => {
    assert.equal(row.id, qv.expect[i].id);
    assert.ok(Math.abs(row.score - qv.expect[i].score) < 1e-9);
  });
});
