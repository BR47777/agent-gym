"""Checkout server adapter."""

from mcp import MCPServer


class CheckoutServer(MCPServer):
    def __init__(self, **kwargs):
        super().__init__(name="checkout_server", endpoint="/checkout", **kwargs)


__all__ = ["CheckoutServer"]
