"""Tests for general actor identity (`wallet_engine.resolve_actor`, B-0.2).

Mirrors the Node suite in `agentui-node/test/identity.test.ts`. Covers the three
resolution paths (signed bearer token -> agent headers -> dev-only body actor)
and the tenant requirement.
"""
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import pytest  # noqa: E402
import wallet_engine as we  # noqa: E402


def _token(**claims):
    return we.create_signed_identity_token(subject="acme-bot", claims=claims)


# --------------------------------------------------------------------------- #
# Bearer token                                                                 #
# --------------------------------------------------------------------------- #
def test_token_yields_a_fully_populated_actor():
    token = we.create_signed_identity_token(
        subject="acme-bot",
        claims={"tenant": "acme", "kind": "agent", "owner": "acme-ops", "scope": "memory:read"},
        roles=["worker"],
    )
    actor = we.resolve_actor({"Authorization": f"Bearer {token}"})
    assert actor == {
        "actor_id": "acme-bot",
        "kind": "agent",
        "tenant": "acme",
        "owner": "acme-ops",
        "roles": ["worker"],
        "scopes": ["memory:read"],
    }


def test_token_without_a_tenant_is_rejected():
    token = we.create_signed_identity_token(subject="u1", claims={"kind": "user"})
    with pytest.raises(we.WalletError) as exc:
        we.resolve_actor({"Authorization": f"Bearer {token}"})
    assert exc.value.status == 400


def test_invalid_token_is_rejected():
    with pytest.raises(we.WalletError) as exc:
        we.resolve_actor({"Authorization": "Bearer not-a-real-token"})
    assert exc.value.status == 401


def test_unknown_kind_defaults_to_user():
    token = _token(tenant="acme", kind="robot")
    assert we.resolve_actor({"Authorization": f"Bearer {token}"})["kind"] == "user"


# --------------------------------------------------------------------------- #
# Agent headers                                                                #
# --------------------------------------------------------------------------- #
def test_agent_headers_yield_an_agent_actor():
    actor = we.resolve_actor({
        "X-Bazai-Agent": "retriever",
        "X-Bazai-Tenant": "acme",
        "X-Bazai-Owner": "team-a",
    })
    assert actor == {
        "actor_id": "retriever",
        "kind": "agent",
        "tenant": "acme",
        "owner": "team-a",
        "roles": [],
        "scopes": [],
    }


def test_header_lookup_is_case_insensitive():
    actor = we.resolve_actor({"x-bazai-agent": "retriever", "x-bazai-tenant": "acme"})
    assert actor["tenant"] == "acme"


def test_agent_header_without_a_tenant_is_rejected():
    with pytest.raises(we.WalletError) as exc:
        we.resolve_actor({"X-Bazai-Agent": "retriever"})
    assert exc.value.status == 400


# --------------------------------------------------------------------------- #
# Dev-only body actor + no-credentials                                         #
# --------------------------------------------------------------------------- #
def test_no_credentials_is_rejected():
    with pytest.raises(we.WalletError) as exc:
        we.resolve_actor({})
    assert exc.value.status == 400


def test_body_actor_is_ignored_unless_key_gated(monkeypatch):
    body = {"actor": {"actor_id": "dev", "tenant": "acme", "kind": "user"}}
    monkeypatch.delenv("AGENT_GYM_ALLOW_BODY_ACTOR", raising=False)
    with pytest.raises(we.WalletError):
        we.resolve_actor({}, body)

    monkeypatch.setenv("AGENT_GYM_ALLOW_BODY_ACTOR", "1")
    actor = we.resolve_actor({}, body)
    assert actor["actor_id"] == "dev"
    assert actor["tenant"] == "acme"
