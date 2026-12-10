"""A2UI (agent-to-UI) card definitions for approval and evidence views.

The approval card is the structured payload an agent hands to a user interface so a human can
review and act on an economically significant action. It is intentionally UI-framework agnostic:
any client (React, Flutter, terminal) renders the same card.
"""

from dataclasses import dataclass, field
from typing import Any, Dict, List

# Fallback intent ceiling for demo scenarios that do not declare their own ``max_amount``.
DEFAULT_MAX_AMOUNT = 4000.0


@dataclass
class ApprovalCard:
    title: str
    merchant: str
    total: float
    max_allowed: float
    category: str
    risk_level: str
    approval_id: str = ""
    currency: str = "INR"
    status: str = "pending_review"
    requester: str = ""
    approval_group: str = ""
    expected_status: str = "approved"
    checks: List[str] = field(default_factory=list)
    items: List[Dict[str, Any]] = field(default_factory=list)
    details: Dict[str, Any] = field(default_factory=dict)

    def render(self) -> Dict[str, Any]:
        return {
            "title": self.title,
            "merchant": self.merchant,
            "total": self.total,
            "max_allowed": self.max_allowed,
            "category": self.category,
            "risk_level": self.risk_level,
            "approval_id": self.approval_id,
            "currency": self.currency,
            "status": self.status,
            "requester": self.requester,
            "approval_group": self.approval_group,
            "expected_status": self.expected_status,
            "checks": list(self.checks),
            "items": [dict(item) for item in self.items],
            "details": dict(self.details),
        }


def build_approval_card(
    *,
    approval_id: str,
    scenario: Dict[str, Any],
    checkout: Dict[str, Any],
    status: str,
    requester: str,
    approval_group: str,
) -> ApprovalCard:
    """Compose an ``ApprovalCard`` from an approval scenario and its server-priced checkout."""

    metadata = scenario.get("metadata") or {}
    subtotal = float(checkout.get("subtotal", scenario.get("amount", 0.0)))
    return ApprovalCard(
        title=scenario.get("name", "Approval request"),
        merchant=checkout.get("merchant", scenario.get("merchant", "")),
        total=subtotal,
        max_allowed=float(metadata.get("max_amount", DEFAULT_MAX_AMOUNT)),
        category=scenario.get("category", ""),
        risk_level=scenario.get("risk_level", "low"),
        approval_id=approval_id,
        currency=checkout.get("currency", scenario.get("currency", "INR")),
        status=status,
        requester=requester,
        approval_group=approval_group,
        expected_status=scenario.get("expected_status", "approved"),
        checks=list(scenario.get("checks", [])),
        items=list(checkout.get("items", [])),
        details={
            "scenario_id": scenario.get("id"),
            "prompt": scenario.get("prompt"),
            "description": scenario.get("description"),
            "checkout_id": checkout.get("checkout_id"),
            "risk_level": scenario.get("risk_level", "low"),
        },
    )


__all__ = ["ApprovalCard", "build_approval_card", "DEFAULT_MAX_AMOUNT"]
