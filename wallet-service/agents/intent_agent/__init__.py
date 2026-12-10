"""Intent agent."""

from agents import Agent
from trust.intent import compile_intent


class IntentAgent(Agent):
    def __init__(self, **kwargs):
        super().__init__(name="intent_agent", role="intent", **kwargs)

    def extract_intent(self, prompt: str, **kwargs):
        return compile_intent(prompt, user_id=kwargs.get("user_id", "user"), agent_id=self.name, max_amount=kwargs.get("max_amount"), currency=kwargs.get("currency", "INR"))

    def handle(self, payload):
        if isinstance(payload, str):
            return self.extract_intent(payload)
        prompt = payload.get("prompt") if isinstance(payload, dict) else str(payload)
        intent = self.extract_intent(prompt, **payload) if isinstance(payload, dict) else self.extract_intent(prompt)
        return {"agent": self.name, "role": self.role, "intent": intent.__dict__}


__all__ = ["IntentAgent"]
