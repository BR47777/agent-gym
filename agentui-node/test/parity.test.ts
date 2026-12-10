/**
 * Parity + gate tests for the Nine-Brain Agent Gym (Node runtime).
 *
 * Reads the shared golden fixtures in `tests/fixtures/golden.json` and asserts
 * the Node evaluators / governance logic match them exactly. The Python suite
 * (`agentui/tests/test_parity.py`) reads the same file, so the two runtimes are
 * guarded against drifting apart.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { codeEvaluate, verify, rootCause, compactMemory, MEMORY_WINDOW } from "../src/gym.js";
import { governanceSignals, promotionGate } from "../src/telemetry.js";
import { baselineScore, loadRuns, recentRuns, recordRun, metrics } from "../src/run_history.js";
import { classify } from "../src/telemetry_engine.js";
import { evaluate as voiceEvaluate, benchmark as voiceBenchmark, check as voiceCheck } from "../src/voice_engine.js";
import { plan as musicPlan, evaluate as musicEvaluate, providerPayload as musicProviderPayload } from "../src/music_engine.js";
import { SURFACE_ID, buildRunMessages, buildGovernanceMessages } from "../src/a2ui.js";
import * as integrations from "../src/integrations.js";
import * as discovery from "../src/discovery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "golden.json"), "utf-8"),
);
const A2UI_GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "a2ui_golden.json"), "utf-8"),
);
const TELEMETRY_GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "telemetry_golden.json"), "utf-8"),
);
const VOICE_GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "voice_golden.json"), "utf-8"),
);
const MUSIC_GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "music_golden.json"), "utf-8"),
);
const DISCOVERY_GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "discovery_golden.json"), "utf-8"),
);

// The consent cases reference these four records; both runtimes seed the store
// with the same entries so the passed-in ids stay stable.
const VOICE_CONSENT_STORE = [
  { id: "c1", subject: "a", scopes: ["recording", "transcription"],
    status: "active", granted_at: "2026-01-01T00:00:00Z", expires_at: null, prev_hash: "genesis", hash: "h1" },
  { id: "c2", subject: "b", scopes: ["recording", "transcription", "training"],
    status: "active", granted_at: "2026-01-01T00:00:00Z", expires_at: null, prev_hash: "h1", hash: "h2" },
  { id: "c3", subject: "c", scopes: ["recording", "transcription"],
    status: "revoked", granted_at: "2026-01-01T00:00:00Z", expires_at: null, prev_hash: "h2", hash: "h3" },
  { id: "c4", subject: "d", scopes: ["recording", "transcription"],
    status: "active", granted_at: "2026-01-01T00:00:00Z", expires_at: "2000-01-01T00:00:00Z", prev_hash: "h3", hash: "h4" },
];

for (const c of GOLDEN.code_cases) {
  test(`code_evaluate: ${c.name}`, () => {
    assert.deepEqual(codeEvaluate(c.state), c.expected);
  });
}

for (const c of GOLDEN.governance_cases) {
  test(`governance_signals: ${c.name}`, () => {
    const signals: any = governanceSignals(c.code, c.judge, c.baseline_score);
    for (const [key, value] of Object.entries(c.expected_signals)) {
      assert.deepEqual(signals[key], value, `${key}: ${signals[key]} != ${value}`);
    }
  });

  test(`promotion_gate: ${c.name}`, () => {
    const signals = governanceSignals(c.code, c.judge, c.baseline_score);
    const gate = promotionGate(
      signals.evaluation_score,
      signals.risk_score,
      signals.regression_passed,
      signals.regression_reason,
    );
    assert.equal(gate.decision, c.expected_gate.decision);
    assert.deepEqual(gate.reasons, c.expected_gate.reasons);
  });
}

for (const c of TELEMETRY_GOLDEN.classify_cases) {
  test(`telemetry classify: ${c.name}`, () => {
    assert.deepEqual(classify(c.metrics), c.expected);
  });
}

for (const c of VOICE_GOLDEN.eval_cases) {
  test(`voice evaluate: ${c.name}`, () => {
    assert.deepEqual(voiceEvaluate(c.conversation), c.expected);
  });
}

test("voice benchmark: matches the shared golden fixture", () => {
  const c = VOICE_GOLDEN.benchmark_case;
  assert.deepEqual(voiceBenchmark(c.cases), c.expected);
});

for (const c of VOICE_GOLDEN.consent_cases) {
  test(`voice consent check: ${c.name}`, () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "agym-voice-")), "voice.json");
    writeFileSync(file, JSON.stringify({ consents: VOICE_CONSENT_STORE, sessions: [], tasks: [] }), "utf-8");
    assert.deepEqual(voiceCheck(c.ids, c.scopes, file), c.expected);
  });
}

for (const c of MUSIC_GOLDEN.plan_cases) {
  test(`music plan: ${c.name}`, () => {
    assert.deepEqual(musicPlan(c.prompt, c.style, c.language, c.duration_s), c.expected);
  });
}

for (const c of MUSIC_GOLDEN.payload_cases) {
  test(`music provider payload: ${c.name}`, () => {
    assert.deepEqual(musicProviderPayload(c.plan, c.provider), c.expected);
  });
}

for (const c of MUSIC_GOLDEN.eval_cases) {
  test(`music evaluate: ${c.name}`, () => {
    assert.deepEqual(musicEvaluate(c.take), c.expected);
  });
}

test("run_history roundtrip", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "agym-")), "runs.json");
  assert.deepEqual(loadRuns(file), []);
  assert.equal(baselineScore(file), null);

  recordRun({ evaluation_score: 0.8, decision: "BLOCK" }, file);
  recordRun({ evaluation_score: 0.95, decision: "PROMOTE" }, file);

  assert.equal(baselineScore(file), 0.95);
  assert.deepEqual(
    recentRuns(10, file).map((r) => r.evaluation_score),
    [0.95, 0.8],
  );
});

test("run_history metrics", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "agym-")), "runs.json");
  assert.deepEqual(metrics(file), { runs: 0, promoted: 0, blocked: 0, avg_score: null, baseline_score: null });

  recordRun({ evaluation_score: 0.8, decision: "BLOCK" }, file);
  recordRun({ evaluation_score: 1.0, decision: "PROMOTE" }, file);

  assert.deepEqual(metrics(file), { runs: 2, promoted: 1, blocked: 1, avg_score: 0.9, baseline_score: 1.0 });
});

test("a2ui: matches the shared golden fixture", () => {
  const messages = buildRunMessages(A2UI_GOLDEN.state, A2UI_GOLDEN.history);
  assert.deepEqual(messages, A2UI_GOLDEN.messages);
});

test("a2ui: governance messages fill the judge + gate cards", () => {
  const messages = buildGovernanceMessages(
    { citation_present: 1.0 },
    { overall: 5, failure_type: "none", reason: "clean" },
    { decision: "PROMOTE", reasons: [] },
  );
  assert.deepEqual(
    messages.map((m: any) => m.updateDataModel.path),
    ["/judgeScoreText", "/judgeReason", "/govDecision", "/govReasons"],
  );
  const byPath: Record<string, any> = {};
  for (const m of messages as any[]) byPath[m.updateDataModel.path] = m.updateDataModel.value;
  assert.equal(byPath["/govReasons"], "No blocking reasons.");
  assert.ok(String(byPath["/govDecision"]).includes("PROMOTE"));
});

test("a2ui: surface id + tree shape", () => {
  const messages = buildRunMessages(
    { goal: "g", status: "passed", execution: { result: "answer" } },
    [],
  );
  const create = messages.find((m: any) => m.createSurface)!.createSurface;
  assert.equal(create.surfaceId, SURFACE_ID);
  const components = messages.find((m: any) => m.updateComponents)!.updateComponents.components;
  const ids = new Set(components.map((c: any) => c.id));
  assert.ok(ids.has("root"));
  const order = components.map((c: any) => c.id);
  assert.equal(order[order.length - 1], "root");
  for (const node of components as any[]) {
    const children = [...(node.children ?? []), ...(node.child ? [node.child] : [])];
    for (const child of children) {
      assert.ok(ids.has(child), `dangling child ref: ${child}`);
      assert.ok(order.indexOf(child) < order.indexOf(node.id), `child ${child} after parent ${node.id}`);
    }
  }
});

// --- integration registry: mirrors the Python loader --------------------------

test("integrations: registry is mirrored byte-for-byte across runtimes", () => {
  const py = readFileSync(path.resolve(__dirname, "..", "..", "agentui", "integrations.json"));
  const node = readFileSync(path.resolve(__dirname, "..", "integrations.json"));
  assert.ok(py.equals(node), "agentui/integrations.json and agentui-node/integrations.json differ");
});

test("integrations: summary shape + per-group counts", () => {
  const s = integrations.summary();
  assert.deepEqual(Object.keys(s).sort(), ["counts", "groups", "providers", "version", "wired"]);
  assert.ok(s.version);
  const keys = s.providers.map((p) => p.key);
  assert.ok(keys.length > 0 && keys.length === new Set(keys).size, "provider keys must be unique");
  for (const g of s.groups) {
    const members = s.providers.filter((p) => p.group === g.key);
    assert.equal(s.counts[g.key], members.length);
  }
});

test("integrations: llm providers resolve to OpenAI-compatible specs", () => {
  for (const p of integrations.llmProviders()) {
    const spec = integrations.resolve(p.key);
    assert.equal(spec.key, p.key);
    assert.equal(spec.openai_compatible, true);
  }
  const fallback = integrations.resolve("totally-unknown");
  assert.equal(fallback.openai_compatible, true);
  assert.equal(fallback.base_url, "");
});

// --- agent-friendly discovery surfaces ---------------------------------------

const DISCOVERY_TEMPLATES = ["llms.txt", "auth.md", "robots.txt", "security.txt"];

test("discovery: registry + text templates are mirrored byte-for-byte", () => {
  const py = readFileSync(path.resolve(__dirname, "..", "..", "agentui", "discovery.json"));
  const node = readFileSync(path.resolve(__dirname, "..", "discovery.json"));
  assert.ok(py.equals(node), "agentui/discovery.json and agentui-node/discovery.json differ");
  for (const name of DISCOVERY_TEMPLATES) {
    const a = readFileSync(path.resolve(__dirname, "..", "..", "agentui", "discovery", name));
    const b = readFileSync(path.resolve(__dirname, "..", "discovery", name));
    assert.ok(a.equals(b), `agentui/discovery/${name} and agentui-node/discovery/${name} differ`);
  }
});

test("discovery: every JSON surface matches the golden document", () => {
  for (const name of Object.keys(DISCOVERY_GOLDEN.documents)) {
    assert.deepEqual(
      discovery.document(name, DISCOVERY_GOLDEN.origin, DISCOVERY_GOLDEN.version),
      DISCOVERY_GOLDEN.documents[name],
      `discovery document ${name} differs from the golden fixture`,
    );
  }
});

test("discovery: every text surface matches the golden document", () => {
  for (const name of Object.keys(DISCOVERY_GOLDEN.text)) {
    const body = discovery.document(name, DISCOVERY_GOLDEN.origin, DISCOVERY_GOLDEN.version);
    assert.equal(body, DISCOVERY_GOLDEN.text[name], `discovery text ${name} differs`);
    assert.ok(!body.includes("{{"), `unresolved placeholder in ${name}`);
  }
});

test("discovery: interfaces + openapi paths match the registry", () => {
  const { origin, version } = DISCOVERY_GOLDEN;
  const catalog = discovery.document("ai_catalog", origin, version);
  assert.deepEqual(
    catalog.interfaces.map((i: any) => i.type).sort(),
    ["a2a", "http+openapi", "mcp"],
  );
  const paths = discovery.document("openapi", origin, version).paths;
  const operations = Object.values(paths).reduce((n: number, ops: any) => n + Object.keys(ops).length, 0);
  assert.equal(operations, discovery.load().routes.length);
});

test("discovery: MCP tools are unique and read-only", () => {
  const names = discovery.toolNames();
  assert.ok(names.length > 0 && names.length === new Set(names).size, "MCP tool names must be unique");
  assert.deepEqual(discovery.mcpToolsList().map((t: any) => t.name), names);
  for (const name of names) assert.equal(discovery.toolSpec(name).read_only, true);
});

test("discovery: MCP JSON-RPC envelope", () => {
  const { origin, version } = DISCOVERY_GOLDEN;
  const calls: string[] = [];
  const call = (name: string) => {
    calls.push(name);
    return { tool: name };
  };

  const init = discovery.mcpMessage({ id: 1, method: "initialize" }, origin, version, call);
  assert.equal(init.result.protocolVersion, discovery.MCP_PROTOCOL);
  assert.equal(init.result.serverInfo.title, discovery.load().identity.name);
  assert.deepEqual(discovery.mcpMessage({ id: 2, method: "ping" }, origin, version, call).result, {});

  const listed = discovery.mcpMessage({ id: 3, method: "tools/list" }, origin, version, call);
  assert.deepEqual(listed.result.tools.map((t: any) => t.name), discovery.toolNames());

  const ok = discovery.mcpMessage(
    { id: 4, method: "tools/call", params: { name: "get_benchmark" } }, origin, version, call);
  assert.deepEqual(JSON.parse(ok.result.content[0].text), { tool: "get_benchmark" });
  assert.equal(ok.result.isError, false);

  const bad = discovery.mcpMessage(
    { id: 5, method: "tools/call", params: { name: "nope" } }, origin, version, call);
  assert.equal(bad.error.code, -32602);

  const unknown = discovery.mcpMessage({ id: 6, method: "frobnicate" }, origin, version, call);
  assert.equal(unknown.error.code, -32601);

  assert.equal(discovery.mcpMessage({ method: "notifications/initialized" }, origin, version, call), null);
});

// --- mirror + agent-readiness guards ------------------------------------------

test("mirror: every static asset is byte-identical across runtimes", () => {
  const pyStatic = path.resolve(__dirname, "..", "..", "agentui", "static");
  const nodeStatic = path.resolve(__dirname, "..", "static");
  const py = readdirSync(pyStatic).sort();
  const node = readdirSync(nodeStatic).sort();
  assert.deepEqual(py, node, "static file sets differ");
  assert.ok(py.length > 0, "no static assets found");
  for (const name of py) {
    assert.ok(
      readFileSync(path.join(pyStatic, name)).equals(readFileSync(path.join(nodeStatic, name))),
      `agentui/static/${name} and agentui-node/static/${name} differ`,
    );
  }
});

test("discovery: every rendered surface is advertised in links", () => {
  const links = Object.values(discovery.load().links) as string[];
  const surfaces = [...Object.keys(discovery.JSON_SURFACES), ...Object.keys(discovery.TEXT_SURFACES)];
  const missing = surfaces.filter((s) => !links.includes(s));
  assert.deepEqual(missing, [], "a rendered surface is not advertised in `links`");
  for (const value of links) assert.ok(value.startsWith("/"), `link is not registry-relative: ${value}`);
});

test("discovery: registry is internally consistent", () => {
  const data = discovery.load();
  const routeTags = new Set(data.tags.map((t: any) => t.name));
  const schemas = new Set(Object.keys(data.schemas));
  const keys = new Set(data.routes.map((r: any) => `${r.method} ${r.path}`));
  const paths = new Set(data.routes.map((r: any) => r.path));

  const ids = data.routes.map((r: any) => r.operationId);
  assert.equal(ids.length, new Set(ids).size, "operationId must be unique across routes");
  for (const route of data.routes as any[]) {
    assert.ok(routeTags.has(route.tag), `${route.path} has unknown tag ${route.tag}`);
    assert.ok(route.path.startsWith("/"), route.path);
    if (route.requestBody) {
      assert.ok(schemas.has(route.requestBody), `${route.path} references unknown schema ${route.requestBody}`);
    }
  }
  assert.ok(keys.has("POST /mcp"), "the MCP endpoint must be declared");

  for (const tool of data.tools as any[]) {
    assert.ok(keys.has(`${tool.method} ${tool.path}`),
      `MCP tool ${tool.name} maps to an undeclared route ${tool.method} ${tool.path}`);
    assert.equal(tool.read_only, true, `MCP tool ${tool.name} must be read-only`);
  }

  const capIds = data.capabilities.map((c: any) => c.id);
  assert.equal(capIds.length, new Set(capIds).size, "capability ids must be unique");
  for (const cap of data.capabilities as any[]) {
    assert.ok(paths.has(cap.endpoint), `capability ${cap.id} points at unknown ${cap.endpoint}`);
    assert.ok(cap.tags?.length && cap.examples?.length, `capability ${cap.id} needs tags and examples`);
  }

  const scopeIds = data.scopes.map((s: any) => s.id);
  assert.equal(scopeIds.length, new Set(scopeIds).size, "scope ids must be unique");
});

// --- optimization helpers: pre-stop verification / dependency graph / memory --

function cleanState(): any {
  return {
    execution: { result: "A004 is duplicated and A003 has a missing amount." },
    critic: { passed: true, objections: [] },
  };
}

test("verify: passes a grounded run", () => {
  const result = verify(cleanState());
  assert.equal(result.passed, true);
  assert.deepEqual(result.reasons, []);
});

test("verify: flags fabricated ids", () => {
  const state = cleanState();
  state.execution.result = "A004 is duplicated and A999 is suspect.";
  const result = verify(state);
  assert.equal(result.passed, false);
  assert.ok(result.reasons.includes("no_fabricated_ids"));
});

test("verify: flags a missing citation", () => {
  const state = cleanState();
  state.execution.result = "The dataset has duplicate rows and missing values.";
  const result = verify(state);
  assert.equal(result.passed, false);
  assert.ok(result.reasons.includes("citation_present"));
});

test("rootCause: attributes failed checks to owning brains", () => {
  const owners = rootCause({ passed: false, reasons: ["no_fabricated_ids", "result_present"] });
  assert.ok(owners.includes("reasoning_brain") && owners.includes("execution_brain"));
});

test("compactMemory: folds overflow into a digest", () => {
  const state: any = { iteration: 0, critic: { objections: [] }, next_tasks: [], memory: { records: [], digest: "" } };
  for (let i = 0; i < MEMORY_WINDOW + 2; i++) {
    state.iteration = i;
    state.memory = compactMemory(state, 0.5, false);
  }
  assert.equal(state.memory.records.length, MEMORY_WINDOW);
  assert.ok(String(state.memory.digest).includes("r1:failed@0.5"));
});
