"""Checkout protocol primitives."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class CheckoutContext:
    cart_id: str
    currency: str = "USD"
    total: float = 0.0
    merchant: str = "merchant"
    status: str = "draft"
    items: List[Dict[str, Any]] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)

    def set_items(self, items: List[Dict[str, Any]]) -> float:
        self.items = items
        self.total = sum(float(item.get("price", 0.0)) for item in items)
        return self.total


__all__ = ["CheckoutContext"]
