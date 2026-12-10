"""Evidence records for audits and incident review."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional


@dataclass
class EvidenceRecord:
    artifact_id: str
    kind: str
    content: Dict[str, Any] = field(default_factory=dict)
    timestamp: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    previous_hash: Optional[str] = None
    hash_value: Optional[str] = None

    def compute_hash(self) -> str:
        payload = {
            "artifact_id": self.artifact_id,
            "kind": self.kind,
            "content": self.content,
            "timestamp": self.timestamp,
            "previous_hash": self.previous_hash,
        }
        digest = hashlib.sha256(repr(sorted(payload.items())).encode("utf-8")).hexdigest()
        self.hash_value = digest
        return digest


class EvidenceLedger:
    def __init__(self):
        self.events: List[EvidenceRecord] = []

    def append(self, *, kind: str, content: Dict[str, Any], artifact_id: Optional[str] = None) -> EvidenceRecord:
        previous_hash = self.events[-1].hash_value if self.events else None
        record = EvidenceRecord(
            artifact_id=artifact_id or f"artifact-{len(self.events) + 1}",
            kind=kind,
            content=content,
            previous_hash=previous_hash,
        )
        record.compute_hash()
        self.events.append(record)
        return record

    def latest(self) -> Optional[EvidenceRecord]:
        return self.events[-1] if self.events else None


__all__ = ["EvidenceRecord", "EvidenceLedger"]
