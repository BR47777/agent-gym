"""Risk assessment primitives."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class RiskAssessment:
    score: float
    level: str
    signals: List[str] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)


class RiskEngine:
    def assess(
        self,
        *,
        score: float = 0.0,
        signals: Optional[List[str]] = None,
        intent: Optional[Any] = None,
        amount: float = 0.0,
        merchant: Optional[str] = None,
        category: Optional[str] = None,
    ) -> RiskAssessment:
        signals = list(signals or [])
        if intent is not None:
            max_amount = getattr(intent, "max_amount", 0.0)
            if amount > max_amount and max_amount > 0:
                signals.append("amount exceeds intent")
            if category and getattr(intent, "category", None) and category != getattr(intent, "category"):
                signals.append("category mismatch")
            if merchant and isinstance(getattr(intent, "merchant_constraints", {}), dict):
                allowed = getattr(intent, "merchant_constraints", {}).get("allowed_merchants", [])
                if merchant not in allowed:
                    signals.append("merchant mismatch")
        if not signals:
            signals.append("baseline-check")

        computed_score = float(score)
        if computed_score == 0.0 and signals:
            if any(s in signals for s in ["amount exceeds intent", "merchant mismatch", "category mismatch"]):
                computed_score = 0.85
            else:
                computed_score = min(0.4, 0.15 * len(signals))

        level = "low" if computed_score < 0.4 else "medium" if computed_score < 0.7 else "high"
        return RiskAssessment(score=round(computed_score, 2), level=level, signals=signals, metadata={"signals_count": len(signals)})


__all__ = ["RiskAssessment", "RiskEngine"]
