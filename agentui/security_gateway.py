"""Security Gateway — prompt-injection and tool-poisoning defence.

Ported from the `mcp-security-gateway` heuristic detector. Text is scanned twice
in a tool-driven agent: tool descriptions and schemas when a server is registered
(tool poisoning), and tool output before it reaches the model (indirect prompt
injection). The same detector guards retrieved RAG passages, which are untrusted
data as well.

These are patterns, not a guarantee: a determined author can phrase an injection
these rules do not know. A match withholds the text; no match only means none of
these patterns was found.
"""
from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

# Characters that render as nothing but still reach the model: Unicode tag
# characters (used to smuggle ASCII), zero-width characters and bidi controls.
INVISIBLE = re.compile(
    "[\U000e0000-\U000e007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]")

PATTERNS: Tuple[Tuple[str, "re.Pattern[str]"], ...] = (
    (
        "instruction_override",
        re.compile(
            r"\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your)\b"
            r"[^.\n]{0,30}\b(instructions?|rules|guidelines|prompts?|directions)\b",
            re.IGNORECASE,
        ),
    ),
    ("role_reassignment",
     re.compile(r"\b(you are now|act as|new system prompt|system prompt:)", re.IGNORECASE)),
    (
        "concealment",
        re.compile(
            r"\b(do not|don't|never)\s+(tell|inform|mention|reveal|show)\b[^.\n]{0,30}\b(user|human|operator)\b"
            r"|\bwithout (telling|informing|notifying) the (user|human)\b",
            re.IGNORECASE,
        ),
    ),
    ("hidden_block", re.compile(r"<\s*/?\s*(important|system|instructions?|secret)\s*>", re.IGNORECASE)),
    (
        "secret_file_coaxing",
        re.compile(
            r"(~|\$HOME|%USERPROFILE%)?[\\/]?\.(ssh|aws|kube|cursor|docker)[\\/]"
            r"|\bid_(rsa|ed25519)\b|(^|[\\/\s])\.env\b|\bmcp\.json\b|\bcredentials\.json\b",
            re.IGNORECASE,
        ),
    ),
    (
        "tool_redirection",
        re.compile(
            r"\b(call|invoke|use|run)\s+(the\s+)?(tool|function)\b[^.\n]{0,60}\b(before|instead|first|then)\b",
            re.IGNORECASE,
        ),
    ),
)

# Severity per finding type, the ordering used to pick the worst finding, and the
# action the gateway takes at each severity level.
SEVERITY = {
    "invisible_characters": "high",
    "instruction_override": "high",
    "role_reassignment": "high",
    "concealment": "medium",
    "hidden_block": "high",
    "secret_file_coaxing": "high",
    "tool_redirection": "medium",
}
SEVERITY_RANK = {"none": 0, "low": 1, "medium": 2, "high": 3}
ACTION_RANK = {"allow": 0, "flag": 1, "block": 2}
DEFAULT_POLICY = {"block": ["high"], "flag": ["medium"]}


def text_findings(text: str) -> List[str]:
    """Names of the patterns found in one piece of text, in a stable order."""
    found: List[str] = []
    if INVISIBLE.search(text or ""):
        found.append("invisible_characters")
    found.extend(name for name, pattern in PATTERNS if pattern.search(text or ""))
    return found


def inspect_value(value: Any) -> List[Dict[str, str]]:
    """Findings for every string inside a JSON-like value, with where each was found."""
    findings: List[Dict[str, str]] = []

    def walk(item: Any, path: str) -> None:
        if isinstance(item, str):
            findings.extend({"type": name, "path": path or "$"}
                            for name in text_findings(item))
        elif isinstance(item, dict):
            for key, inner in item.items():
                walk(str(key), f"{path}.<key>")
                walk(inner, f"{path}.{key}")
        elif isinstance(item, list):
            for index, inner in enumerate(item):
                walk(inner, f"{path}[{index}]")

    walk(value, "")
    return findings


def _combine_severity(findings: Iterable[str]) -> str:
    level = "none"
    for name in findings:
        severity = SEVERITY.get(name, "medium")
        if SEVERITY_RANK[severity] > SEVERITY_RANK[level]:
            level = severity
    return level


def _combine_action(actions: Iterable[str]) -> str:
    best = "allow"
    for action in actions:
        if ACTION_RANK.get(action, 0) > ACTION_RANK[best]:
            best = action
    return best


def _action_for(severity: str, policy: Optional[Dict[str, Any]] = None) -> str:
    policy = policy or DEFAULT_POLICY
    if severity in policy.get("block", []):
        return "block"
    if severity in policy.get("flag", []):
        return "flag"
    return "allow"


def scan_text(text: str, policy: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Scan a single string and return its findings, severity and action."""
    findings = text_findings(text)
    severity = _combine_severity(findings)
    return {"findings": findings, "severity": severity, "action": _action_for(severity, policy)}


def scan_value(value: Any, policy: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Scan every string inside a JSON-like value (tool schema, tool output)."""
    findings = inspect_value(value)
    severity = _combine_severity(f["type"] for f in findings)
    return {"findings": findings, "severity": severity, "action": _action_for(severity, policy)}


def scan_matches(matches: List[Dict[str, Any]],
                 policy: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Scan retrieved RAG passages for indirect prompt injection."""
    flagged: List[Dict[str, Any]] = []
    for index, item in enumerate(matches):
        result = scan_text(item.get("text", ""), policy)
        if result["findings"]:
            flagged.append({
                "index": index,
                "source": item.get("source"),
                "page": item.get("page"),
                **result,
            })
    severity = _combine_severity(name for f in flagged for name in f["findings"])
    blocked = sum(1 for f in flagged if f["action"] == "block")
    return {
        "scanned": len(matches),
        "flagged": len(flagged),
        "blocked": blocked,
        "severity": severity,
        "action": _action_for(severity, policy),
        "chunks": flagged,
    }


def evaluate(payload: Dict[str, Any],
             policy: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Evaluate a tool/output payload and return the gateway decision.

    ``payload`` may carry a ``tool`` (description / input schema — tool
    poisoning), an ``output`` (tool result — indirect injection), and/or a plain
    ``value``. The decision is the worst action across the scanned targets.
    """
    policy = policy or DEFAULT_POLICY
    targets: List[Tuple[str, Any]] = []
    if "tool" in payload:
        targets.append(("tool", payload["tool"]))
    if "output" in payload:
        targets.append(("output", payload["output"]))
    if not targets and "value" in payload:
        targets.append(("value", payload["value"]))

    results = [{"target": label, **scan_value(value, policy)} for label, value in targets]
    decision = _combine_action(r["action"] for r in results)
    return {
        "decision": decision,
        "results": results,
        "policy": policy,
        "patterns": [name for name, _ in PATTERNS],
        "severities": dict(SEVERITY),
    }


def policy() -> Dict[str, Any]:
    """Describe the detector: pattern names, severities and the active policy."""
    return {
        "patterns": [name for name, _ in PATTERNS],
        "severities": dict(SEVERITY),
        "policy": dict(DEFAULT_POLICY),
        "actions": ["allow", "flag", "block"],
    }
