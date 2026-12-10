"""ACP (agentic commerce protocol) semantics."""

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class CheckoutSession:
    session_id: str
    merchant: str
    customer_id: str
    currency: str = "INR"
    total: float = 0.0
    status: str = "draft"
    items: List[Dict[str, Any]] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)

    def update_total(self) -> float:
        self.total = sum(float(item.get("price", 0.0)) for item in self.items)
        return self.total

    def to_payload(self) -> Dict[str, Any]:
        return {
            "session_id": self.session_id,
            "merchant": self.merchant,
            "customer_id": self.customer_id,
            "currency": self.currency,
            "total": self.total,
            "status": self.status,
            "items": self.items,
            "metadata": self.metadata,
        }


def create_checkout_session(*, session_id: str, merchant: str, customer_id: str, items: Optional[List[Dict[str, Any]]] = None) -> CheckoutSession:
    checkout = CheckoutSession(session_id=session_id, merchant=merchant, customer_id=customer_id, items=list(items or []))
    checkout.update_total()
    return checkout


def verify_checkout_session(intent: Any, checkout: CheckoutSession) -> Dict[str, Any]:
    failures: List[str] = []
    if checkout.total > getattr(intent, "max_amount", 0.0):
        failures.append("amount_exceeded")
    if checkout.currency != getattr(intent, "currency", checkout.currency):
        failures.append("currency_changed")
    if getattr(intent, "merchant_constraints", None) and checkout.merchant not in intent.merchant_constraints:
        failures.append("merchant_not_allowed")
    return {"decision": "BLOCK" if failures else "ALLOW", "failures": failures}


__all__ = ["CheckoutSession", "create_checkout_session", "verify_checkout_session"]
