"""Tests for the resource governor + budget gateway (`agentui/resource_governor.py`, B-2.5).

The Node twin (`agentui-node/test/resources.test.ts`) asserts the same acceptance
criteria against the shared golden fixture `tests/fixtures/governor_golden.json`.
"""
import json
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import pytest  # noqa: E402
import resource_governor as gov  # noqa: E402
from resource_governor import (  # noqa: E402
    DEFAULT_LIMITS,
    GovernorError,
    accrue,
    check,
    estimate_cost,
    meta,
    price_for,
    resolve_limits,
    tighten,
)

GOLDEN_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "governor_golden.json"
with open(GOLDEN_PATH, "r", encoding="utf-8") as fh:
    GOLDEN = json.load(fh)


# --------------------------------------------------------------------------- #
# Metadata (golden fixture)                                                    #
# --------------------------------------------------------------------------- #
def test_metadata_matches_golden():
    m = meta()
    assert m["default_limits"] == GOLDEN["default_limits"]
    assert m["degrade_ratio"] == GOLDEN["degrade_ratio"]
    assert m["actions"] == GOLDEN["actions"]
    assert m["scopes"] == GOLDEN["scopes"]
    assert m["prices"] == GOLDEN["prices"]
    assert m["default_price"] == GOLDEN["default_price"]
    assert gov.DEGRADE_RATIO == GOLDEN["degrade_ratio"]


def test_governor_error_is_a_value_error():
    assert issubclass(GovernorError, ValueError)


# --------------------------------------------------------------------------- #
# Pricing                                                                      #
# --------------------------------------------------------------------------- #
def test_price_for_known_and_default():
    assert price_for("gpt-4o-mini") == GOLDEN["prices"]["gpt-4o-mini"]
    assert price_for("unknown-model") == GOLDEN["default_price"]
    assert price_for(None) == GOLDEN["default_price"]


def test_estimate_cost_matches_golden():
    for case in GOLDEN["estimate_cases"]:
        cost = estimate_cost(case["model"], case["input_tokens"], case["output_tokens"])
        assert cost == case["cost"], case


# --------------------------------------------------------------------------- #
# Limits: resolve + tighten (an agent can only ever tighten)                   #
# --------------------------------------------------------------------------- #
def test_resolve_limits_later_sources_win():
    merged = resolve_limits({"max_tokens": 10000, "max_retries": 1}, {"max_tokens": 5000})
    assert merged["max_tokens"] == 5000  # workflow overrides agent
    assert merged["max_retries"] == 1
    assert merged["max_api_spend_usd"] == DEFAULT_LIMITS["max_api_spend_usd"]  # untouched default
    assert resolve_limits(None, None) == DEFAULT_LIMITS


def test_tighten_matches_golden():
    for case in GOLDEN["tighten_cases"]:
        out = tighten(case["limits"], case["requested"])
        assert out["limits"] == case["effective"], case
        assert out["clamped"] == case["clamped"], case


def test_agent_cannot_raise_platform_limits():
    out = tighten(DEFAULT_LIMITS, {"max_tokens": 999999, "max_api_spend_usd": 100.0})
    assert out["limits"]["max_tokens"] == DEFAULT_LIMITS["max_tokens"]
    assert out["limits"]["max_api_spend_usd"] == DEFAULT_LIMITS["max_api_spend_usd"]
    assert out["clamped"] == {
        "max_tokens": DEFAULT_LIMITS["max_tokens"],
        "max_api_spend_usd": DEFAULT_LIMITS["max_api_spend_usd"],
    }


# --------------------------------------------------------------------------- #
# check: allow / degrade / pause                                               #
# --------------------------------------------------------------------------- #
def test_check_matches_golden():
    for case in GOLDEN["check_cases"]:
        out = check(case["usage"], case["limits"])
        assert out["action"] == case["action"], case
        assert out["breaches"] == case["breaches"], case
        assert out["ratios"] == case["ratios"], case
        assert out["remaining"] == case["remaining"], case


def test_check_degrades_at_threshold_then_pauses():
    limits = DEFAULT_LIMITS
    assert check({"tokens": 0}, limits)["action"] == "allow"
    assert check({"tokens": int(limits["max_tokens"] * 0.8)}, limits)["action"] == "degrade"
    paused = check({"tokens": limits["max_tokens"]}, limits)
    assert paused["action"] == "pause"
    assert paused["breaches"][0]["limit"] == "max_tokens"


# --------------------------------------------------------------------------- #
# accrue                                                                       #
# --------------------------------------------------------------------------- #
def test_accrue_matches_golden():
    for case in GOLDEN["accrue_cases"]:
        assert accrue(case["usage"], case["delta"]) == case["result"], case
