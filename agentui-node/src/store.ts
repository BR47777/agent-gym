/**
 * Tenant-scoped record store (append-only JSONL backend) — Node twin of
 * `agentui/store.py`. Keep behaviour in sync.
 *
 * One storage interface so the backend (JSONL -> PostgreSQL -> pgvector -> object
 * storage) can change without touching the runtime. Every read and write is scoped
 * to the tenant of the resolved actor (see `wallet_engine.resolveActor`), and
 * callers never pass a tenant — so a feature cannot forget to apply one.
 *
 * Records live one JSON object per line in `<root>/<tenant>.<collection>.jsonl`.
 * Writes are appended (O_APPEND + fsync), so concurrent writers never corrupt the
 * ledger; updates and tombstones are appended as new revisions and folded on read
 * (last write wins). Records are never persisted with API keys.
 */
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

export const COLLECTIONS = ["memory", "agents", "tasks", "audit"] as const;
export const DEFAULT_ROOT = "store";

/** Invalid collection, missing tenant, or a record that does not exist. */
export class StoreError extends Error {}

/** `2026-01-01T00:00:00Z` — mirrors Python's `strftime("%Y-%m-%dT%H:%M:%SZ")`. */
function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Round half-up to 3 decimals — mirrors Python's `_r3`. */
function r3(value: number): number {
  return Math.floor(Number(value) * 1000 + 0.5) / 1000;
}

/** Canonical JSON with sorted keys, matching `json.dumps(..., sort_keys=True, separators=(",", ":"))`. */
function canonicalJson(value: any): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",") + "}";
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

/** Cosine similarity; 0.0 when either vector is empty, zero-length or mismatched. */
export function cosine(a: number[], b: number[]): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0.0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  const na = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
  const nb = Math.sqrt(b.reduce((s, x) => s + x * x, 0));
  if (na === 0 || nb === 0) return 0.0;
  return dot / (na * nb);
}

/** A JSONL-backed, tenant-scoped record store. */
export class Store {
  backend: string;
  tenant: string;
  actorId: string;
  root: string;

  constructor(opts: { root?: string; tenant?: string; backend?: string; actorId?: string } = {}) {
    const backend = opts.backend ?? "jsonl";
    if (backend !== "jsonl") throw new StoreError(`unsupported backend: ${backend}`);
    const resolved = String(opts.tenant ?? "").trim();
    if (!resolved) throw new StoreError("tenant is required");
    this.backend = backend;
    this.tenant = resolved;
    this.actorId = String(opts.actorId ?? "anonymous");
    this.root = String(opts.root || process.env.AGENT_GYM_STORE_ROOT || DEFAULT_ROOT);
    fs.mkdirSync(this.root, { recursive: true });
  }

  /** Build a store scoped to a resolved actor (B-0.2). */
  static forActor(actor: any, root?: string): Store {
    const a = actor || {};
    return new Store({ root, tenant: a.tenant, actorId: a.actor_id });
  }

  // -- internals ---------------------------------------------------------- //

  private check(collection: string): void {
    if (!(COLLECTIONS as readonly string[]).includes(collection)) {
      throw new StoreError(`unknown collection: ${collection}`);
    }
  }

  private filePath(tenant: string, collection: string): string {
    return path.join(this.root, `${tenant}.${collection}.jsonl`);
  }

  private write(collection: string, record: any): void {
    const line = canonicalJson(record) + "\n";
    const fd = fs.openSync(this.filePath(this.tenant, collection), "a");
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  private rows(tenant: string, collection: string): any[] {
    const p = this.filePath(tenant, collection);
    if (!fs.existsSync(p)) return [];
    const out: any[] = [];
    for (const raw of fs.readFileSync(p, "utf-8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        continue;
      }
    }
    return out;
  }

  /** Collapse revisions to the live records (last write wins, skip tombstones). */
  private static fold(rows: any[]): any[] {
    const live: Record<string, any> = {};
    const order: string[] = [];
    for (const row of rows) {
      const rid = row?.id;
      if (rid === undefined || rid === null) continue;
      if (!(rid in live)) order.push(rid);
      live[rid] = row;
    }
    return order.map((rid) => live[rid]).filter((rec) => !rec.deleted);
  }

  private tenants(collection: string): string[] {
    const suffix = `.${collection}.jsonl`;
    if (!fs.existsSync(this.root)) return [];
    return fs
      .readdirSync(this.root)
      .filter((name) => name.endsWith(suffix))
      .map((name) => name.slice(0, -suffix.length))
      .sort();
  }

  private deny(collection: string, recordId: string): any {
    const ts = now();
    const event = {
      id: crypto.randomUUID().replace(/-/g, ""),
      kind: "audit_event",
      decision: "deny",
      reason: "tenant_isolation",
      actor_id: this.actorId,
      tenant: this.tenant,
      requested_collection: collection,
      requested_id: recordId,
      created_at: ts,
      updated_at: ts,
    };
    this.write("audit", event);
    return event;
  }

  // -- interface ---------------------------------------------------------- //

  append(collection: string, record: any): any {
    this.check(collection);
    const ts = now();
    const rec = { ...(record || {}) };
    rec.id = String(rec.id ?? crypto.randomUUID().replace(/-/g, ""));
    rec.tenant = this.tenant;
    if (!("created_at" in rec)) rec.created_at = ts;
    rec.updated_at = ts;
    delete rec.deleted;
    this.write(collection, rec);
    return rec;
  }

  read(collection: string, recordId: string): any | null {
    this.check(collection);
    const wanted = String(recordId);
    for (const rec of Store.fold(this.rows(this.tenant, collection))) {
      if (rec.id === wanted) return rec;
    }
    for (const other of this.tenants(collection)) {
      if (other === this.tenant) continue;
      if (Store.fold(this.rows(other, collection)).some((rec) => rec.id === wanted)) {
        this.deny(collection, wanted);
        return null;
      }
    }
    return null;
  }

  list(collection: string, opts: { filters?: Record<string, any>; limit?: number } = {}): any[] {
    this.check(collection);
    let rows = Store.fold(this.rows(this.tenant, collection));
    if (opts.filters) {
      const entries = Object.entries(opts.filters);
      rows = rows.filter((r) => entries.every(([k, v]) => r[k] === v));
    }
    if (opts.limit !== undefined && opts.limit !== null) {
      rows = rows.slice(0, Math.max(0, Math.trunc(opts.limit)));
    }
    return rows;
  }

  update(collection: string, recordId: string, patch: any): any {
    this.check(collection);
    const current = this.read(collection, recordId);
    if (current === null) throw new StoreError(`not found: ${collection}/${recordId}`);
    const rec = { ...current, ...(patch || {}) };
    rec.id = current.id;
    rec.tenant = this.tenant;
    rec.created_at = current.created_at;
    rec.updated_at = now();
    delete rec.deleted;
    this.write(collection, rec);
    return rec;
  }

  tombstone(collection: string, recordId: string): any {
    this.check(collection);
    const current = this.read(collection, recordId);
    if (current === null) throw new StoreError(`not found: ${collection}/${recordId}`);
    const rec = { ...current, deleted: true, updated_at: now() };
    this.write(collection, rec);
    return rec;
  }

  /** Top-k records by cosine similarity (in-process for the JSONL backend). */
  queryVector(
    collection: string,
    vector: number[],
    k = 5,
    opts: { filters?: Record<string, any> } = {},
  ): Array<[any, number]> {
    const scored: Array<[any, number]> = [];
    for (const rec of this.list(collection, opts)) {
      const vec = rec.vector;
      if (!Array.isArray(vec) || vec.length === 0 || vec.length !== vector.length) continue;
      scored.push([rec, r3(cosine(vector, vec))]);
    }
    scored.sort((a, b) => (b[1] - a[1]) || (a[0].id < b[0].id ? -1 : a[0].id > b[0].id ? 1 : 0));
    return scored.slice(0, Math.max(0, Math.trunc(k)));
  }

  /** The tenant's own audit trail (folded). */
  auditEvents(): any[] {
    return this.list("audit");
  }
}
