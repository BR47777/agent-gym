"""Audit agent."""

from agents import Agent
from ledger import EventRecord


class AuditAgent(Agent):
    def __init__(self, **kwargs):
        super().__init__(name="audit_agent", role="audit", **kwargs)

    def record_event(self, event_type: str, source: str, details: dict | None = None):
        return EventRecord(event_type=event_type, source=source, details=details or {})

    def handle(self, payload):
        if isinstance(payload, dict):
            event = self.record_event(payload.get("event_type", "checkout"), payload.get("source", self.name), payload.get("details", {}))
            return {"agent": self.name, "role": self.role, "event": {"event_type": event.event_type, "source": event.source, "details": event.details}}
        return {"agent": self.name, "role": self.role, "payload": payload}


__all__ = ["AuditAgent"]
