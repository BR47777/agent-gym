"""Agent scaffolding for the payment-trust system."""

from dataclasses import dataclass, field
from typing import Any, Dict, Optional


@dataclass
class Agent:
    """Base agent contract used by specialized agent modules."""

    name: str
    role: str
    metadata: Dict[str, Any] = field(default_factory=dict)

    def handle(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        return {"agent": self.name, "role": self.role, "payload": payload}


__all__ = ["Agent"]
