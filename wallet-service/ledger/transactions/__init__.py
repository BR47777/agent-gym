"""Ledger transaction records."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class TransactionRecord:
    transaction_id: str
    amount: float
    currency: str = "USD"
    status: str = "draft"
    intent_id: Optional[str] = None
    merchant: Optional[str] = None
    metadata: Dict[str, Any] = field(default_factory=dict)


def build_transaction_record(
    *,
    transaction_id: str,
    amount: float,
    currency: str = "INR",
    status: str = "draft",
    intent_id: Optional[str] = None,
    merchant: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> TransactionRecord:
    return TransactionRecord(
        transaction_id=transaction_id,
        amount=amount,
        currency=currency,
        status=status,
        intent_id=intent_id,
        merchant=merchant,
        metadata=metadata or {},
    )


__all__ = ["TransactionRecord", "build_transaction_record"]
