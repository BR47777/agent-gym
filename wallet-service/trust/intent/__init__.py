"""Intent verification primitives."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional, Union


@dataclass
class IntentRecord:
    intent_id: str
    user_id: str
    agent_id: str
    purpose: str
    category: str
    currency: str = "INR"
    max_amount: float = 0.0
    approval: str = "required"
    merchant_constraints: Dict[str, Any] = field(default_factory=dict)
    time_window: Dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    expires_at: Optional[str] = None
    cryptographic_binding: Optional[str] = None
    metadata: Dict[str, Any] = field(default_factory=dict)


class IntentResolver:
    def resolve(self, intent: Union[IntentRecord, Dict[str, Any], str]) -> IntentRecord:
        if isinstance(intent, IntentRecord):
            return intent
        if isinstance(intent, str):
            return compile_intent(intent)
        data = dict(intent)
        return IntentRecord(
            intent_id=data.get("intent_id") or f"intent-{abs(hash(str(data)))}",
            user_id=data.get("user_id") or data.get("customer_id") or "unknown-user",
            agent_id=data.get("agent_id") or "intent_agent",
            purpose=data.get("purpose") or data.get("action") or "unknown",
            category=data.get("category") or "general",
            currency=data.get("currency") or "INR",
            max_amount=float(data.get("max_amount") or data.get("amount") or 0.0),
            approval=data.get("approval") or "required",
            merchant_constraints=data.get("merchant_constraints") or {},
            time_window=data.get("time_window") or {},
            created_at=data.get("created_at") or datetime.now(timezone.utc).isoformat(),
            expires_at=data.get("expires_at"),
            cryptographic_binding=data.get("cryptographic_binding"),
            metadata=data.get("metadata") or {},
        )


def compile_intent(
    prompt: str,
    *,
    user_id: str = "user",
    agent_id: str = "intent_agent",
    max_amount: Optional[float] = None,
    currency: str = "INR",
) -> IntentRecord:
    prompt_lower = prompt.lower()
    purpose = "purchase"
    category = "general"

    if "grocer" in prompt_lower or "milk" in prompt_lower or "vegetable" in prompt_lower or "rice" in prompt_lower:
        category = "groceries"
    elif "laptop" in prompt_lower or "electronics" in prompt_lower or "phone" in prompt_lower:
        category = "electronics"
    elif "travel" in prompt_lower or "flight" in prompt_lower or "hotel" in prompt_lower:
        category = "travel"

    amount_match = re.search(r"(?:under|<=|less than|upto|up to|maximum|max)\s*₹?\s*(\d+(?:,\d{3})*(?:\.\d+)?)", prompt_lower)
    if amount_match:
        numeric = amount_match.group(1).replace(",", "")
        max_amount = float(numeric)
    elif max_amount is None:
        max_amount = 0.0

    expires_at = (datetime.now(timezone.utc) + timedelta(hours=12)).isoformat()
    return IntentRecord(
        intent_id=f"intent-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S%f')}",
        user_id=user_id,
        agent_id=agent_id,
        purpose=purpose,
        category=category,
        currency=currency,
        max_amount=float(max_amount or 0.0),
        approval="required" if max_amount else "auto",
        merchant_constraints={},
        time_window={"valid_from": datetime.now(timezone.utc).isoformat(), "valid_until": expires_at},
        expires_at=expires_at,
        cryptographic_binding=f"binding-{abs(hash(prompt_lower))}",
        metadata={"source_prompt": prompt},
    )


__all__ = ["IntentRecord", "IntentResolver", "compile_intent"]
