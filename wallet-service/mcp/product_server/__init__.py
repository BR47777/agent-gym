"""Product server adapter."""

from mcp import MCPServer


class ProductServer(MCPServer):
    def __init__(self, **kwargs):
        super().__init__(name="product_server", endpoint="/products", **kwargs)


__all__ = ["ProductServer"]
