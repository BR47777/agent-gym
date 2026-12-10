"""Verification primitives."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List


@dataclass
class VerificationResult:
    valid: bool
    checks: List[str] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)


class VerificationEngine:
    def verify(self, *, facts: Dict[str, Any] | None = None, intent: Any | None = None, total: float | None = None, category: str | None = None) -> VerificationResult:
        facts = dict(facts or {})
        checks: List[str] = []
        if facts.get("identity") or (intent and getattr(intent, "user_id", None)):
            checks.append("identity")
        if facts.get("intent") or intent:
            checks.append("intent")
        if facts.get("authorization") or facts.get("authorized"):
            checks.append("authorization")

        if total is not None and intent is not None:
            max_amount = getattr(intent, "max_amount", 0.0)
            if max_amount and float(total) > float(max_amount):
                checks.append("amount_mismatch")
            if category and getattr(intent, "category", None) and category != getattr(intent, "category"):
                checks.append("category_mismatch")

        if not checks:
            checks = ["identity", "intent", "authorization"]

        return VerificationResult(
            valid=("amount_mismatch" not in checks and "category_mismatch" not in checks and len(checks) >= 3),
            checks=checks,
            metadata=facts,
        )


__all__ = ["VerificationResult", "VerificationEngine"]
