"""API entry-points for agentic payment trust."""

from __future__ import annotations

from typing import Any, Dict, Optional

from trust import AuthorizationEngine, IntentResolver, PolicyEngine, RiskEngine, VerificationEngine


class PaymentTrustAPI:
    def __init__(self, *, service_name: str = "agentic-payment-trust"):
        self.service_name = service_name

    def health(self) -> Dict[str, Any]:
        return {"status": "ok", "service": self.service_name}

    def process_intent(
        self,
        *,
        prompt: str,
        user_id: str = "user",
        merchant: str = "example-merchant",
        cart_total: float = 0.0,
        category: Optional[str] = None,
        max_amount: Optional[float] = None,
    ) -> Dict[str, Any]:
        intent = IntentResolver().resolve(prompt)
        intent.user_id = user_id
        intent.merchant_constraints = {"allowed_merchants": [merchant]}
        if max_amount is not None:
            intent.max_amount = max_amount
        if category is not None:
            intent.category = category

        policy = PolicyEngine().evaluate(
            facts={
                "customer_id": intent.user_id,
                "amount": cart_total,
                "category": intent.category,
                "max_amount": intent.max_amount,
                "allowed_categories": [intent.category],
            }
        )
        risk = RiskEngine().assess(intent=intent, amount=cart_total, merchant=merchant, category=intent.category)
        authorization = AuthorizationEngine().authorize(intent=intent, action="checkout", amount=cart_total)
        verification = VerificationEngine().verify(
            facts={"identity": True, "intent": True, "authorization": authorization.granted},
            intent=intent,
            total=cart_total,
            category=intent.category,
        )

        return {
            "status": "approved" if policy.allowed and authorization.granted and verification.valid else "blocked",
            "intent": {
                "intent_id": intent.intent_id,
                "user_id": intent.user_id,
                "category": intent.category,
                "max_amount": intent.max_amount,
                "currency": intent.currency,
            },
            "policy": {"allowed": policy.allowed, "reasons": policy.reasons},
            "risk": {"score": risk.score, "level": risk.level, "signals": risk.signals},
            "authorization": {"granted": authorization.granted, "rationale": authorization.rationale},
            "verification": {"valid": verification.valid, "checks": verification.checks},
        }


__all__ = ["PaymentTrustAPI"]
