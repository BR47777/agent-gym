"""Tests for the BAZAI Wallet trust engine (`agentui/wallet_engine.py`).

Covers the signed identity tokens, the intent compiler, the policy / risk /
authorization / verification engines, the evidence hash chain, the approval
workflow (roles + separation of duties + server-priced checkouts), the six
adversarial scenarios and the audit export. No network or disk access.
"""
import json
import sys
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import wallet_engine as we  # noqa: E402


def _identity(username: str) -> dict:
    account = we.DEMO_USERS[username]
    return {"sub": username, "roles": list(account["roles"]), "groups": list(account["groups"])}


# --------------------------------------------------------------------------- #
# Identity tokens                                                              #
# --------------------------------------------------------------------------- #
def test_token_round_trip():
    token = we.create_signed_identity_token(subject="shopper", roles=["shopper"])
    payload = we.verify_signed_identity_token(token)
    assert payload is not None
    assert payload["sub"] == "shopper"
    assert payload["iss"] == we.TOKEN_ISSUER
    assert payload["aud"] == we.TOKEN_AUDIENCE
    assert payload["roles"] == ["shopper"]


def test_token_rejects_tampering_and_wrong_secret():
    token = we.create_signed_identity_token(subject="shopper")
    head, payload, sig = token.split(".")
    tampered = sig[:-1] + ("y" if sig[-1] == "x" else "x")
    assert we.verify_signed_identity_token(f"{head}.{payload}.{tampered}") is None
    assert we.verify_signed_identity_token(token, secret="a-different-secret") is None


def test_token_rejects_expired():
    token = we.create_signed_identity_token(subject="shopper", expires_in=-1)
    assert we.verify_signed_identity_token(token) is None


def test_login_issues_token_and_rejects_bad_password():
    out = we.login("approver", "approver-demo")
    assert out["token_type"] == "bearer"
    assert out["user"]["roles"] == ["approver"]
    assert we.verify_signed_identity_token(out["access_token"])["sub"] == "approver"
    with pytest.raises(we.WalletError) as err:
        we.login("approver", "wrong")
    assert err.value.status == 401


# --------------------------------------------------------------------------- #
# Intent compiler                                                              #
# --------------------------------------------------------------------------- #
def test_compile_intent_infers_category_and_limit():
    intent = we.compile_intent("Buy groceries for dinner under ₹4,000", user_id="shopper")
    assert intent["category"] == "groceries"
    assert intent["max_amount"] == 4000.0
    assert intent["approval"] == "required"
    assert intent["currency"] == "INR"


def test_compile_intent_without_limit_is_auto():
    intent = we.compile_intent("Buy something nice", user_id="shopper")
    assert intent["max_amount"] == 0.0
    assert intent["approval"] == "auto"


def test_resolve_intent_normalizes_strings_and_dicts():
    assert we.resolve_intent("Buy milk under ₹500")["max_amount"] == 500.0
    normalized = we.resolve_intent({"customer_id": "c1", "amount": 12.5})
    assert normalized["user_id"] == "c1"
    assert normalized["max_amount"] == 12.5


# --------------------------------------------------------------------------- #
# Policy / risk / authorization / verification                                 #
# --------------------------------------------------------------------------- #
def test_authorize_requires_subject_and_action():
    assert we.authorize(action="checkout")["granted"] is False
    assert we.authorize(identity={"subject": "u"})["granted"] is False
    assert we.authorize(identity={"subject": "u"}, action="checkout")["granted"] is True


def test_authorize_blocks_over_max_amount():
    intent = we.compile_intent("Buy groceries under ₹4,000")
    out = we.authorize(intent=intent, action="checkout", amount=8420.0)
    assert out["granted"] is False
    assert "exceeds the authorized maximum" in out["rationale"]


def test_evaluate_policy_flags_violations():
    ok = we.evaluate_policy(facts={"customer_id": "u", "amount": 100, "max_amount": 500})
    assert ok["allowed"] is True
    bad = we.evaluate_policy(facts={"customer_id": "u", "amount": 900, "max_amount": 500,
                                    "category": "electronics", "allowed_categories": ["groceries"]})
    assert bad["allowed"] is False
    assert "amount exceeds authorized maximum" in bad["reasons"]
    assert "category is not permitted" in bad["reasons"]


def test_assess_risk_levels():
    assert we.assess_risk(score=0.1)["level"] == "low"
    assert we.assess_risk(score=0.5)["level"] == "medium"
    assert we.assess_risk(score=0.9)["level"] == "high"
    # Signals derived from the intent escalate the score.
    intent = we.compile_intent("Buy groceries under ₹1,000")
    escalated = we.assess_risk(intent=intent, amount=8420.0, merchant="m", category="groceries")
    assert escalated["level"] == "high"
    assert "amount exceeds intent" in escalated["signals"]


def test_verify_transaction_validity():
    intent = we.compile_intent("Buy groceries under ₹4,000")
    good = we.verify_transaction(facts={"identity": True, "intent": True, "authorization": True},
                                 intent=intent, total=3180.0, category="groceries")
    assert good["valid"] is True
    bad = we.verify_transaction(facts={"identity": True, "intent": True, "authorization": True},
                                intent=intent, total=8420.0, category="groceries")
    assert bad["valid"] is False
    assert "amount_mismatch" in bad["checks"]


def test_evaluate_transaction_end_to_end():
    approved = we.evaluate_transaction(prompt="Buy groceries for dinner under ₹4,000",
                                       user_id="shopper", merchant="FreshMart", cart_total=3180.0)
    assert approved["status"] == "approved"
    blocked = we.evaluate_transaction(prompt="Buy groceries for dinner under ₹4,000",
                                      user_id="shopper", merchant="FreshMart", cart_total=8420.0)
    assert blocked["status"] == "blocked"


# --------------------------------------------------------------------------- #
# Evidence ledger                                                              #
# --------------------------------------------------------------------------- #
def test_evidence_ledger_links_hashes():
    ledger = we.EvidenceLedger()
    first = ledger.append(kind="intent.created", content={"a": 1})
    second = ledger.append(kind="policy.evaluated", content={"b": 2})
    assert first["previous_hash"] is None
    assert second["previous_hash"] == first["hash_value"]
    assert ledger.latest()["kind"] == "policy.evaluated"


# --------------------------------------------------------------------------- #
# Scenarios + approval cards                                                   #
# --------------------------------------------------------------------------- #
def test_scenarios_library():
    scenarios = we.list_scenarios()
    assert len(scenarios) == 6
    ids = {s["id"] for s in scenarios}
    assert {"safe", "prompt_injection", "price_manipulation",
            "merchant_mismatch", "replay_attack", "fake_agent"} == ids
    for s in scenarios:
        assert s["expected_status"] in {"approved", "blocked"}
    assert we.get_scenario("safe")["risk_level"] == "low"
    assert we.get_scenario("nope") is None


def test_build_approval_card_and_session():
    scenario = we.get_scenario("safe")
    checkout = {"checkout_id": "co-1", "merchant": "FreshMart", "currency": "INR",
                "subtotal": 3180.0, "items": [{"product_name": "box", "quantity": 1}]}
    card = we.build_approval_card(approval_id="ap-1", scenario=scenario, checkout=checkout,
                                  status="pending_review", requester="shopper", approval_group="standard_approvers")
    assert card["total"] == 3180.0
    assert card["risk_level"] == "low"
    assert card["expected_status"] == "approved"
    session = we.build_agui_session(approval_id="ap-1", scenario_id="safe")
    assert session["workflow_steps"] == we.WORKFLOW_STEPS
    assert [e["type"] for e in session["events"]] == ["agent.analysis", "mesh.authorization"]


# --------------------------------------------------------------------------- #
# Store: checkouts, approvals, evidence, audit                                 #
# --------------------------------------------------------------------------- #
def test_create_checkout_is_server_priced():
    store = we.WalletStore()
    checkout = store.create_checkout(user_id="shopper", merchant_id="freshmart",
                                     items=[{"product_id": "freshmart-grocery-box", "quantity": 2}])
    assert checkout["subtotal"] == 6360.0
    assert checkout["currency"] == "INR"
    with pytest.raises(we.WalletError) as err:
        store.create_checkout(user_id="shopper", merchant_id="nope",
                              items=[{"product_id": "freshmart-grocery-box", "quantity": 1}])
    assert err.value.status == 404


def test_create_approval_requires_shopper_role():
    store = we.WalletStore()
    with pytest.raises(we.WalletError) as err:
        store.create_approval(_identity("auditor"), {"scenario_id": "safe"})
    assert err.value.status == 403
    out = store.create_approval(_identity("shopper"), {"scenario_id": "safe"})
    assert out["status"] == "pending_review"
    assert out["approval_group"] == "standard_approvers"
    assert out["decision"] == "approved"
    assert out["card"]["expected_status"] == "approved"


def test_approval_separation_of_duties_and_group_membership():
    store = we.WalletStore()
    created = store.create_approval(_identity("shopper"), {"scenario_id": "safe"})
    approval_id = created["approval_id"]
    # The requester cannot approve their own request.
    with pytest.raises(we.WalletError) as err:
        store.decide_approval(approval_id, _identity("shopper"), True)
    assert err.value.status == 403
    # A policy-blocked (attack) scenario cannot be approved.
    attack = store.create_approval(_identity("shopper"), {"scenario_id": "price_manipulation"})
    assert attack["decision"] == "blocked"
    assert attack["approval_group"] == "security_reviewers"
    with pytest.raises(we.WalletError) as blocked:
        store.decide_approval(attack["approval_id"], _identity("security-reviewer"), True)
    assert blocked.value.status == 409
    # A plain approver is not in the security group.
    with pytest.raises(we.WalletError) as group_err:
        store.decide_approval(attack["approval_id"], _identity("approver"), False)
    assert group_err.value.status == 403


def test_approval_decision_and_evidence_chain():
    store = we.WalletStore()
    created = store.create_approval(_identity("shopper"), {"scenario_id": "safe"})
    approval_id = created["approval_id"]
    decision = store.decide_approval(approval_id, _identity("approver"), True)
    assert decision["status"] == "approved"
    assert decision["record"]["checkout_id"] in store.checkouts
    event = store.get_evidence(approval_id, _identity("shopper"))
    assert event["chain_length"] >= 8
    assert event["authorization_bypasses"] == 0
    # The chain must be internally consistent (each link points at the previous).
    chain = event["chain"]
    assert chain[0]["previous_hash"] is None
    for prev, cur in zip(chain, chain[1:]):
        assert cur["previous_hash"] == prev["event_hash"]


def test_audit_export_requires_auditor_role():
    store = we.WalletStore()
    store.audit("shopper", "checkout.created", "co-1", {"total": 3180.0})
    with pytest.raises(we.WalletError) as err:
        store.export_audit(_identity("shopper"), "json")
    assert err.value.status == 403
    body, media, filename = store.export_audit(_identity("auditor"), "json")
    assert media == "application/json"
    assert filename == "audit-events.json"
    assert json.loads(body)["events"][0]["event_type"] == "checkout.created"
    csv_body, csv_media, csv_name = store.export_audit(_identity("admin"), "csv")
    assert csv_media == "text/csv"
    assert csv_name == "audit-events.csv"
    assert "event_type" in csv_body


def test_list_approvals_scoped_to_group():
    store = we.WalletStore()
    store.create_approval(_identity("shopper"), {"scenario_id": "safe"})
    store.create_approval(_identity("shopper"), {"scenario_id": "price_manipulation"})
    approver = store.list_approvals(_identity("approver"))["approvals"]
    assert len(approver) == 1  # only the standard_approvers item
    security = store.list_approvals(_identity("security-reviewer"))["approvals"]
    assert len(security) == 2  # standard_approvers + security_reviewers
    with pytest.raises(we.WalletError):
        store.list_approvals(_identity("shopper"))
