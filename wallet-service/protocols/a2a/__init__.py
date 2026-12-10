"""A2A message definitions used for inter-agent delegation."""

from dataclasses import dataclass, field
from typing import Any, Dict, Optional


@dataclass
class A2AMessage:
    task: str
    sender_agent_id: str
    receiver_agent_id: str
    correlation_id: str
    authorization_context: Dict[str, Any] = field(default_factory=dict)
    deadline: Optional[str] = None
    requested_capabilities: Dict[str, Any] = field(default_factory=dict)


def build_a2a_message(**kwargs) -> A2AMessage:
    return A2AMessage(**kwargs)


__all__ = ["A2AMessage", "build_a2a_message"]
