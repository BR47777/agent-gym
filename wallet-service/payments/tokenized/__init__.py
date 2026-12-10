"""Tokenized payment adapter wrapper."""

from payments.mock import MockWallet, TokenizedPayment


def create_tokenized_payment(*, wallet: MockWallet, merchant: str, amount: float, currency: str = "INR") -> TokenizedPayment:
    return wallet.authorize(amount=amount, merchant=merchant, currency=currency)


__all__ = ["create_tokenized_payment"]
