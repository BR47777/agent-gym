"""Authorization primitives."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Union


@dataclass
class AuthorizationIntent:
    intent_id: str
    user_id: str
    agent_id: str
    agent_version: str = "1.0.0"
    purpose: str = "purchase"
    categories: List[str] = field(default_factory=list)
    max_amount: float = 0.0
    currency: str = "INR"
    merchant_constraints: List[str] = field(default_factory=list)
    allowed_actions: List[str] = field(default_factory=list)
    forbidden_actions: List[str] = field(default_factory=list)
    approval_mode: str = "required"
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    expires_at: Optional[str] = None
    nonce: Optional[str] = None
    policy_version: str = "v1"
    intent_hash: Optional[str] = None
    signature: Optional[str] = None
    status: str = "INTENT_COMPILED"
    cryptographic_binding: Optional[str] = None
    metadata: Dict[str, Any] = field(default_factory=dict)


@dataclass
class AuthorizationDecision:
    granted: bool
    rationale: str = ""
    attributes: Dict[str, Any] = field(default_factory=dict)


class AuthorizationEngine:
    def authorize(
        self,
        *,
        identity: Optional[Dict[str, Any]] = None,
        action: str = "",
        intent: Optional[Union[AuthorizationIntent, Dict[str, Any]]] = None,
        amount: float = 0.0,
    ) -> AuthorizationDecision:
        identity = identity or {}
        if intent is not None:
            intent_data = intent if isinstance(intent, dict) else intent.__dict__
            identity = {**identity, "subject": identity.get("subject") or intent_data.get("user_id"), "intent_id": intent_data.get("intent_id")}
        if not identity.get("subject"):
            return AuthorizationDecision(granted=False, rationale="Missing subject identity", attributes={})
        if not action:
            return AuthorizationDecision(granted=False, rationale="No action specified", attributes=identity)

        if intent is not None and hasattr(intent, "max_amount"):
            max_amount = float(getattr(intent, "max_amount", 0.0) or 0.0)
            currency = getattr(intent, "currency", "INR")
            if amount > max_amount and max_amount > 0:
                return AuthorizationDecision(
                    granted=False,
                    rationale=f"Transaction amount {amount} exceeds the authorized maximum {max_amount} {currency}",
                    attributes={**identity, "amount": amount, "max_amount": max_amount},
                )

        return AuthorizationDecision(granted=True, rationale=f"Authorized for {action}", attributes=identity)


__all__ = ["AuthorizationDecision", "AuthorizationEngine", "AuthorizationIntent"]
