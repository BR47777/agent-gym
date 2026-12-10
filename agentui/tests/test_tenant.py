"""Tenant isolation enforcement tests (B-0.3, invariant I2).

Two tenants with overlapping ids share a store root; each actor only ever sees
its own tenant's records. A cross-tenant read returns "not found" with no
existence leak and writes a ``decision:"deny"`` audit event. The Node twin is
`agentui-node/test/tenant.test.ts`, reading the same golden fixture.
"""
import json
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import wallet_engine  # noqa: E402
import pytest  # noqa: E402
from store import Store, StoreError  # noqa: E402

GOLDEN_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "tenant_golden.json"
with open(GOLDEN_PATH, "r", encoding="utf-8") as fh:
    GOLDEN = json.load(fh)

ACME = GOLDEN["tenants"]["acme"]
GLOBEX = GOLDEN["tenants"]["globex"]


def _seed(root, tenant: str, actor_id: str) -> Store:
    actor = wallet_engine.resolve_actor({"X-Bazai-Agent": actor_id, "X-Bazai-Tenant": tenant})
    store = Store.for_actor(actor, root=root)
    for collection, records in GOLDEN["tenants"][tenant].items():
        for rec in records:
            store.append(collection, dict(rec))
    return store


def test_each_tenant_sees_only_its_own_records(tmp_path):
    acme = _seed(tmp_path, "acme", "acme-bot")
    globex = _seed(tmp_path, "globex", "globex-bot")
    assert [r["id"] for r in acme.list("memory")] == [r["id"] for r in ACME["memory"]]
    assert [r["text"] for r in acme.list("memory")] == ["acme-secret", "acme-extra"]
    assert [r["text"] for r in globex.list("memory")] == ["globex-secret"]


def test_overlapping_ids_resolve_to_each_tenants_own_row(tmp_path):
    acme = _seed(tmp_path, "acme", "acme-bot")
    globex = _seed(tmp_path, "globex", "globex-bot")
    shared = GOLDEN["overlap"]["id"]
    assert acme.read("memory", shared)["text"] == "acme-secret"
    assert globex.read("memory", shared)["text"] == "globex-secret"


def test_cross_tenant_read_is_not_found_and_audited(tmp_path):
    _seed(tmp_path, "acme", "acme-bot")
    globex = _seed(tmp_path, "globex", "globex-bot")
    assert globex.audit_events() == []  # own seeding is never denied

    assert globex.read("memory", "acme-only") is None  # no existence leak
    events = globex.audit_events()
    assert len(events) == 1
    assert events[0]["decision"] == GOLDEN["deny"]["decision"]
    assert events[0]["reason"] == GOLDEN["deny"]["reason"]
    assert events[0]["requested_id"] == "acme-only"
    assert events[0]["actor_id"] == "globex-bot"
    assert events[0]["tenant"] == "globex"


def test_own_unique_id_reads_are_not_denied(tmp_path):
    acme = _seed(tmp_path, "acme", "acme-bot")
    assert acme.read("memory", "acme-only")["text"] == "acme-extra"
    assert acme.audit_events() == []


def test_tenant_scope_covers_every_collection(tmp_path):
    acme = _seed(tmp_path, "acme", "acme-bot")
    globex = _seed(tmp_path, "globex", "globex-bot")
    assert acme.list("tasks")[0]["status"] == "open"
    assert globex.list("tasks")[0]["status"] == "done"


def test_a_store_cannot_be_built_without_a_tenant(tmp_path):
    with pytest.raises(StoreError):
        Store.for_actor({"actor_id": "u1"}, root=tmp_path)
