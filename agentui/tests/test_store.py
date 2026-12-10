"""Tests for the tenant-scoped record store (`agentui/store.py`).

Covers B-0.1 (append-only JSONL store), B-0.2 (`Store.for_actor`) and B-0.3
(tenant isolation). The Node twin (`agentui-node/test/store.test.ts`) asserts the
same acceptance criteria against the shared golden fixture
`tests/fixtures/store_golden.json`.
"""
import json
import sys
import threading
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import pytest  # noqa: E402
import store as store_mod  # noqa: E402
from store import Store, StoreError, cosine  # noqa: E402

GOLDEN_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "store_golden.json"
with open(GOLDEN_PATH, "r", encoding="utf-8") as fh:
    GOLDEN = json.load(fh)


# --------------------------------------------------------------------------- #
# Construction + guards                                                        #
# --------------------------------------------------------------------------- #
def test_collections_and_root_match_golden():
    assert list(store_mod.COLLECTIONS) == GOLDEN["collections"]
    assert store_mod.DEFAULT_ROOT == GOLDEN["default_root"]


def test_missing_tenant_is_rejected(tmp_path):
    with pytest.raises(StoreError):
        Store(root=tmp_path, tenant="")
    with pytest.raises(StoreError):
        Store(root=tmp_path, tenant="   ")


def test_unknown_backend_is_rejected(tmp_path):
    with pytest.raises(StoreError):
        Store(root=tmp_path, tenant="acme", backend="postgres")


def test_unknown_collection_is_rejected(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    with pytest.raises(StoreError):
        s.append("nope", {"id": "x"})


# --------------------------------------------------------------------------- #
# append / read / list                                                         #
# --------------------------------------------------------------------------- #
def test_append_generates_id_and_stamps_tenant(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    rec = s.append("memory", {"text": "hello"})
    assert rec["id"] and rec["tenant"] == "acme"
    assert rec["created_at"] and rec["updated_at"]
    assert s.read("memory", rec["id"]) == rec


def test_append_preserves_a_caller_supplied_id(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    rec = s.append("memory", {"id": "m1", "text": "hello"})
    assert rec["id"] == "m1"


def test_read_returns_none_for_a_missing_id(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    assert s.read("memory", "does-not-exist") is None


def test_list_scopes_to_the_tenant_of_the_store(tmp_path):
    Store(root=tmp_path, tenant="acme").append("memory", {"id": "m1", "text": "a"})
    other = Store(root=tmp_path, tenant="globex")
    assert other.list("memory") == []


def test_list_filters_and_limits(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    s.append("tasks", {"id": "t1", "status": "open"})
    s.append("tasks", {"id": "t2", "status": "done"})
    s.append("tasks", {"id": "t3", "status": "open"})
    assert [r["id"] for r in s.list("tasks", filters={"status": "open"})] == ["t1", "t3"]
    assert [r["id"] for r in s.list("tasks", limit=2)] == ["t1", "t2"]


def test_fold_last_write_wins_and_skips_tombstones(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    for op in GOLDEN["fold"]["ops"]:
        if op["op"] == "append":
            s.append("memory", {"id": op["id"], "value": op["value"]})
        elif op["op"] == "tombstone":
            s.tombstone("memory", op["id"])
    live = [{"id": r["id"], "value": r["value"]} for r in s.list("memory")]
    assert live == GOLDEN["fold"]["live"]


def test_update_merges_and_bumps_updated_at(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    rec = s.append("agents", {"id": "a1", "name": "old", "role": "critic"})
    updated = s.update("agents", "a1", {"name": "new"})
    assert updated["name"] == "new"
    assert updated["role"] == "critic"
    assert updated["created_at"] == rec["created_at"]


def test_update_missing_record_raises(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    with pytest.raises(StoreError):
        s.update("agents", "ghost", {"name": "x"})


# --------------------------------------------------------------------------- #
# B-0.3 — tenant isolation                                                     #
# --------------------------------------------------------------------------- #
def test_cross_tenant_read_is_denied_and_audited(tmp_path):
    iso = GOLDEN["isolation"]
    b = Store(root=tmp_path, tenant=iso["tenant_b"])
    b.append("memory", dict(iso["record"]))

    a = Store(root=tmp_path, tenant=iso["tenant_a"])
    assert a.read("memory", iso["shared_id"]) is None  # no existence leak
    events = a.audit_events()
    assert len(events) == 1
    assert events[0]["decision"] == "deny"
    assert events[0]["reason"] == "tenant_isolation"
    assert events[0]["requested_id"] == iso["shared_id"]


def test_own_read_is_not_audited(tmp_path):
    s = Store(root=tmp_path, tenant="acme")
    s.append("memory", {"id": "m1", "text": "a"})
    assert s.read("memory", "m1") is not None
    assert s.audit_events() == []


def test_for_actor_scopes_the_store(tmp_path):
    actor = {"actor_id": "u1", "tenant": "acme", "kind": "user"}
    s = Store.for_actor(actor, root=tmp_path)
    assert s.tenant == "acme"
    assert s.actor_id == "u1"


def test_for_actor_without_tenant_is_rejected(tmp_path):
    with pytest.raises(StoreError):
        Store.for_actor({"actor_id": "u1"}, root=tmp_path)


# --------------------------------------------------------------------------- #
# Concurrency (acceptance: two concurrent appends lose no line)                #
# --------------------------------------------------------------------------- #
def test_concurrent_appends_lose_no_lines(tmp_path):
    Store(root=tmp_path, tenant="acme")  # create the root

    def worker(marker: str) -> None:
        st = Store(root=tmp_path, tenant="acme")
        for i in range(25):
            st.append("tasks", {"id": f"t-{marker}-{i}", "n": i})

    threads = [threading.Thread(target=worker, args=(m,)) for m in ("a", "b")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    raw = (tmp_path / "acme.tasks.jsonl").read_text(encoding="utf-8").splitlines()
    assert len([line for line in raw if line.strip()]) == 50
    assert len(Store(root=tmp_path, tenant="acme").list("tasks")) == 50


# --------------------------------------------------------------------------- #
# Vector search                                                                #
# --------------------------------------------------------------------------- #
def test_cosine_matches_golden():
    for case in GOLDEN["cosine"]:
        assert cosine(case["a"], case["b"]) == pytest.approx(case["score"], abs=1e-9)


def test_query_vector_matches_golden(tmp_path):
    qv = GOLDEN["query_vector"]
    s = Store(root=tmp_path, tenant="acme")
    for rec in qv["records"]:
        s.append(qv["collection"], dict(rec))
    hits = s.query_vector(qv["collection"], qv["query"], k=qv["k"])
    got = [{"id": rec["id"], "score": score} for rec, score in hits]
    assert got == qv["expect"]
