"""Tests for the Decision Desk (`agentui/decision_engine.py`).

Pure-function checks over the typed-decision evaluators (choice / predicate /
score) and the cost-aware model router, ported from the OpenAI Decisions API
demo. No network calls are made.
"""
import sys
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import decision_engine as de  # noqa: E402


def test_account_access_takes_priority_over_invoice():
    result = de.classify_support_request("I cannot sign in to download the invoice.")
    assert result["type"] == "choice"
    assert result["value"] == "account_access"


def test_billing_requests_route_to_billing():
    assert de.classify_support_request("I was charged twice and need a refund.")["value"] == "billing"


def test_unrecognized_requests_route_to_review():
    result = de.classify_support_request("The weather is nice today.")
    assert result["value"] == "needs_review"
    assert result["ambiguous"] is True


def test_choice_probabilities_are_normalised():
    result = de.classify_support_request("I was charged twice and need a refund.")
    total = sum(result["probabilities"].values())
    assert abs(total - 1.0) < 0.02


def test_predicate_returns_a_probability():
    result = de.evaluate_predicate("Create a replacement key, update services, then revoke the old key.")
    assert result["type"] == "predicate"
    assert result["probability"] > 0.5
    assert 0.0 <= result["confidence"] <= 1.0


def test_coverage_returns_probability_weighted_score():
    result = de.evaluate_coverage("Create a replacement key, update services, then revoke the old key.")
    assert result["type"] == "score"
    assert 0 <= result["score"] <= 2
    assert abs(sum(result["probabilities"]) - 1) < 1e-4


def test_generic_choose_picks_the_matching_option():
    result = de.choose("I want to reset my password", [
        {"value": "account", "label": "Account", "description": "reset password and sign in"},
        {"value": "billing", "label": "Billing", "description": "charges and refunds"},
    ])
    assert result["value"] == "account"


def test_evaluate_dispatches_on_type():
    assert de.evaluate("predicate", "then update")["result"]["type"] == "predicate"
    assert de.evaluate("score", "nothing here")["result"]["type"] == "score"
    assert de.evaluate("choice", "refund please")["result"]["type"] == "choice"
    with pytest.raises(ValueError):
        de.evaluate("ranking", "x")


def test_cost_matches_example_rates():
    assert de.estimate_cost("gpt-6-luna", 1000, 500) == pytest.approx(0.00035)
    assert de.estimate_cost("gpt-6.1-terra", 1000, 500) == pytest.approx(0.0035)


def test_selects_cheapest_allowed_model():
    assert de.pick_model("summary", 1000) == "gpt-6-luna"
    assert de.pick_model("reasoning", 1000) == "gpt-6.1-terra"
    assert de.pick_model("coding", 1000) == "gpt-6.1-terra"


def test_input_estimate_has_a_minimum_of_one():
    assert de.estimate_input_tokens("") == 1
    assert de.estimate_input_tokens("abcdefgh") == 2


def test_route_reports_choice_and_candidates():
    result = de.route("summary", "Summarize this incident report.", 300)
    assert result["model"] == "gpt-6-luna"
    assert result["estimated_input_tokens"] >= 1
    models = {c["model"] for c in result["candidates"]}
    assert "gpt-6-luna" in models
    assert len(result["candidates"]) == len(de.TASK_MODELS["summary"])


def test_rejects_unknown_task_and_negative_usage():
    with pytest.raises(ValueError):
        de.pick_model("translation", 100)
    with pytest.raises(ValueError):
        de.estimate_cost("gpt-6-luna", -1, 0)
    with pytest.raises(ValueError):
        de.route("summary", "   ")


def test_meta_describes_the_desk():
    info = de.meta()
    assert set(info["types"]) == {"choice", "predicate", "score"}
    assert any(r["value"] == "account_access" for r in info["routes"])
    assert "gpt-6-luna" in info["models"]
