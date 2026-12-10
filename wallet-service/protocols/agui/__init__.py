"""Lightweight AG-UI / CopilotKit-inspired approval session model."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class AGUIEvent:
    type: str
    text: str
    source: str = "agent"
    level: str = "info"
    timestamp: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "type": self.type,
            "text": self.text,
            "source": self.source,
            "level": self.level,
            "timestamp": self.timestamp,
        }


@dataclass
class AGUIApprovalSession:
    approval_id: str
    scenario_id: str
    status: str = "pending_review"
    step: str = "analysis"
    workflow_steps: List[str] = field(
        default_factory=lambda: ["analysis", "verification", "review", "decision"]
    )
    events: List[AGUIEvent] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)

    def add_event(self, *, event_type: str, text: str, source: str = "agent", level: str = "info", timestamp: Optional[str] = None) -> None:
        self.events.append(
            AGUIEvent(
                type=event_type,
                text=text,
                source=source,
                level=level,
                timestamp=timestamp,
            )
        )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "approval_id": self.approval_id,
            "scenario_id": self.scenario_id,
            "status": self.status,
            "step": self.step,
            "workflow_steps": self.workflow_steps,
            "events": [event.to_dict() for event in self.events],
            "metadata": self.metadata,
        }


def build_agui_session(*, approval_id: str, scenario_id: str, status: str = "pending_review", metadata: Optional[Dict[str, Any]] = None) -> AGUIApprovalSession:
    session = AGUIApprovalSession(approval_id=approval_id, scenario_id=scenario_id, status=status, metadata=dict(metadata or {}))
    session.add_event(
        event_type="agent.analysis",
        text="Intent reviewed; security context and policy envelope initialized.",
        source="agent",
        level="info",
    )
    session.add_event(
        event_type="mesh.authorization",
        text="Grant validated for user consent and action authorization.",
        source="mesh",
        level="info",
    )
    return session


__all__ = ["AGUIApprovalSession", "AGUIEvent", "build_agui_session"]
