# Authentication for agents

`{{identity.name}}` is an agent-friendly service. Its **discovery surfaces and read-only
endpoints require no account**; execution endpoints take the credentials they need **in the request
body**, per request. Nothing is persisted server-side.

- Authority: `{{origin}}`
- Well-known OAuth metadata: `{{origin}}/.well-known/oauth-authorization-server`
- Protected-resource metadata: `{{origin}}/.well-known/oauth-protected-resource`
- Contact: `{{identity.contact.email}}`

## 1. Open without credentials

These are safe to call first; they describe the service and its state.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/.well-known/ai-catalog.json` | Machine-readable service catalog |
| `GET` | `/.well-known/agent-card.json` | A2A capability descriptor |
| `GET` | `/.well-known/mcp.json` | MCP server manifest |
| `GET` | `/openapi.json` | OpenAPI 3.1 description of the API |
| `GET` | `/llms.txt` | LLM-oriented documentation index |
| `GET` | `/robots.txt` | Crawler policy |
| `GET` | `/auth.md` | This document |
| `GET` | `/api/discovery` | Discovery descriptor (JSON) |
| `GET` | `/api/health` | Liveness probe |

## 2. Per-request provider keys

Execution endpoints (for example `POST /api/run`, `POST /api/rag/query`, `POST /api/vision/analyze`)
take the model-provider credentials **in the JSON body** - typically `provider`, `api_key` (or
`openai_api_key` / `nebius_api_key`) and an optional `base_url` / `model`. Keys are used for that
request only and are never written to disk.

```http
POST /api/rag/query
Content-Type: application/json

{ "query": "What is the refund window?", "nebius_api_key": "<key>", "base_url": "https://api.tokenfactory.nebius.com/v1/" }
```

Optional capabilities degrade gracefully: when a key for an optional integration is absent the
endpoint still answers with the data it can compute locally.

## 3. Identity token (Wallet / Trust Fabric)

The payments module mints a short-lived identity JWT:

```http
POST /api/wallet/login
Content-Type: application/json

{ "user": "agent:planner-01", "roles": ["operator"] }
```

The response carries a `token`. Present it on protected calls as a bearer credential:

```http
Authorization: Bearer <token>
```

This is an HS256 JWT with an expiry; treat it as a session credential, not an API key.

## 4. MCP

The read-only tool surface is exposed over Model Context Protocol at `POST {{origin}}/mcp`
(JSON-RPC 2.0). Supported methods: `initialize`, `ping`, `tools/list`, `tools/call`. The
`tools/call` implementation serves local, side-effect-free tools (health, integrations, catalog,
telemetry, policy descriptors). See `{{origin}}/.well-known/mcp.json` for the tool list.

## 5. OAuth + CIMD

The service publishes:

- **Authorization-server metadata** at `{{origin}}/.well-known/oauth-authorization-server`
- **Protected-resource metadata** at `{{origin}}/.well-known/oauth-protected-resource`
- **Client ID Metadata Documents (CIMD)** are supported: `client_id_metadata_document_supported: true`.

The current trust model is *per-request bearer credentials* plus the Trust Fabric identity JWT;
`/api/wallet/login` is the token endpoint. A full interactive authorization-code flow is reserved.

## Scopes

| Scope | Grants |
|---|---|
| `discovery:read` | Read the discovery surfaces |
| `catalog:read` | Read the integration registry and model catalog |
| `run:execute` | Run the nine-brain pipeline |
| `rag:read` | Query knowledge bundles |
| `rag:write` | Ingest or delete knowledge bundles |
| `security:scan` | Scan untrusted content |
| `decisions:evaluate` | Evaluate decisions and route models |
| `wallet:transact` | Create checkouts, approvals and ledger entries |
| `observability:read` | Read agent telemetry |
| `voice:evaluate` | Evaluate conversational agents and manage consent |
| `music:generate` | Plan, queue and evaluate song generation |

## Reporting

Security issues: `{{identity.contact.email}}`. See `{{origin}}/.well-known/security.txt` for
the disclosure policy.
