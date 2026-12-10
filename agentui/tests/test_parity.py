"""Parity + gate tests for the Nine-Brain Agent Gym (Python runtime).

Reads the shared golden fixtures in `tests/fixtures/golden.json` and asserts the
Python evaluators / governance logic match them exactly. The Node suite
(`agentui-node/test/parity.test.ts`) reads the same file, so the two runtimes are
guarded against drifting apart.
"""
import json
import sys
from pathlib import Path

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import agent_gym  # noqa: E402
import agent_telemetry  # noqa: E402
import discovery  # noqa: E402
import integrations  # noqa: E402
import music_engine  # noqa: E402
import run_history  # noqa: E402
import telemetry_engine  # noqa: E402
import voice_engine  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "golden.json"
TELEMETRY_FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "telemetry_golden.json"
VOICE_FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "voice_golden.json"
MUSIC_FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "music_golden.json"
DISCOVERY_FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "discovery_golden.json"
NODE = AGENTUI.parent / "agentui-node"
STATIC = AGENTUI / "static"
NODE_STATIC = NODE / "static"

with open(FIXTURES, "r", encoding="utf-8") as fh:
    GOLDEN = json.load(fh)

with open(TELEMETRY_FIXTURES, "r", encoding="utf-8") as fh:
    TELEMETRY_GOLDEN = json.load(fh)

with open(VOICE_FIXTURES, "r", encoding="utf-8") as fh:
    VOICE_GOLDEN = json.load(fh)

with open(MUSIC_FIXTURES, "r", encoding="utf-8") as fh:
    MUSIC_GOLDEN = json.load(fh)

with open(DISCOVERY_FIXTURES, "r", encoding="utf-8") as fh:
    DISCOVERY_GOLDEN = json.load(fh)

# The consent cases reference these four records; both runtimes seed the store
# with the same entries so the passed-in ids stay stable.
VOICE_CONSENT_STORE = [
    {"id": "c1", "subject": "a", "scopes": ["recording", "transcription"],
     "status": "active", "granted_at": "2026-01-01T00:00:00Z", "expires_at": None,
     "prev_hash": "genesis", "hash": "h1"},
    {"id": "c2", "subject": "b", "scopes": ["recording", "transcription", "training"],
     "status": "active", "granted_at": "2026-01-01T00:00:00Z", "expires_at": None,
     "prev_hash": "h1", "hash": "h2"},
    {"id": "c3", "subject": "c", "scopes": ["recording", "transcription"],
     "status": "revoked", "granted_at": "2026-01-01T00:00:00Z", "expires_at": None,
     "prev_hash": "h2", "hash": "h3"},
    {"id": "c4", "subject": "d", "scopes": ["recording", "transcription"],
     "status": "active", "granted_at": "2026-01-01T00:00:00Z", "expires_at": "2000-01-01T00:00:00Z",
     "prev_hash": "h3", "hash": "h4"},
]


@pytest.mark.parametrize("case", GOLDEN["code_cases"], ids=lambda c: c["name"])
def test_code_evaluate(case):
    assert agent_gym.code_evaluate(case["state"]) == case["expected"]


@pytest.mark.parametrize("case", GOLDEN["governance_cases"], ids=lambda c: c["name"])
def test_governance_signals(case):
    signals = agent_telemetry.governance_signals(case["code"], case["judge"], case["baseline_score"])
    for key, value in case["expected_signals"].items():
        assert signals[key] == value, f"{key}: {signals[key]!r} != {value!r}"


@pytest.mark.parametrize("case", GOLDEN["governance_cases"], ids=lambda c: c["name"])
def test_promotion_gate(case):
    signals = agent_telemetry.governance_signals(case["code"], case["judge"], case["baseline_score"])
    gate = agent_telemetry.promotion_gate(
        signals["evaluation_score"],
        signals["risk_score"],
        signals["regression_passed"],
        signals["regression_reason"],
    )
    assert gate["decision"] == case["expected_gate"]["decision"]
    assert gate["reasons"] == case["expected_gate"]["reasons"]


@pytest.mark.parametrize("case", TELEMETRY_GOLDEN["classify_cases"], ids=lambda c: c["name"])
def test_telemetry_classify(case):
    assert telemetry_engine.classify(case["metrics"]) == case["expected"]


@pytest.mark.parametrize("case", VOICE_GOLDEN["eval_cases"], ids=lambda c: c["name"])
def test_voice_evaluate(case):
    assert voice_engine.evaluate(case["conversation"]) == case["expected"]


def test_voice_benchmark():
    case = VOICE_GOLDEN["benchmark_case"]
    assert voice_engine.benchmark(case["cases"]) == case["expected"]


@pytest.mark.parametrize("case", VOICE_GOLDEN["consent_cases"], ids=lambda c: c["name"])
def test_voice_consent_check(case, tmp_path):
    path = tmp_path / "voice.json"
    path.write_text(json.dumps({"consents": VOICE_CONSENT_STORE, "sessions": [], "tasks": []}), encoding="utf-8")
    assert voice_engine.check(case["ids"], case["scopes"], str(path)) == case["expected"]


@pytest.mark.parametrize("case", MUSIC_GOLDEN["plan_cases"], ids=lambda c: c["name"])
def test_music_plan(case):
    assert music_engine.plan(case["prompt"], style=case["style"], language=case["language"],
                             duration_s=case["duration_s"]) == case["expected"]


@pytest.mark.parametrize("case", MUSIC_GOLDEN["payload_cases"], ids=lambda c: c["name"])
def test_music_provider_payload(case):
    assert music_engine.provider_payload(case["plan"], case["provider"]) == case["expected"]


@pytest.mark.parametrize("case", MUSIC_GOLDEN["eval_cases"], ids=lambda c: c["name"])
def test_music_evaluate(case):
    assert music_engine.evaluate(case["take"]) == case["expected"]


def test_run_history_roundtrip(tmp_path):
    path = str(tmp_path / "runs.json")
    assert run_history.load_runs(path) == []
    assert run_history.baseline_score(path) is None

    run_history.record_run({"evaluation_score": 0.8, "decision": "BLOCK"}, path)
    run_history.record_run({"evaluation_score": 0.95, "decision": "PROMOTE"}, path)

    assert run_history.baseline_score(path) == 0.95
    recent = run_history.recent_runs(10, path)
    assert [r["evaluation_score"] for r in recent] == [0.95, 0.8]
    assert recent[0]["id"] and recent[0]["ts"]


def test_run_history_ignores_corrupt_file(tmp_path):
    path = tmp_path / "runs.json"
    path.write_text("{ not json", encoding="utf-8")
    assert run_history.load_runs(str(path)) == []
    assert run_history.baseline_score(str(path)) is None


def test_run_history_metrics(tmp_path):
    path = str(tmp_path / "runs.json")
    assert run_history.metrics(path) == {"runs": 0, "promoted": 0, "blocked": 0,
                                         "avg_score": None, "baseline_score": None}

    run_history.record_run({"evaluation_score": 0.8, "decision": "BLOCK"}, path)
    run_history.record_run({"evaluation_score": 1.0, "decision": "PROMOTE"}, path)

    assert run_history.metrics(path) == {"runs": 2, "promoted": 1, "blocked": 1,
                                         "avg_score": 0.9, "baseline_score": 1.0}


def test_integrations_registry_is_mirrored():
    """The integration registry must be byte-identical across both runtimes."""
    py = (AGENTUI / "integrations.json").read_bytes()
    node = (NODE / "integrations.json").read_bytes()
    assert py == node, "agentui/integrations.json and agentui-node/integrations.json differ"


def test_integrations_summary_shape():
    summary = integrations.summary()
    assert set(summary) == {"version", "groups", "providers", "counts", "wired"}
    assert summary["version"]
    keys = [p["key"] for p in summary["providers"]]
    assert keys and len(keys) == len(set(keys)), "provider keys must be unique"
    for group in summary["groups"]:
        members = [p for p in summary["providers"] if p.get("group") == group["key"]]
        assert summary["counts"][group["key"]] == len(members)


def test_integrations_resolve_llm_providers():
    for spec in integrations.llm_providers():
        resolved = integrations.resolve(spec["key"])
        assert resolved["key"] == spec["key"]
        assert resolved["openai_compatible"] is True
    # An unknown key falls back to an OpenAI-shaped spec so a one-off endpoint works.
    fallback = integrations.resolve("totally-unknown")
    assert fallback["openai_compatible"] is True
    assert fallback["base_url"] == ""


# --- agent-friendly discovery surfaces --------------------------------------- #

DISCOVERY_TEMPLATES = ("llms.txt", "auth.md", "robots.txt", "security.txt")


def test_discovery_registry_is_mirrored():
    """`discovery.json` and its text templates must be byte-identical across runtimes."""
    assert (AGENTUI / "discovery.json").read_bytes() == (NODE / "discovery.json").read_bytes(), \
        "agentui/discovery.json and agentui-node/discovery.json differ"
    for name in DISCOVERY_TEMPLATES:
        py = (AGENTUI / "discovery" / name).read_bytes()
        node = (NODE / "discovery" / name).read_bytes()
        assert py == node, f"agentui/discovery/{name} and agentui-node/discovery/{name} differ"


@pytest.mark.parametrize("name", sorted(DISCOVERY_GOLDEN["documents"]))
def test_discovery_documents(name):
    """Every JSON surface renders exactly the golden document."""
    doc = discovery.document(name, DISCOVERY_GOLDEN["origin"], DISCOVERY_GOLDEN["version"])
    assert doc == DISCOVERY_GOLDEN["documents"][name]


@pytest.mark.parametrize("name", sorted(DISCOVERY_GOLDEN["text"]))
def test_discovery_text_surfaces(name):
    """Every text surface renders exactly the golden document (placeholders resolved)."""
    body = discovery.document(name, DISCOVERY_GOLDEN["origin"], DISCOVERY_GOLDEN["version"])
    assert body == DISCOVERY_GOLDEN["text"][name]
    assert "{{" not in body, "unresolved placeholder in the rendered document"


def test_discovery_surfaces_cover_the_routes():
    """Session surfaces + the MCP endpoint are all reachable by path."""
    catalog = discovery.document("ai_catalog", DISCOVERY_GOLDEN["origin"], DISCOVERY_GOLDEN["version"])
    interfaces = {i["type"] for i in catalog["interfaces"]}
    assert interfaces == {"http+openapi", "a2a", "mcp"}
    paths = discovery.document("openapi", DISCOVERY_GOLDEN["origin"],
                               DISCOVERY_GOLDEN["version"])["paths"]
    assert sum(len(ops) for ops in paths.values()) == len(discovery.load()["routes"])


def test_discovery_tools_are_read_only_and_unique():
    names = discovery.tool_names()
    assert names and len(names) == len(set(names)), "MCP tool names must be unique"
    listed = [t["name"] for t in discovery.mcp_tools_list()]
    assert listed == names
    for name in names:
        assert discovery.tool_spec(name)["read_only"] is True


def test_mcp_jsonrpc_envelope():
    """initialize / ping / tools/list / tools/call / unknown method."""
    origin, version = DISCOVERY_GOLDEN["origin"], DISCOVERY_GOLDEN["version"]
    calls = []

    def call(name, o):
        calls.append((name, o))
        return {"tool": name}

    init = discovery.mcp_message({"id": 1, "method": "initialize"}, origin, version, call)
    assert init["result"]["protocolVersion"] == discovery.MCP_PROTOCOL
    assert init["result"]["serverInfo"]["title"] == discovery.load()["identity"]["name"]
    assert discovery.mcp_message({"id": 2, "method": "ping"}, origin, version, call)["result"] == {}

    listed = discovery.mcp_message({"id": 3, "method": "tools/list"}, origin, version, call)
    assert [t["name"] for t in listed["result"]["tools"]] == discovery.tool_names()

    ok = discovery.mcp_message(
        {"id": 4, "method": "tools/call", "params": {"name": "get_benchmark"}}, origin, version, call)
    assert json.loads(ok["result"]["content"][0]["text"]) == {"tool": "get_benchmark"}
    assert ok["result"]["isError"] is False

    bad = discovery.mcp_message(
        {"id": 5, "method": "tools/call", "params": {"name": "nope"}}, origin, version, call)
    assert bad["error"]["code"] == -32602

    unknown = discovery.mcp_message({"id": 6, "method": "frobnicate"}, origin, version, call)
    assert unknown["error"]["code"] == -32601

    assert discovery.mcp_message({"method": "notifications/initialized"}, origin, version, call) is None


# --- mirror + agent-readiness guards ----------------------------------------- #


def test_static_assets_are_mirrored():
    """Every page, the shared chat panel and the A2UI bundle must be byte-identical."""
    py = {p.name: p.read_bytes() for p in STATIC.iterdir() if p.is_file()}
    node = {p.name: p.read_bytes() for p in NODE_STATIC.iterdir() if p.is_file()}
    assert set(py) == set(node), f"static file sets differ: {sorted(set(py) ^ set(node))}"
    assert py, "no static assets found"
    for name in sorted(py):
        assert py[name] == node[name], f"agentui/static/{name} and agentui-node/static/{name} differ"


def test_discovery_advertises_every_surface():
    """Every rendered surface is advertised in `links`, and every link is registry-relative."""
    links = discovery.load()["links"]
    surfaces = set(discovery.JSON_SURFACES) | set(discovery.TEXT_SURFACES)
    assert not (surfaces - set(links.values())), "a rendered surface is not advertised in `links`"
    for key, value in links.items():
        assert value.startswith("/"), f"link {key} is not registry-relative: {value}"


def test_discovery_registry_is_internally_consistent():
    """Agent-readiness audit: every cross-reference inside discovery.json resolves."""
    data = discovery.load()
    route_tags = {t["name"] for t in data["tags"]}
    schemas = set(data["schemas"])
    keys = {(r["method"], r["path"]) for r in data["routes"]}
    paths = {r["path"] for r in data["routes"]}

    ids = [r["operationId"] for r in data["routes"]]
    assert len(ids) == len(set(ids)), "operationId must be unique across routes"
    for route in data["routes"]:
        assert route["tag"] in route_tags, f"{route['path']} has unknown tag {route['tag']}"
        assert route["path"].startswith("/"), route["path"]
        if "requestBody" in route:
            assert route["requestBody"] in schemas, \
                f"{route['path']} references unknown schema {route['requestBody']}"
    assert ("POST", "/mcp") in keys, "the MCP endpoint must be declared"

    for tool in data["tools"]:
        assert (tool["method"], tool["path"]) in keys, \
            f"MCP tool {tool['name']} maps to an undeclared route {tool['method']} {tool['path']}"
        assert tool["read_only"] is True, f"MCP tool {tool['name']} must be read-only"

    cap_ids = [c["id"] for c in data["capabilities"]]
    assert len(cap_ids) == len(set(cap_ids)), "capability ids must be unique"
    for cap in data["capabilities"]:
        assert cap["endpoint"] in paths, f"capability {cap['id']} points at unknown {cap['endpoint']}"
        assert cap["tags"] and cap["examples"], f"capability {cap['id']} needs tags and examples"

    scope_ids = [s["id"] for s in data["scopes"]]
    assert len(scope_ids) == len(set(scope_ids)), "scope ids must be unique"
