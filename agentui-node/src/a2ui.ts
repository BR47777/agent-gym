/**
 * A2UI (Agent-to-User Interface) emission for the Nine-Brain Agent Gym.
 *
 * The Node twin of `agentui/a2ui_ui.py`: the pipeline describes its result as
 * data (a schema-validated component tree + a `path`-bound data model) rather
 * than code, and the browser renders it with the official A2UI renderer
 * (`@a2ui/react` over `@a2ui/web_core` and the v0.9 basic catalog).
 *
 * Both runtimes emit byte-identical messages; `test/parity.test.ts` asserts the
 * JSON here matches the shared golden fixture `tests/fixtures/a2ui_golden.json`.
 *
 * A dynamic text binding is written `{ path: "/some/key" }` — the v0.9 basic
 * catalog's `Text.text` schema is `string | { path: string } | FunctionCall`.
 * (An earlier draft used `{ "@path": ... }`; the renderer rejects that form.)
 */

export const PROTOCOL_VERSION = "v0.9";
export const CATALOG_ID = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
export const SURFACE_ID = "agent-run";

type Node = Record<string, any>;

/** Depth-first post-order walk, so every child id is defined before its parent. */
function flatten(nodes: Record<string, Node>, root: string): Node[] {
  const ordered: Node[] = [];
  const seen = new Set<string>();
  const walk = (cid: any): void => {
    if (typeof cid !== "string" || seen.has(cid)) return;
    seen.add(cid);
    const node = nodes[cid];
    if (!node) return;
    if (Array.isArray(node.children)) for (const child of node.children) walk(child);
    walk(node.child);
    ordered.push(node);
  };
  walk(root);
  return ordered;
}

function text(cid: string, value: any, variant: string | null = "body"): Node {
  const node: Node = { id: cid, component: "Text", text: value };
  if (variant) node.variant = variant;
  return node;
}

function historyLine(entry: any): string {
  const score = entry.score;
  let line = `Round ${entry.round}: ${entry.status}`;
  if (score !== null && score !== undefined) line += ` · score ${score}`;
  if (entry.next_task) line += ` · next: ${entry.next_task}`;
  return line;
}

/**
 * Build the A2UI messages for a finished run, from the pipeline state. The
 * component tree is static; content binds to the data model via `path`
 * pointers. The judge / promotion-gate values start as placeholders and are
 * filled in by `buildGovernanceMessages` once the evaluator has run.
 */
export function buildRunMessages(state: any, history: any[]): Node[] {
  const nodes: Record<string, Node> = {};
  const add = (node: Node): void => {
    nodes[node.id] = node;
  };

  const status = state.status || "unknown";
  const score = state.evaluation?.score;
  const execution = state.execution || {};
  const critic = state.critic || {};
  const reasoning = state.reasoning || {};

  const answer = execution.result || "(no execution result)";
  let findings: any[] = critic.objections?.length
    ? critic.objections
    : (reasoning.candidate_findings?.length ? reasoning.candidate_findings : []);
  if (!findings.length) findings = ["No findings recorded."];

  const findingIds: string[] = [];
  findings.forEach((finding, i) => {
    const cid = `finding${i}`;
    add(text(cid, String(finding)));
    findingIds.push(cid);
  });

  const historyIds: string[] = [];
  history.forEach((entry, i) => {
    const cid = `history${i}`;
    add(text(cid, historyLine(entry)));
    historyIds.push(cid);
  });
  if (!historyIds.length) {
    add(text("historyEmpty", "No completed rounds were recorded."));
    historyIds.push("historyEmpty");
  }

  // Header — identity, goal, status and score.
  add(text("title", "Nine-Brain Agent Gym · Agentic Paradise", "h2"));
  add(text("goal", { "path": "/goal" }, "caption"));
  add(text("statusText", { "path": "/statusText" }));
  add(text("scoreText", { "path": "/scoreText" }));
  add({ id: "statusRow", component: "Row", children: ["statusText", "scoreText"] });
  add({ id: "headerCol", component: "Column", children: ["title", "goal", "statusRow"] });
  add({ id: "header", component: "Card", child: "headerCol" });

  // The execution-grounded answer.
  add(text("answerTitle", "Execution-grounded answer", "h3"));
  add(text("answerBody", { "path": "/answer" }));
  add({ id: "answerCol", component: "Column", children: ["answerTitle", "answerBody"] });
  add({ id: "answer", component: "Card", child: "answerCol" });

  // Findings.
  add(text("findingsTitle", "Findings", "h3"));
  add({ id: "findingsCol", component: "Column", children: ["findingsTitle", ...findingIds] });
  add({ id: "findings", component: "Card", child: "findingsCol" });

  // Evolution history.
  add(text("historyTitle", "Evolution history", "h3"));
  add({ id: "historyCol", component: "Column", children: ["historyTitle", ...historyIds] });
  add({ id: "history", component: "Card", child: "historyCol" });

  // Judge verdict (filled in by the evaluation frame).
  add(text("judgeTitle", "Judge verdict", "h3"));
  add(text("judgeScoreText", { "path": "/judgeScoreText" }));
  add(text("judgeReason", { "path": "/judgeReason" }));
  add({ id: "judgeCol", component: "Column", children: ["judgeTitle", "judgeScoreText", "judgeReason"] });
  add({ id: "judge", component: "Card", child: "judgeCol" });

  // Promotion gate (filled in by the governance frame).
  add(text("govTitle", "Promotion gate", "h3"));
  add(text("govDecision", { "path": "/govDecision" }));
  add(text("govReasons", { "path": "/govReasons" }));
  add({ id: "govCol", component: "Column", children: ["govTitle", "govDecision", "govReasons"] });
  add({ id: "governance", component: "Card", child: "govCol" });

  add({
    id: "root",
    component: "Column",
    children: ["header", "answer", "findings", "history", "judge", "governance"],
  });

  const data = {
    goal: state.goal || "",
    statusText: `Status: ${status}`,
    scoreText: "Score: " + (score === null || score === undefined ? "—" : String(score)),
    answer,
    judgeScoreText: "Awaiting evaluation…",
    judgeReason: "",
    govDecision: "Awaiting promotion gate…",
    govReasons: "",
  };

  return [
    { version: PROTOCOL_VERSION, createSurface: { surfaceId: SURFACE_ID, catalogId: CATALOG_ID } },
    { version: PROTOCOL_VERSION, updateComponents: { surfaceId: SURFACE_ID, components: flatten(nodes, "root") } },
    { version: PROTOCOL_VERSION, updateDataModel: { surfaceId: SURFACE_ID, path: "/", value: data } },
  ];
}

/** The `updateDataModel` messages that fill in the judge + promotion-gate cards. */
export function buildGovernanceMessages(code: any, judge: any, gate: any): Node[] {
  void code; // the code evaluators feed the score; the judge verdict carries the text
  judge = judge || {};
  gate = gate || {};
  const overall = judge.overall;
  const failure = judge.failure_type || "none";
  const reasons = gate.reasons || [];
  const update = (path: string, value: any): Node => ({
    version: PROTOCOL_VERSION,
    updateDataModel: { surfaceId: SURFACE_ID, path, value },
  });
  return [
    update("/judgeScoreText", `Judge overall: ${overall === undefined || overall === null ? "—" : overall}/5 · failure_type: ${failure}`),
    update("/judgeReason", String(judge.reason || "(no reason supplied)")),
    update("/govDecision", `Decision: ${gate.decision || "—"}`),
    update("/govReasons", reasons.length ? reasons.join("; ") : "No blocking reasons."),
  ];
}
