from agents import Agent
from api import PaymentTrustAPI
from trust import AuthorizationDecision, AuthorizationEngine
from trust import PolicyDecision, PolicyEngine
from trust import RiskAssessment, RiskEngine
from trust import VerificationResult, VerificationEngine


def test_agent_contract():
    agent = Agent(name="demo", role="verification")
    result = agent.handle({"request": "ping"})
    assert result["agent"] == "demo"
    assert result["role"] == "verification"


def test_payment_trust_health_check():
    api = PaymentTrustAPI()
    assert api.health()["status"] == "ok"


def test_policy_engine_allows_valid_facts():
    policy = PolicyEngine().evaluate(facts={"customer_id": "c-123", "amount": 59.99})
    assert isinstance(policy, PolicyDecision)
    assert policy.allowed is True


def test_authorization_engine_grants_known_identity():
    decision = AuthorizationEngine().authorize(identity={"subject": "user-42"}, action="checkout")
    assert isinstance(decision, AuthorizationDecision)
    assert decision.granted is True


def test_risk_and_verification_engines():
    risk = RiskEngine().assess(score=0.25, signals=["low-risk"])
    verification = VerificationEngine().verify(facts={"identity": True, "intent": True, "authorization": True})
    assert isinstance(risk, RiskAssessment)
    assert risk.level == "low"
    assert isinstance(verification, VerificationResult)
    assert verification.valid is True
