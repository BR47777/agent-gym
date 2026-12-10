"""Cart server adapter."""

from mcp import MCPServer


class CartServer(MCPServer):
    def __init__(self, **kwargs):
        super().__init__(name="cart_server", endpoint="/cart", **kwargs)


__all__ = ["CartServer"]
