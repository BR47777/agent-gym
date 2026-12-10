"""Risk agent."""

from agents import Agent
from trust.risk import RiskEngine


class RiskAgent(Agent):
    def __init__(self, **kwargs):
        super().__init__(name="risk_agent", role="risk", **kwargs)

    def assess(self, **kwargs):
        return RiskEngine().assess(**kwargs)

    def handle(self, payload):
        if isinstance(payload, dict):
            assessment = self.assess(**payload)
            return {"agent": self.name, "role": self.role, "risk": {"score": assessment.score, "level": assessment.level, "signals": assessment.signals}}
        return {"agent": self.name, "role": self.role, "payload": payload}


__all__ = ["RiskAgent"]
