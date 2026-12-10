"""Ledger events."""

from dataclasses import dataclass, field
from typing import Any, Dict


@dataclass
class EventRecord:
    event_type: str
    source: str
    details: Dict[str, Any] = field(default_factory=dict)


__all__ = ["EventRecord"]
