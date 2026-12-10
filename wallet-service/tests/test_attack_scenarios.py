from attacks import AttackScenarioRegistry
from fastapi.testclient import TestClient
from apps.api import main as api_main
from protocols.agui import AGUIApprovalSession
from trust.identity import create_signed_identity_token, verify_signed_identity_token


def test_attack_scenarios_registry_has_security_cases():
    scenarios = AttackScenarioRegistry.list()
    scenario_ids = {scenario["id"] for scenario in scenarios}

    assert {"safe", "prompt_injection", "price_manipulation", "merchant_mismatch", "replay_attack", "fake_agent"}.issubset(scenario_ids)


def test_agui_session_tracks_workflow_state():
    session = AGUIApprovalSession(approval_id="approval-123", scenario_id="price_manipulation", status="pending_review")
    session.add_event(event_type="risk.assess", text="High-risk checkout validated by policy engine.")

    payload = session.to_dict()
    assert payload["approval_id"] == "approval-123"
    assert payload["scenario_id"] == "price_manipulation"
    assert payload["status"] == "pending_review"
    assert payload["events"][-1]["text"] == "High-risk checkout validated by policy engine."


def test_signed_identity_token_round_trips():
    token = create_signed_identity_token(subject="u_123", issuer="agentic-payment-trust", claims={"scope": "payment:approve", "agent_id": "risk_agent"})
    payload = verify_signed_identity_token(token)

    assert payload is not None
    assert payload["sub"] == "u_123"
    assert payload["claims"]["scope"] == "payment:approve"
    assert verify_signed_identity_token(f"{token}.x") is None


def test_persisted_checkout_group_approval_and_audit_export(tmp_path, monkeypatch):
    monkeypatch.setattr(api_main, "DB_PATH", tmp_path / "demo.sqlite3")
    with TestClient(api_main.app) as client:
        assert client.post("/v1/approvals", json={"scenario_id": "safe"}).status_code == 401
        shopper_login = client.post(
            "/v1/auth/token",
            json={"username": "shopper", "password": "shopper-demo"},
        )
        assert shopper_login.status_code == 200
        shopper_headers = {"Authorization": f"Bearer {shopper_login.json()['access_token']}"}

        merchants = client.get("/v1/merchants")
        assert len(merchants.json()["merchants"]) >= 4
        checkout_response = client.post(
            "/v1/checkouts",
            headers=shopper_headers,
            json={
                "merchant_id": "freshmart",
                "items": [{"product_id": "freshmart-grocery-box", "quantity": 1}],
            },
        )
        assert checkout_response.status_code == 200
        checkout = checkout_response.json()
        assert checkout["subtotal"] == 3180
        assert checkout["merchant"] == "FreshMart"

        approval_response = client.post(
            "/v1/approvals",
            headers=shopper_headers,
            json={"scenario_id": "safe", "checkout_id": checkout["checkout_id"]},
        )
        assert approval_response.status_code == 200
        approval_id = approval_response.json()["approval_id"]
        assert approval_response.json()["approval_group"] == "standard_approvers"
        replayed_checkout = client.post(
            "/v1/approvals",
            headers=shopper_headers,
            json={"scenario_id": "safe", "checkout_id": checkout["checkout_id"]},
        )
        assert replayed_checkout.status_code == 409

        self_approval = client.post(
            f"/v1/approvals/{approval_id}/decision",
            headers=shopper_headers,
            json={"approved": True},
        )
        assert self_approval.status_code == 403

        approver_login = client.post(
            "/v1/auth/token",
            json={"username": "approver", "password": "approver-demo"},
        )
        approver_headers = {"Authorization": f"Bearer {approver_login.json()['access_token']}"}
        decision = client.post(
            f"/v1/approvals/{approval_id}/decision",
            headers=approver_headers,
            json={"approved": True},
        )
        assert decision.status_code == 200
        assert decision.json()["status"] == "approved"

        blocked = client.post(
            "/v1/approvals",
            headers=shopper_headers,
            json={"scenario_id": "price_manipulation"},
        )
        assert blocked.status_code == 200
        security_login = client.post(
            "/v1/auth/token",
            json={"username": "security-reviewer", "password": "security-demo"},
        )
        security_headers = {"Authorization": f"Bearer {security_login.json()['access_token']}"}
        blocked_decision = client.post(
            f"/v1/approvals/{blocked.json()['approval_id']}/decision",
            headers=security_headers,
            json={"approved": True},
        )
        assert blocked_decision.status_code == 409

        auditor_login = client.post(
            "/v1/auth/token",
            json={"username": "auditor", "password": "auditor-demo"},
        )
        audit = client.get(
            "/v1/audit/export?format=csv",
            headers={"Authorization": f"Bearer {auditor_login.json()['access_token']}"},
        )
        assert audit.status_code == 200
        assert "checkout.created" in audit.text
