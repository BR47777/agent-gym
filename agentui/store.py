"""Tenant-scoped record store (append-only JSONL backend).

One storage interface so the backend (JSONL -> PostgreSQL -> pgvector -> object
storage) can change without touching the runtime. Every read and write is scoped
to the tenant of the resolved actor (see `wallet_engine.resolve_actor`), and
callers never pass a tenant — so a feature cannot forget to apply one.

Records live one JSON object per line in `<root>/<tenant>.<collection>.jsonl`.
Writes are appended (O_APPEND + fsync), so concurrent writers never corrupt the
ledger; updates and tombstones are appended as new revisions and folded on read
(last write wins). Records are never persisted with API keys.

The Node twin is `agentui-node/src/store.ts` — keep behaviour in sync.
"""
from __future__ import annotations

import json
import math
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path

COLLECTIONS = ("memory", "agents", "tasks", "audit")
DEFAULT_ROOT = "store"


class StoreError(ValueError):
    """Invalid collection, missing tenant, or a record that does not exist."""


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _r3(value: float) -> float:
    """Round half-up to 3 decimals — mirrors `Math.round(v * 1000) / 1000`."""
    return math.floor(float(value) * 1000 + 0.5) / 1000


def cosine(a: list[float], b: list[float]) -> float:
    """Cosine similarity; 0.0 when either vector is empty or zero-length."""
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0 or nb == 0:
        return 0.0
    return dot / (na * nb)


class Store:
    """A JSONL-backed, tenant-scoped record store."""

    def __init__(self, root: str | Path | None = None, tenant: str | None = None,
                 backend: str = "jsonl", actor_id: str = "anonymous") -> None:
        if backend != "jsonl":
            raise StoreError(f"unsupported backend: {backend}")
        resolved = str(tenant or "").strip()
        if not resolved:
            raise StoreError("tenant is required")
        self.backend = backend
        self.tenant = resolved
        self.actor_id = str(actor_id or "anonymous")
        self.root = Path(root or os.environ.get("AGENT_GYM_STORE_ROOT", DEFAULT_ROOT))
        self.root.mkdir(parents=True, exist_ok=True)

    @classmethod
    def for_actor(cls, actor: dict, root: str | Path | None = None) -> "Store":
        """Build a store scoped to a resolved actor (B-0.2)."""
        actor = actor or {}
        return cls(root=root, tenant=actor.get("tenant"), actor_id=actor.get("actor_id"))

    # -- internals ---------------------------------------------------------- #

    def _check(self, collection: str) -> None:
        if collection not in COLLECTIONS:
            raise StoreError(f"unknown collection: {collection}")

    def _path(self, tenant: str, collection: str) -> Path:
        return self.root / f"{tenant}.{collection}.jsonl"

    def _write(self, collection: str, record: dict) -> None:
        line = json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n"
        with open(self._path(self.tenant, collection), "a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()
            os.fsync(fh.fileno())

    def _rows(self, tenant: str, collection: str) -> list[dict]:
        path = self._path(tenant, collection)
        if not path.exists():
            return []
        rows = []
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return rows

    @staticmethod
    def _fold(rows: list[dict]) -> list[dict]:
        """Collapse revisions to the live records (last write wins, skip tombstones)."""
        live: dict[str, dict] = {}
        order: list[str] = []
        for row in rows:
            rid = row.get("id")
            if rid is None:
                continue
            if rid not in live:
                order.append(rid)
            live[rid] = row
        return [live[rid] for rid in order if not live[rid].get("deleted")]

    def _tenants(self, collection: str) -> list[str]:
        suffix = f".{collection}.jsonl"
        return sorted(p.name[: -len(suffix)] for p in self.root.glob(f"*{suffix}"))

    def _deny(self, collection: str, record_id: str) -> dict:
        now = _now()
        event = {
            "id": uuid.uuid4().hex,
            "kind": "audit_event",
            "decision": "deny",
            "reason": "tenant_isolation",
            "actor_id": self.actor_id,
            "tenant": self.tenant,
            "requested_collection": collection,
            "requested_id": record_id,
            "created_at": now,
            "updated_at": now,
        }
        self._write("audit", event)
        return event

    # -- interface ---------------------------------------------------------- #

    def append(self, collection: str, record: dict) -> dict:
        self._check(collection)
        now = _now()
        rec = dict(record or {})
        rec["id"] = str(rec.get("id") or uuid.uuid4().hex)
        rec["tenant"] = self.tenant
        rec.setdefault("created_at", now)
        rec["updated_at"] = now
        rec.pop("deleted", None)
        self._write(collection, rec)
        return rec

    def read(self, collection: str, record_id: str) -> dict | None:
        self._check(collection)
        wanted = str(record_id)
        for rec in self._fold(self._rows(self.tenant, collection)):
            if rec["id"] == wanted:
                return rec
        for other in self._tenants(collection):
            if other == self.tenant:
                continue
            if any(rec["id"] == wanted for rec in self._fold(self._rows(other, collection))):
                self._deny(collection, wanted)
                return None
        return None

    def list(self, collection: str, *, filters: dict | None = None,
             limit: int | None = None) -> list[dict]:
        self._check(collection)
        rows = self._fold(self._rows(self.tenant, collection))
        if filters:
            rows = [r for r in rows if all(r.get(k) == v for k, v in filters.items())]
        if limit is not None:
            rows = rows[: max(0, int(limit))]
        return rows

    def update(self, collection: str, record_id: str, patch: dict) -> dict:
        self._check(collection)
        current = self.read(collection, record_id)
        if current is None:
            raise StoreError(f"not found: {collection}/{record_id}")
        rec = {**current, **dict(patch or {})}
        rec["id"] = current["id"]
        rec["tenant"] = self.tenant
        rec["created_at"] = current["created_at"]
        rec["updated_at"] = _now()
        rec.pop("deleted", None)
        self._write(collection, rec)
        return rec

    def tombstone(self, collection: str, record_id: str) -> dict:
        self._check(collection)
        current = self.read(collection, record_id)
        if current is None:
            raise StoreError(f"not found: {collection}/{record_id}")
        rec = {**current, "deleted": True, "updated_at": _now()}
        self._write(collection, rec)
        return rec

    def query_vector(self, collection: str, vector: list[float], k: int = 5,
                     filters: dict | None = None) -> list[tuple[dict, float]]:
        """Top-k records by cosine similarity (in-process for the JSONL backend)."""
        scored: list[tuple[dict, float]] = []
        for rec in self.list(collection, filters=filters):
            vec = rec.get("vector")
            if not isinstance(vec, list) or not vec or len(vec) != len(vector):
                continue
            scored.append((rec, _r3(cosine(vector, vec))))
        scored.sort(key=lambda pair: (-pair[1], pair[0]["id"]))
        return scored[: max(0, int(k))]

    def audit_events(self) -> list[dict]:
        """The tenant's own audit trail (folded)."""
        return self.list("audit")
