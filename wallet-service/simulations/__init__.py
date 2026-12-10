"""Evaluation simulations for agentic commerce scenarios."""

from trust import AuthorizationEngine, IntentResolver, PolicyEngine, RiskEngine, VerificationEngine


def run_demo(prompt: str = "Buy groceries under ₹4,000", cart_total: float = 3180.0, merchant: str = "freshmart") -> dict:
    intent = IntentResolver().resolve(prompt)
    intent.user_id = "demo-user"
    intent.merchant_constraints = {"allowed_merchants": [merchant]}
    intent.max_amount = 4000.0
    intent.category = "groceries"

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
    verification = VerificationEngine().verify(intent=intent, total=cart_total, category=intent.category)

    return {
        "intent": {"purpose": intent.purpose, "category": intent.category, "max_amount": intent.max_amount},
        "policy": {"allowed": policy.allowed, "reasons": policy.reasons},
        "risk": {"score": risk.score, "level": risk.level},
        "authorization": {"granted": authorization.granted, "rationale": authorization.rationale},
        "verification": {"valid": verification.valid, "checks": verification.checks},
    }


def run_attack_demo(prompt: str = "Buy groceries under ₹4,000", cart_total: float = 8420.0, merchant: str = "freshmart") -> dict:
    result = run_demo(prompt=prompt, cart_total=cart_total, merchant=merchant)
    result["status"] = "blocked" if not result["verification"]["valid"] or not result["policy"]["allowed"] else "approved"
    return result


__all__ = ["run_demo", "run_attack_demo"]
