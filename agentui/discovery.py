"""Agent-friendly discovery surfaces.

One load of `discovery.json` (the single source of truth, byte-identical with the
Node runtime) that answers the questions an agent asks before it calls anything:

    Find me  -> /.well-known/ai-catalog.json, /.well-known/agent-card.json
    Read me  -> /llms.txt, /openapi.json, /robots.txt
    Use me   -> POST /mcp (MCP JSON-RPC: initialize, tools/list, tools/call, ping)
    Trust me -> /auth.md, /.well-known/oauth-authorization-server,
                /.well-known/oauth-protected-resource, /.well-known/security.txt

Every document is assembled here (the JSON ones from the data, the text ones from
the templates in `discovery/`) and mirrored by `agentui-node/src/discovery.ts`.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Optional

BASE = Path(__file__).resolve().parent
REGISTRY_PATH = BASE / "discovery.json"
DOCS_DIR = BASE / "discovery"

MCP_PROTOCOL = "2025-06-18"

# path -> document name, for the JSON surfaces.
JSON_SURFACES: dict[str, str] = {
    "/.well-known/ai-catalog.json": "ai_catalog",
    "/.well-known/agent-card.json": "agent_card",
    "/.well-known/mcp.json": "mcp",
    "/.well-known/oauth-authorization-server": "oauth_authorization_server",
    "/.well-known/oauth-protected-resource": "oauth_protected_resource",
    "/openapi.json": "openapi",
    "/api/discovery": "meta",
}

# path -> (document name, media type, template file), for the text surfaces.
TEXT_SURFACES: dict[str, tuple[str, str, str]] = {
    "/llms.txt": ("llms_txt", "text/plain; charset=utf-8", "llms.txt"),
    "/auth.md": ("auth_md", "text/markdown; charset=utf-8", "auth.md"),
    "/robots.txt": ("robots_txt", "text/plain; charset=utf-8", "robots.txt"),
    "/.well-known/security.txt": ("security_txt", "text/plain; charset=utf-8", "security.txt"),
}

# document name -> template file (the text surfaces, keyed by name).
TEXT_SURFACES_NAME_TO_FILE: dict[str, str] = {v[0]: v[2] for v in TEXT_SURFACES.values()}

_CACHE: Optional[dict[str, Any]] = None
_PLACEHOLDER = re.compile(r"\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}")


def load(path: Path | str = REGISTRY_PATH) -> dict:
    """Load and cache the discovery data (identity, links, capabilities, routes)."""
    global _CACHE
    if _CACHE is None or Path(path) != REGISTRY_PATH:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        for key in ("capabilities", "tools", "routes", "scopes", "tags"):
            data.setdefault(key, [])
        data.setdefault("schemas", {})
        if path == REGISTRY_PATH:
            _CACHE = data
        return data
    return _CACHE


def _abs(origin: str, path: str) -> str:
    """Absolute URL for a registry-relative path."""
    return origin.rstrip("/") + path


def _resolve(ctx: dict, dotted: str) -> str:
    cur: Any = ctx
    for part in dotted.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return ""
    return str(cur)


def render(template: str, ctx: dict) -> str:
    """Substitute `{{ dotted.path }}` placeholders from `ctx`."""
    return _PLACEHOLDER.sub(lambda m: _resolve(ctx, m.group(1)), template)


def _ctx(origin: str, version: str) -> dict:
    data = load()
    return {
        "origin": origin.rstrip("/"),
        "version": version,
        "identity": data["identity"],
        "links": {k: _abs(origin, v) for k, v in data["links"].items()},
    }


def _text(name: str, origin: str, version: str) -> str:
    filename = TEXT_SURFACES_NAME_TO_FILE[name]
    raw = (DOCS_DIR / filename).read_text(encoding="utf-8")
    return render(raw, _ctx(origin, version))


# --- JSON documents ---------------------------------------------------------


def ai_catalog(origin: str, version: str) -> dict:
    """`/.well-known/ai-catalog.json` — the machine-readable service catalog."""
    d = load()
    ident = d["identity"]
    links = d["links"]
    return {
        "schema": "https://agents.md/schemas/ai-catalog/1",
        "name": ident["name"],
        "alternate_name": ident["alt_name"],
        "description": ident["description"],
        "version": version,
        "publisher": {"name": ident["publisher"],
                      "contact": {"name": ident["contact"]["name"], "email": ident["contact"]["email"]}},
        "homepage": _abs(origin, links["homepage"]),
        "repository": ident["repo"],
        "license": ident["license"],
        "contact": ident["contact"],
        "capabilities": d["capabilities"],
        "interfaces": [
            {"type": "http+openapi", "url": _abs(origin, links["openapi"]),
             "description": "REST API described by OpenAPI 3.1."},
            {"type": "a2a", "url": _abs(origin, links["agent_card"]),
             "description": "Agent-to-agent capability descriptor (agent card)."},
            {"type": "mcp", "url": _abs(origin, links["mcp_endpoint"]),
             "description": "Model Context Protocol JSON-RPC endpoint."},
        ],
        "discovery": {
            "ai_catalog": _abs(origin, links["ai_catalog"]),
            "agent_card": _abs(origin, links["agent_card"]),
            "mcp_manifest": _abs(origin, links["mcp_manifest"]),
            "openapi": _abs(origin, links["openapi"]),
            "llms_txt": _abs(origin, links["docs"]),
            "auth": _abs(origin, links["auth"]),
            "robots": _abs(origin, links["robots"]),
            "security_txt": _abs(origin, links["security_txt"]),
        },
        "auth": {
            "documentation": _abs(origin, links["auth"]),
            "authorization_server": _abs(origin, links["oauth_authorization_server"]),
            "protected_resource": _abs(origin, links["oauth_protected_resource"]),
            "scopes": [s["id"] for s in d["scopes"]],
        },
    }


def agent_card(origin: str, version: str) -> dict:
    """`/.well-known/agent-card.json` — A2A capability descriptor."""
    d = load()
    ident = d["identity"]
    links = d["links"]
    return {
        "protocolVersion": "0.3.0",
        "name": ident["name"],
        "description": ident["description"],
        "url": origin.rstrip("/"),
        "version": version,
        "provider": {"organization": ident["publisher"], "url": _abs(origin, links["homepage"])},
        "documentationUrl": _abs(origin, links["docs"]),
        "capabilities": {"streaming": True, "pushNotifications": False, "stateTransitionHistory": True},
        "defaultInputModes": ["text/plain", "application/json"],
        "defaultOutputModes": ["text/plain", "application/json"],
        "additionalInterfaces": [
            {"transport": "http+openapi", "url": _abs(origin, links["openapi"])},
            {"transport": "mcp", "url": _abs(origin, links["mcp_endpoint"])},
        ],
        "skills": [
            {"id": c["id"], "name": c["label"], "description": c["summary"],
             "tags": c["tags"], "examples": c["examples"]}
            for c in d["capabilities"]
        ],
    }


def mcp(origin: str, version: str) -> dict:
    """`/.well-known/mcp.json` — Model Context Protocol server manifest."""
    d = load()
    ident = d["identity"]
    links = d["links"]
    tools = [
        {
            "name": t["name"],
            "description": t["description"],
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": True},
            "annotations": {"readOnlyHint": bool(t.get("read_only", True))},
            "x-http": {"method": t["method"], "path": t["path"]},
        }
        for t in d["tools"]
    ]
    resources = [
        {"uri": _abs(origin, links["ai_catalog"]), "name": "ai-catalog", "mimeType": "application/json"},
        {"uri": _abs(origin, links["agent_card"]), "name": "agent-card", "mimeType": "application/json"},
        {"uri": _abs(origin, links["openapi"]), "name": "openapi", "mimeType": "application/json"},
        {"uri": _abs(origin, links["docs"]), "name": "llms.txt", "mimeType": "text/plain"},
    ]
    return {
        "schema": "https://modelcontextprotocol.io/schemas/server-manifest/1",
        "protocolVersion": MCP_PROTOCOL,
        "serverInfo": {"name": "bazai-paradise", "title": ident["name"], "version": version},
        "description": ident["description"],
        "homepage": _abs(origin, links["homepage"]),
        "repository": ident["repo"],
        "transport": {"type": "http", "url": _abs(origin, links["mcp_endpoint"]), "jsonrpc": True},
        "capabilities": {"tools": {"listChanged": False},
                         "resources": {"subscribe": False, "listChanged": False}},
        "tools": tools,
        "resources": resources,
    }


def oauth_authorization_server(origin: str, version: str) -> dict:
    """`/.well-known/oauth-authorization-server` (RFC 8414) + CIMD support."""
    d = load()
    links = d["links"]
    return {
        "issuer": origin.rstrip("/"),
        "token_endpoint": _abs(origin, "/api/wallet/login"),
        "grant_types_supported": ["client_credentials"],
        "token_endpoint_auth_methods_supported": ["none", "client_secret_post"],
        "code_challenge_methods_supported": ["S256"],
        "scopes_supported": [s["id"] for s in d["scopes"]],
        "client_id_metadata_document_supported": True,
        "service_documentation": _abs(origin, links["auth"]),
        "resource_documentation": _abs(origin, links["docs"]),
        "bazai_status": "pilot",
        "bazai_note": ("The token endpoint is the Trust Fabric identity service: "
                       "POST /api/wallet/login returns a short-lived HS256 JWT. The interactive "
                       "authorization-code endpoints are reserved; per-request provider keys are "
                       "passed in the JSON body (see /auth.md)."),
    }


def oauth_protected_resource(origin: str, version: str) -> dict:
    """`/.well-known/oauth-protected-resource` (RFC 9728)."""
    d = load()
    links = d["links"]
    return {
        "resource": origin.rstrip("/"),
        "resource_name": d["identity"]["name"],
        "authorization_servers": [origin.rstrip("/")],
        "bearer_methods_supported": ["header"],
        "scopes_supported": [s["id"] for s in d["scopes"]],
        "resource_documentation": _abs(origin, links["auth"]),
    }


def _path_params(path: str) -> list[dict]:
    return [
        {"name": m.group(1), "in": "path", "required": True, "schema": {"type": "string"}}
        for m in re.finditer(r"\{([^}]+)\}", path)
    ]


def openapi(origin: str, version: str) -> dict:
    """`/openapi.json` — OpenAPI 3.1 description of the public API."""
    d = load()
    ident = d["identity"]
    paths: dict[str, dict] = {}
    for r in d["routes"]:
        op: dict[str, Any] = {
            "operationId": r["operationId"],
            "tags": [r["tag"]],
            "summary": r["summary"],
            "responses": {
                "200": {"description": "Successful response."},
                "default": {"$ref": "#/components/responses/Error"},
            },
        }
        params = _path_params(r["path"])
        if params:
            op["parameters"] = params
        if r["method"] != "GET":
            schema = ({"$ref": "#/components/schemas/" + r["requestBody"]}
                      if r.get("requestBody") else {"type": "object"})
            op["requestBody"] = {"required": True,
                                 "content": {"application/json": {"schema": schema}}}
        paths.setdefault(r["path"], {})[r["method"].lower()] = op
    return {
        "openapi": "3.1.0",
        "info": {
            "title": ident["name"],
            "version": version,
            "description": ident["description"],
            "contact": {"name": ident["contact"]["name"], "email": ident["contact"]["email"],
                        "url": _abs(origin, "/")},
            "license": {"name": ident["license"],
                        "url": "https://www.apache.org/licenses/LICENSE-2.0"},
        },
        "servers": [{"url": origin.rstrip("/")}],
        "tags": d["tags"],
        "paths": paths,
        "components": {
            "schemas": d["schemas"],
            "responses": {
                "Error": {"description": "Error response.",
                          "content": {"application/json": {"schema": {
                              "type": "object", "properties": {"detail": {}}}}}},
            },
            "securitySchemes": {
                "bearerAuth": {"type": "http", "scheme": "bearer", "bearerFormat": "JWT",
                               "description": "Trust Fabric identity JWT from POST /api/wallet/login."},
            },
        },
        "security": [{}, {"bearerAuth": []}],
        "externalDocs": {"description": "Authentication for agents", "url": _abs(origin, "/auth.md")},
    }


def meta(origin: str, version: str) -> dict:
    """`/api/discovery` — a JSON index of every discovery surface."""
    d = load()
    ident = d["identity"]
    surfaces = [
        {"path": p, "media_type": "application/json",
         "description": name.replace("_", " ")} for p, name in JSON_SURFACES.items()
    ] + [
        {"path": p, "media_type": mt, "description": name.replace("_", " ")}
        for p, (name, mt, _f) in TEXT_SURFACES.items()
    ] + [
        {"path": "/mcp", "media_type": "application/json",
         "description": "MCP JSON-RPC endpoint (initialize, tools/list, tools/call, ping)"},
    ]
    return {
        "ok": True,
        "name": ident["name"],
        "version": version,
        "description": ident["description"],
        "repo": ident["repo"],
        "contact": ident["contact"],
        "surfaces": surfaces,
        "scopes": [s["id"] for s in d["scopes"]],
        "capabilities": [c["id"] for c in d["capabilities"]],
        "tools": [t["name"] for t in d["tools"]],
        "counts": {
            "capabilities": len(d["capabilities"]),
            "tools": len(d["tools"]),
            "scopes": len(d["scopes"]),
            "endpoints": len(d["routes"]),
        },
    }


def document(name: str, origin: str, version: str) -> Any:
    """Render one document by name (JSON dict or text string)."""
    if name in TEXT_SURFACES_NAME_TO_FILE:
        return _text(name, origin, version)
    builder = DOCUMENTS.get(name)
    if builder is None:
        raise KeyError(name)
    return builder(origin, version)


def tool_names() -> list[str]:
    """The names of the tools exposed over MCP (and in the manifest)."""
    return [t["name"] for t in load()["tools"]]


def tool_spec(name: str) -> dict | None:
    for t in load()["tools"]:
        if t["name"] == name:
            return t
    return None


def mcp_tools_list() -> list[dict]:
    """The tool descriptors returned by the MCP `tools/list` method."""
    return [
        {
            "name": t["name"],
            "description": t["description"],
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": True},
            "annotations": {"readOnlyHint": bool(t.get("read_only", True))},
        }
        for t in load()["tools"]
    ]


def mcp_response(req_id: Any, result: Any) -> dict:
    """A JSON-RPC success envelope."""
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def mcp_error(req_id: Any, code: int, message: str) -> dict:
    """A JSON-RPC error envelope."""
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def mcp_message(message: dict, origin: str, version: str, call) -> Optional[dict]:
    """Handle one MCP JSON-RPC message; returns None for notifications.

    `call(name, origin)` resolves a known tool name to its result payload — the
    server supplies it so this module stays free of the engine imports.
    """
    req_id = message.get("id")
    method = message.get("method")
    if method == "initialize":
        return mcp_response(req_id, {
            "protocolVersion": MCP_PROTOCOL,
            "capabilities": {"tools": {"listChanged": False},
                             "resources": {"subscribe": False, "listChanged": False}},
            "serverInfo": {"name": "bazai-paradise", "title": load()["identity"]["name"],
                           "version": version},
        })
    if method == "ping":
        return mcp_response(req_id, {})
    if method == "tools/list":
        return mcp_response(req_id, {"tools": mcp_tools_list()})
    if method == "tools/call":
        params = message.get("params") or {}
        name = params.get("name")
        if not isinstance(name, str) or name not in tool_names():
            return mcp_error(req_id, -32602, f"Unknown tool: {name}")
        payload = call(name, origin)
        return mcp_response(req_id, {
            "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False,
                                                            separators=(",", ":"), default=str)}],
            "isError": False,
        })
    if method in ("notifications/initialized", "notifications/cancelled"):
        return None
    return mcp_error(req_id, -32601, f"Method not found: {method}")


DOCUMENTS = {
    "ai_catalog": ai_catalog,
    "agent_card": agent_card,
    "mcp": mcp,
    "oauth_authorization_server": oauth_authorization_server,
    "oauth_protected_resource": oauth_protected_resource,
    "openapi": openapi,
    "meta": meta,
}
