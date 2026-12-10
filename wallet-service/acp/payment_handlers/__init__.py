"""Payment handler adapter layer."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Optional


@dataclass
class PaymentHandler:
    name: str = "default"
    enabled: bool = True

    def execute(self, *, amount: float, currency: str = "USD", context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if not self.enabled:
            return {"handler": self.name, "status": "disabled", "amount": amount, "currency": currency, "context": context or {}}
        return {"handler": self.name, "status": "authorized", "amount": amount, "currency": currency, "context": context or {}}


__all__ = ["PaymentHandler"]
