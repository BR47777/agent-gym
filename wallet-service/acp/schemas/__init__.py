"""ACP schema definitions."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class CheckoutItem:
    sku: str
    category: str
    name: str
    quantity: int = 1
    unit_price: float = 0.0
    metadata: Dict[str, Any] = field(default_factory=dict)

    @property
    def total(self) -> float:
        return self.unit_price * self.quantity


@dataclass
class CheckoutSession:
    checkout_id: str
    merchant: str
    customer_id: str
    currency: str = "INR"
    items: List[CheckoutItem] = field(default_factory=list)
    merchant_constraints: List[str] = field(default_factory=list)
    total: float = 0.0
    status: str = "draft"
    metadata: Dict[str, Any] = field(default_factory=dict)

    def recalculate_total(self) -> float:
        self.total = sum(item.total for item in self.items)
        return self.total


@dataclass
class PaymentSchema:
    payer: str
    payee: str
    amount: float
    currency: str = "USD"
    metadata: Dict[str, Any] = field(default_factory=dict)


__all__ = ["CheckoutItem", "CheckoutSession", "PaymentSchema"]
