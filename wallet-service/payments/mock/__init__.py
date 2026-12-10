"""Mock payment wallet and tokenized credentials."""

from dataclasses import dataclass, field
from typing import Any, Dict, Optional


@dataclass
class TokenizedPayment:
    token_id: str
    merchant: str
    amount: float
    currency: str = "INR"
    status: str = "ready"
    metadata: Dict[str, Any] = field(default_factory=dict)


@dataclass
class MockWallet:
    wallet_id: str
    user_id: str
    balance: float = 0.0
    token: Optional[str] = None

    def issue_token(self, *, merchant: str, amount: float, currency: str = "INR") -> TokenizedPayment:
        self.token = f"tok_{merchant}_{amount}_{currency}"
        return TokenizedPayment(token_id=self.token, merchant=merchant, amount=amount, currency=currency, status="ready")

    def authorize(self, *, amount: float, merchant: str, currency: str = "INR") -> TokenizedPayment:
        if amount > self.balance and self.balance > 0:
            return TokenizedPayment(token_id="", merchant=merchant, amount=amount, currency=currency, status="declined")
        token = self.issue_token(merchant=merchant, amount=amount, currency=currency)
        token.status = "authorized"
        return token


__all__ = ["MockWallet", "TokenizedPayment"]
