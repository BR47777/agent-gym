"""A2UI (Agent-to-User Interface) emission for the Nine-Brain Agent Gym.

The pipeline describes its result as **data**, not code: a schema-validated
catalog of components (`Column` / `Card` / `Text` / `Row`) laid out as a JSON
tree, plus a data model the components bind to with `path` pointers. The
browser turns those messages into a live UI with the official A2UI renderer
(`@a2ui/react` over `@a2ui/web_core` and the v0.9 basic catalog).

A dynamic text binding is written ``{"path": "/some/key"}`` — the v0.9 basic
catalog's `Text.text` schema is ``string | {path: string} | FunctionCall``. (An
earlier draft used ``{"@path": ...}``; the renderer rejects that form, so the
key is plain ``path`` here and in the Node twin.)


Three wire messages are emitted, exactly as the A2UI v0.9 protocol defines them:

* ``createSurface``    — allocate the surface and name its catalog
* ``updateComponents`` — the component tree (every child id defined first)
* ``updateDataModel``  — the values the components bind to

The Node twin (`agentui-node/src/a2ui.ts`) emits byte-identical messages, and
`tests/test_a2ui.py` validates them against the official `a2ui-core` schemas.

This module deliberately has no third-party imports: it builds plain JSON so the
pipeline keeps working even when the A2UI packages are not installed.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

PROTOCOL_VERSION = "v0.9"
CATALOG_ID = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json"
SURFACE_ID = "agent-run"


def _flatten(nodes: Dict[str, Dict[str, Any]], root: str) -> List[Dict[str, Any]]:
    """Return the components in the order the official builder emits them.

    A depth-first post-order walk, so every child id is defined before the
    parent that references it (mirrors the A2UI builder's flattener).
    """
    ordered: List[Dict[str, Any]] = []
    seen: set = set()

    def walk(cid: Any) -> None:
        if not isinstance(cid, str) or cid in seen:
            return
        seen.add(cid)
        node = nodes.get(cid)
        if node is None:
            return
        children = node.get("children")
        if isinstance(children, list):
            for child in children:
                walk(child)
        walk(node.get("child"))
        ordered.append(node)

    walk(root)
    return ordered


def _text(cid: str, value: Any, variant: Optional[str] = "body") -> Dict[str, Any]:
    node: Dict[str, Any] = {"id": cid, "component": "Text", "text": value}
    if variant:
        node["variant"] = variant
    return node


def _history_line(entry: Dict[str, Any]) -> str:
    score = entry.get("score")
    line = f"Round {entry.get('round')}: {entry.get('status')}"
    if score is not None:
        line += f" · score {score}"
    task = entry.get("next_task")
    if task:
        line += f" · next: {task}"
    return line


def build_run_messages(state: Dict[str, Any], history: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Build the A2UI messages for a finished run, from the pipeline state.

    The component tree is static; the textual content binds to the data model
    via ``path`` pointers. The judge and promotion-gate values start as
    placeholders and are filled in by :func:`build_governance_messages` once the
    evaluator has run, so the surface streams in progressively.
    """
    nodes: Dict[str, Dict[str, Any]] = {}

    def add(node: Dict[str, Any]) -> None:
        nodes[node["id"]] = node

    status = state.get("status") or "unknown"
    score = (state.get("evaluation") or {}).get("score")
    execution = state.get("execution") or {}
    critic = state.get("critic") or {}
    reasoning = state.get("reasoning") or {}

    answer = execution.get("result") or "(no execution result)"
    findings = list(critic.get("objections") or reasoning.get("candidate_findings") or [])
    if not findings:
        findings = ["No findings recorded."]

    finding_ids: List[str] = []
    for i, finding in enumerate(findings):
        cid = f"finding{i}"
        add(_text(cid, str(finding)))
        finding_ids.append(cid)

    history_ids: List[str] = []
    for i, entry in enumerate(history):
        cid = f"history{i}"
        add(_text(cid, _history_line(entry)))
        history_ids.append(cid)
    if not history_ids:
        add(_text("historyEmpty", "No completed rounds were recorded."))
        history_ids.append("historyEmpty")

    # Header — identity, goal, status and score.
    add(_text("title", "Nine-Brain Agent Gym · Agentic Paradise", "h2"))
    add(_text("goal", {"path": "/goal"}, "caption"))
    add(_text("statusText", {"path": "/statusText"}))
    add(_text("scoreText", {"path": "/scoreText"}))
    add({"id": "statusRow", "component": "Row", "children": ["statusText", "scoreText"]})
    add({"id": "headerCol", "component": "Column", "children": ["title", "goal", "statusRow"]})
    add({"id": "header", "component": "Card", "child": "headerCol"})

    # The execution-grounded answer.
    add(_text("answerTitle", "Execution-grounded answer", "h3"))
    add(_text("answerBody", {"path": "/answer"}))
    add({"id": "answerCol", "component": "Column", "children": ["answerTitle", "answerBody"]})
    add({"id": "answer", "component": "Card", "child": "answerCol"})

    # Findings.
    add(_text("findingsTitle", "Findings", "h3"))
    add({"id": "findingsCol", "component": "Column", "children": ["findingsTitle", *finding_ids]})
    add({"id": "findings", "component": "Card", "child": "findingsCol"})

    # Evolution history.
    add(_text("historyTitle", "Evolution history", "h3"))
    add({"id": "historyCol", "component": "Column", "children": ["historyTitle", *history_ids]})
    add({"id": "history", "component": "Card", "child": "historyCol"})

    # Judge verdict (filled in by the evaluation frame).
    add(_text("judgeTitle", "Judge verdict", "h3"))
    add(_text("judgeScoreText", {"path": "/judgeScoreText"}))
    add(_text("judgeReason", {"path": "/judgeReason"}))
    add({"id": "judgeCol", "component": "Column",
         "children": ["judgeTitle", "judgeScoreText", "judgeReason"]})
    add({"id": "judge", "component": "Card", "child": "judgeCol"})

    # Promotion gate (filled in by the governance frame).
    add(_text("govTitle", "Promotion gate", "h3"))
    add(_text("govDecision", {"path": "/govDecision"}))
    add(_text("govReasons", {"path": "/govReasons"}))
    add({"id": "govCol", "component": "Column", "children": ["govTitle", "govDecision", "govReasons"]})
    add({"id": "governance", "component": "Card", "child": "govCol"})

    add({"id": "root", "component": "Column",
         "children": ["header", "answer", "findings", "history", "judge", "governance"]})

    data = {
        "goal": state.get("goal") or "",
        "statusText": f"Status: {status}",
        "scoreText": "Score: " + ("—" if score is None else str(score)),
        "answer": answer,
        "judgeScoreText": "Awaiting evaluation…",
        "judgeReason": "",
        "govDecision": "Awaiting promotion gate…",
        "govReasons": "",
    }

    return [
        {"version": PROTOCOL_VERSION,
         "createSurface": {"surfaceId": SURFACE_ID, "catalogId": CATALOG_ID}},
        {"version": PROTOCOL_VERSION,
         "updateComponents": {"surfaceId": SURFACE_ID, "components": _flatten(nodes, "root")}},
        {"version": PROTOCOL_VERSION,
         "updateDataModel": {"surfaceId": SURFACE_ID, "path": "/", "value": data}},
    ]


def build_governance_messages(code: Dict[str, Any], judge: Dict[str, Any],
                              gate: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Build the `updateDataModel` messages that fill in the judge + gate cards."""
    del code  # the code evaluators feed the score; the judge verdict carries the text
    judge = judge or {}
    gate = gate or {}
    overall = judge.get("overall")
    failure = judge.get("failure_type") or "none"
    reasons = gate.get("reasons") or []

    def update(path: str, value: Any) -> Dict[str, Any]:
        return {"version": PROTOCOL_VERSION,
                "updateDataModel": {"surfaceId": SURFACE_ID, "path": path, "value": value}}

    return [
        update("/judgeScoreText",
               f"Judge overall: {overall if overall is not None else '—'}/5 · failure_type: {failure}"),
        update("/judgeReason", str(judge.get("reason") or "(no reason supplied)")),
        update("/govDecision", f"Decision: {gate.get('decision') or '—'}"),
        update("/govReasons", "; ".join(reasons) if reasons else "No blocking reasons."),
    ]
