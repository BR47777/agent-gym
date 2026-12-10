"""Model Context Protocol adapters for commerce systems."""

from dataclasses import dataclass, field
from typing import Any, Dict, Optional


@dataclass
class MCPServer:
    """Minimal server abstraction used by the product/cart/checkout/payment adapters."""

    name: str
    endpoint: str
    capabilities: Dict[str, Any] = field(default_factory=dict)

    def invoke(self, method: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return {"server": self.name, "method": method, "payload": payload or {}}


__all__ = ["MCPServer"]
