"""Verification agent."""

from agents import Agent
from trust.verification import VerificationEngine


class VerificationAgent(Agent):
    def __init__(self, **kwargs):
        super().__init__(name="verification_agent", role="verification", **kwargs)

    def verify(self, **kwargs):
        return VerificationEngine().verify(**kwargs)

    def handle(self, payload):
        if isinstance(payload, dict):
            result = self.verify(**payload)
            return {"agent": self.name, "role": self.role, "verification": {"valid": result.valid, "checks": result.checks}}
        return {"agent": self.name, "role": self.role, "payload": payload}


__all__ = ["VerificationAgent"]
