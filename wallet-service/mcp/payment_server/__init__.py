"""Payment server adapter."""

from mcp import MCPServer


class PaymentServer(MCPServer):
    def __init__(self, **kwargs):
        super().__init__(name="payment_server", endpoint="/payments", **kwargs)


__all__ = ["PaymentServer"]
