"""Policy agent."""

from agents import Agent
from trust.policies import PolicyEngine


class PolicyAgent(Agent):
    def __init__(self, **kwargs):
        super().__init__(name="policy_agent", role="policy", **kwargs)

    def evaluate(self, **facts):
        return PolicyEngine().evaluate(facts=facts)

    def handle(self, payload):
        if isinstance(payload, dict):
            decision = self.evaluate(**payload)
            return {"agent": self.name, "role": self.role, "decision": {"allowed": decision.allowed, "reasons": decision.reasons}}
        return {"agent": self.name, "role": self.role, "payload": payload}


__all__ = ["PolicyAgent"]
