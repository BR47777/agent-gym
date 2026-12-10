/**
 * Agent-friendly discovery surfaces (Node runtime).
 *
 * One load of `discovery.json` (the single source of truth, byte-identical with
 * the Python runtime) that answers the questions an agent asks before it calls
 * anything:
 *
 *     Find me  -> /.well-known/ai-catalog.json, /.well-known/agent-card.json
 *     Read me  -> /llms.txt, /openapi.json, /robots.txt
 *     Use me   -> POST /mcp (MCP JSON-RPC: initialize, tools/list, tools/call, ping)
 *     Trust me -> /auth.md, /.well-known/oauth-authorization-server,
 *                 /.well-known/oauth-protected-resource, /.well-known/security.txt
 *
 * Mirrors `agentui/discovery.py`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REGISTRY_PATH = path.resolve(__dirname, "..", "discovery.json");
const DOCS_DIR = path.resolve(__dirname, "..", "discovery");

export const MCP_PROTOCOL = "2025-06-18";

/** path -> document name, for the JSON surfaces. */
export const JSON_SURFACES: Record<string, string> = {
  "/.well-known/ai-catalog.json": "ai_catalog",
  "/.well-known/agent-card.json": "agent_card",
  "/.well-known/mcp.json": "mcp",
  "/.well-known/oauth-authorization-server": "oauth_authorization_server",
  "/.well-known/oauth-protected-resource": "oauth_protected_resource",
  "/openapi.json": "openapi",
  "/api/discovery": "meta",
};

/** path -> [document name, media type, template file], for the text surfaces. */
export const TEXT_SURFACES: Record<string, [string, string, string]> = {
  "/llms.txt": ["llms_txt", "text/plain; charset=utf-8", "llms.txt"],
  "/auth.md": ["auth_md", "text/markdown; charset=utf-8", "auth.md"],
  "/robots.txt": ["robots_txt", "text/plain; charset=utf-8", "robots.txt"],
  "/.well-known/security.txt": ["security_txt", "text/plain; charset=utf-8", "security.txt"],
};

/** document name -> template file (the text surfaces, keyed by name). */
const TEXT_NAME_TO_FILE: Record<string, string> = {};
for (const v of Object.values(TEXT_SURFACES)) TEXT_NAME_TO_FILE[v[0]] = v[2];

export interface DiscoveryData {
  schema?: string;
  note?: string;
  identity: any;
  links: Record<string, string>;
  scopes: any[];
  capabilities: any[];
  tools: any[];
  tags: any[];
  schemas: Record<string, any>;
  routes: any[];
}

let _cache: DiscoveryData | null = null;

/** Load and cache the discovery data (identity, links, capabilities, routes). */
export function load(p: string = REGISTRY_PATH): DiscoveryData {
  if (_cache && p === REGISTRY_PATH) return _cache;
  const data = JSON.parse(fs.readFileSync(p, "utf-8")) as DiscoveryData;
  for (const k of ["capabilities", "tools", "routes", "scopes", "tags"] as const) {
    if (!Array.isArray((data as any)[k])) (data as any)[k] = [];
  }
  data.schemas = data.schemas ?? {};
  if (p === REGISTRY_PATH) _cache = data;
  return data;
}

/** Absolute URL for a registry-relative path. */
function abs(origin: string, p: string): string {
  return origin.replace(/\/+$/, "") + p;
}

function resolve(ctx: any, dotted: string): string {
  let cur: any = ctx;
  for (const part of dotted.split(".")) {
    if (cur && typeof cur === "object" && part in cur) cur = cur[part];
    else return "";
  }
  return String(cur);
}

/** Substitute `{{ dotted.path }}` placeholders from `ctx`. */
export function render(template: string, ctx: any): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, key) => resolve(ctx, key));
}

function ctx(origin: string, version: string): any {
  const data = load();
  const links: Record<string, string> = {};
  for (const [k, v] of Object.entries(data.links)) links[k] = abs(origin, v);
  return { origin: origin.replace(/\/+$/, ""), version, identity: data.identity, links };
}

function text(name: string, origin: string, version: string): string {
  const filename = TEXT_NAME_TO_FILE[name];
  const raw = fs.readFileSync(path.join(DOCS_DIR, filename), "utf-8");
  return render(raw, ctx(origin, version));
}

// --- JSON documents ---------------------------------------------------------

/** `/.well-known/ai-catalog.json` — the machine-readable service catalog. */
export function aiCatalog(origin: string, version: string): any {
  const d = load();
  const ident = d.identity;
  const links = d.links;
  return {
    schema: "https://agents.md/schemas/ai-catalog/1",
    name: ident.name,
    alternate_name: ident.alt_name,
    description: ident.description,
    version,
    publisher: {
      name: ident.publisher,
      contact: { name: ident.contact.name, email: ident.contact.email },
    },
    homepage: abs(origin, links.homepage),
    repository: ident.repo,
    license: ident.license,
    contact: ident.contact,
    capabilities: d.capabilities,
    interfaces: [
      { type: "http+openapi", url: abs(origin, links.openapi), description: "REST API described by OpenAPI 3.1." },
      { type: "a2a", url: abs(origin, links.agent_card), description: "Agent-to-agent capability descriptor (agent card)." },
      { type: "mcp", url: abs(origin, links.mcp_endpoint), description: "Model Context Protocol JSON-RPC endpoint." },
    ],
    discovery: {
      ai_catalog: abs(origin, links.ai_catalog),
      agent_card: abs(origin, links.agent_card),
      mcp_manifest: abs(origin, links.mcp_manifest),
      openapi: abs(origin, links.openapi),
      llms_txt: abs(origin, links.docs),
      auth: abs(origin, links.auth),
      robots: abs(origin, links.robots),
      security_txt: abs(origin, links.security_txt),
    },
    auth: {
      documentation: abs(origin, links.auth),
      authorization_server: abs(origin, links.oauth_authorization_server),
      protected_resource: abs(origin, links.oauth_protected_resource),
      scopes: d.scopes.map((s) => s.id),
    },
  };
}

/** `/.well-known/agent-card.json` — A2A capability descriptor. */
export function agentCard(origin: string, version: string): any {
  const d = load();
  const ident = d.identity;
  const links = d.links;
  return {
    protocolVersion: "0.3.0",
    name: ident.name,
    description: ident.description,
    url: origin.replace(/\/+$/, ""),
    version,
    provider: { organization: ident.publisher, url: abs(origin, links.homepage) },
    documentationUrl: abs(origin, links.docs),
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    additionalInterfaces: [
      { transport: "http+openapi", url: abs(origin, links.openapi) },
      { transport: "mcp", url: abs(origin, links.mcp_endpoint) },
    ],
    skills: d.capabilities.map((c) => ({
      id: c.id, name: c.label, description: c.summary, tags: c.tags, examples: c.examples,
    })),
  };
}

/** `/.well-known/mcp.json` — Model Context Protocol server manifest. */
export function mcp(origin: string, version: string): any {
  const d = load();
  const ident = d.identity;
  const links = d.links;
  const tools = d.tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    annotations: { readOnlyHint: Boolean(t.read_only ?? true) },
    "x-http": { method: t.method, path: t.path },
  }));
  const resources = [
    { uri: abs(origin, links.ai_catalog), name: "ai-catalog", mimeType: "application/json" },
    { uri: abs(origin, links.agent_card), name: "agent-card", mimeType: "application/json" },
    { uri: abs(origin, links.openapi), name: "openapi", mimeType: "application/json" },
    { uri: abs(origin, links.docs), name: "llms.txt", mimeType: "text/plain" },
  ];
  return {
    schema: "https://modelcontextprotocol.io/schemas/server-manifest/1",
    protocolVersion: MCP_PROTOCOL,
    serverInfo: { name: "bazai-paradise", title: ident.name, version },
    description: ident.description,
    homepage: abs(origin, links.homepage),
    repository: ident.repo,
    transport: { type: "http", url: abs(origin, links.mcp_endpoint), jsonrpc: true },
    capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
    tools,
    resources,
  };
}

/** `/.well-known/oauth-authorization-server` (RFC 8414) + CIMD support. */
export function oauthAuthorizationServer(origin: string, version: string): any {
  const d = load();
  const links = d.links;
  return {
    issuer: origin.replace(/\/+$/, ""),
    token_endpoint: abs(origin, "/api/wallet/login"),
    grant_types_supported: ["client_credentials"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: d.scopes.map((s) => s.id),
    client_id_metadata_document_supported: true,
    service_documentation: abs(origin, links.auth),
    resource_documentation: abs(origin, links.docs),
    bazai_status: "pilot",
    bazai_note: "The token endpoint is the Trust Fabric identity service: POST /api/wallet/login returns a short-lived HS256 JWT. The interactive authorization-code endpoints are reserved; per-request provider keys are passed in the JSON body (see /auth.md).",
  };
}

/** `/.well-known/oauth-protected-resource` (RFC 9728). */
export function oauthProtectedResource(origin: string, version: string): any {
  const d = load();
  const links = d.links;
  return {
    resource: origin.replace(/\/+$/, ""),
    resource_name: d.identity.name,
    authorization_servers: [origin.replace(/\/+$/, "")],
    bearer_methods_supported: ["header"],
    scopes_supported: d.scopes.map((s) => s.id),
    resource_documentation: abs(origin, links.auth),
  };
}

function pathParams(p: string): any[] {
  const out: any[] = [];
  const re = /\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p)) !== null) {
    out.push({ name: m[1], in: "path", required: true, schema: { type: "string" } });
  }
  return out;
}

/** `/openapi.json` — OpenAPI 3.1 description of the public API. */
export function openapi(origin: string, version: string): any {
  const d = load();
  const ident = d.identity;
  const paths: Record<string, any> = {};
  for (const r of d.routes) {
    const op: any = {
      operationId: r.operationId,
      tags: [r.tag],
      summary: r.summary,
      responses: {
        "200": { description: "Successful response." },
        default: { $ref: "#/components/responses/Error" },
      },
    };
    const params = pathParams(r.path);
    if (params.length) op.parameters = params;
    if (r.method !== "GET") {
      const schema = r.requestBody
        ? { $ref: "#/components/schemas/" + r.requestBody }
        : { type: "object" };
      op.requestBody = { required: true, content: { "application/json": { schema } } };
    }
    if (!paths[r.path]) paths[r.path] = {};
    paths[r.path][String(r.method).toLowerCase()] = op;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: ident.name,
      version,
      description: ident.description,
      contact: { name: ident.contact.name, email: ident.contact.email, url: abs(origin, "/") },
      license: { name: ident.license, url: "https://www.apache.org/licenses/LICENSE-2.0" },
    },
    servers: [{ url: origin.replace(/\/+$/, "") }],
    tags: d.tags,
    paths,
    components: {
      schemas: d.schemas,
      responses: {
        Error: {
          description: "Error response.",
          content: { "application/json": { schema: { type: "object", properties: { detail: {} } } } },
        },
      },
      securitySchemes: {
        bearerAuth: {
          type: "http", scheme: "bearer", bearerFormat: "JWT",
          description: "Trust Fabric identity JWT from POST /api/wallet/login.",
        },
      },
    },
    security: [{}, { bearerAuth: [] }],
    externalDocs: { description: "Authentication for agents", url: abs(origin, "/auth.md") },
  };
}

/** `/api/discovery` — a JSON index of every discovery surface. */
export function meta(origin: string, version: string): any {
  const d = load();
  const ident = d.identity;
  const surfaces: any[] = [];
  for (const [p, name] of Object.entries(JSON_SURFACES)) {
    surfaces.push({ path: p, media_type: "application/json", description: name.replace(/_/g, " ") });
  }
  for (const [p, v] of Object.entries(TEXT_SURFACES)) {
    surfaces.push({ path: p, media_type: v[1], description: v[0].replace(/_/g, " ") });
  }
  surfaces.push({
    path: "/mcp", media_type: "application/json",
    description: "MCP JSON-RPC endpoint (initialize, tools/list, tools/call, ping)",
  });
  return {
    ok: true,
    name: ident.name,
    version,
    description: ident.description,
    repo: ident.repo,
    contact: ident.contact,
    surfaces,
    scopes: d.scopes.map((s) => s.id),
    capabilities: d.capabilities.map((c) => c.id),
    tools: d.tools.map((t) => t.name),
    counts: {
      capabilities: d.capabilities.length,
      tools: d.tools.length,
      scopes: d.scopes.length,
      endpoints: d.routes.length,
    },
  };
}

const DOCUMENTS: Record<string, (o: string, v: string) => any> = {
  ai_catalog: aiCatalog,
  agent_card: agentCard,
  mcp,
  oauth_authorization_server: oauthAuthorizationServer,
  oauth_protected_resource: oauthProtectedResource,
  openapi,
  meta,
};

/** Render one document by name (JSON object or text string). */
export function document(name: string, origin: string, version: string): any {
  if (TEXT_NAME_TO_FILE[name]) return text(name, origin, version);
  const builder = DOCUMENTS[name];
  if (!builder) throw new Error(`unknown discovery document: ${name}`);
  return builder(origin, version);
}

/** The names of the tools exposed over MCP (and in the manifest). */
export function toolNames(): string[] {
  return load().tools.map((t) => t.name);
}

export function toolSpec(name: string): any | null {
  for (const t of load().tools) if (t.name === name) return t;
  return null;
}

/** The tool descriptors returned by the MCP `tools/list` method. */
export function mcpToolsList(): any[] {
  return load().tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    annotations: { readOnlyHint: Boolean(t.read_only ?? true) },
  }));
}

/** A JSON-RPC success envelope. */
export function mcpResponse(id: any, result: any): any {
  return { jsonrpc: "2.0", id, result };
}

/** A JSON-RPC error envelope. */
export function mcpError(id: any, code: number, message: string): any {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * Handle one MCP JSON-RPC message; returns null for notifications.
 *
 * `call(name, origin)` resolves a known tool name to its result payload — the
 * server supplies it so this module stays free of the engine imports.
 */
export function mcpMessage(
  message: any,
  origin: string,
  version: string,
  call: (name: string, origin: string) => any,
): any | null {
  const id = message.id ?? null;
  const method = message.method;
  if (method === "initialize") {
    return mcpResponse(id, {
      protocolVersion: MCP_PROTOCOL,
      capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
      serverInfo: { name: "bazai-paradise", title: load().identity.name, version },
    });
  }
  if (method === "ping") return mcpResponse(id, {});
  if (method === "tools/list") return mcpResponse(id, { tools: mcpToolsList() });
  if (method === "tools/call") {
    const params = message.params || {};
    const name = typeof params.name === "string" ? params.name : "";
    if (!name || !toolNames().includes(name)) return mcpError(id, -32602, `Unknown tool: ${params.name}`);
    return mcpResponse(id, {
      content: [{ type: "text", text: JSON.stringify(call(name, origin)) }],
      isError: false,
    });
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
  return mcpError(id, -32601, `Method not found: ${method}`);
}
