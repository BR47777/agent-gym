"""Commerce agent."""

from agents import Agent


class CommerceAgent(Agent):
    def __init__(self, **kwargs):
        super().__init__(name="commerce_agent", role="commerce", **kwargs)

    def search_products(self, query: str):
        return {"query": query, "results": [{"sku": "grocery-001", "name": "Rice", "price": 1200.0}]}

    def create_cart(self, items):
        return {"cart_id": "cart-demo", "items": items, "total": sum(item.get("price", 0.0) for item in items)}

    def create_checkout(self, cart):
        return {"checkout_id": "checkout-demo", "cart": cart, "status": "ready"}


__all__ = ["CommerceAgent"]
