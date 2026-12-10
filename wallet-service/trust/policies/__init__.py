"""Policy enforcement for payment authorizations."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class PolicyDecision:
    allowed: bool
    reasons: List[str] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)


class PolicyEngine:
    def evaluate(self, *, facts: Optional[Dict[str, Any]] = None, intent: Optional[Any] = None) -> PolicyDecision:
        facts = dict(facts or {})
        if intent is not None:
            facts.setdefault("customer_id", getattr(intent, "user_id", "unknown-user"))
            facts.setdefault("category", getattr(intent, "category", "general"))
            facts.setdefault("max_amount", getattr(intent, "max_amount", 0.0))
        reasons: List[str] = []
        if not facts.get("customer_id"):
            reasons.append("customer id is required")

        amount = float(facts.get("amount", 0) or 0)
        if amount < 0:
            reasons.append("amount cannot be negative")

        max_amount = float(facts.get("max_amount") or 0.0)
        if max_amount and amount > max_amount:
            reasons.append("amount exceeds authorized maximum")

        category = facts.get("category")
        allowed_categories = facts.get("allowed_categories")
        if category and allowed_categories and category not in allowed_categories:
            reasons.append("category is not permitted")

        return PolicyDecision(allowed=not reasons, reasons=reasons, metadata=facts)


__all__ = ["PolicyDecision", "PolicyEngine"]
