"""Payment adapter layer for mock and real providers."""

from typing import Any, Dict


class PaymentAdapter:
    def __init__(self, provider: str = "mock"):
        self.provider = provider

    def authorize(self, *, amount: float, merchant: str, currency: str = "INR") -> Dict[str, Any]:
        return {"provider": self.provider, "merchant": merchant, "amount": amount, "currency": currency, "status": "authorized"}


__all__ = ["PaymentAdapter"]
