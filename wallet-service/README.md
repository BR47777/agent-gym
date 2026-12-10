# agentic-payment-trust

A research and open-source framework for securing agentic payments through verifiable intent, identity, authorization, policy enforcement, risk controls, and auditable AI-agent transactions.

> **Status: research scaffold.** This project is a reference architecture and local demo. It does **not** process real payments and is **not** production-ready. BAZAI Trust Fabric is a research proposal and is not an official OpenAI, Visa, Mastercard, Google, NPCI, ACP, A2A, or A2UI standard.

## Core thesis

> An AI agent may propose an economically significant action, but it must never be allowed to authorize itself.

Authentication tells us *who* the agent is. Authorization tells us *what* it may do. Verification tells us whether it actually did *what the user intended*.

## What is BAZAI Trust Fabric?

**BAZAI Trust Fabric is the research name for this project's trust control plane** — the layer that sits between an AI agent's proposal and any economically significant action (checkout, payment). It is not a third-party product, a vendor SDK, or an official standard; it is the architecture implemented in this repository.

It enforces one rule: no agent may authorize its own economically significant action. Every proposal must pass through verifiable intent, explicit authorization, policy constraints, independent risk evaluation, and an auditable evidence trail before it can proceed.

| Control-plane component | Repo module | Status |
| --- | --- | --- |
| Agent Identity / Agent Passport | [trust/identity](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/identity) | implemented |
| Intent Compiler | [trust/intent](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/intent) | implemented |
| Authorization Engine | [trust/authorization](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/authorization) | implemented |
| Policy Engine | [trust/policies](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/policies) | implemented |
| Risk Engine | [trust/risk](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/risk) | implemented |
| Transaction Verifier | [trust/verification](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/verification) | implemented |
| Evidence Ledger | [ledger/evidence](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/ledger/evidence) | implemented (hash chain) |

End-to-end flow:

```
user intent -> agent -> intent -> authorization -> policy -> risk -> MCP -> ACP
-> checkout -> verification -> A2UI approval -> tokenized payment -> merchant -> evidence ledger
```

See [docs/build-notepad.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/build-notepad.md) for the full design notes and [docs/architecture.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/architecture.md) for how each piece maps to code.

## Repository layout

| Path | Purpose |
| --- | --- |
| [agents/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/agents) | Specialized agents: intent, commerce, policy, risk, verification, audit. |
| [mcp/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/mcp) | Model-Context-Protocol server adapters for product, cart, checkout, payment. |
| [acp/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/acp) | Agent Commerce Protocol schemas, checkout flows, payment handlers. |
| [protocols/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols) | Protocol adapters: ACP, A2A, A2UI, AG-UI, AP2, UCP. |
| [trust/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust) | Trust primitives: identity, intent, authorization, policy, risk, verification. |
| [payments/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/payments) | Tokenized / mock payment adapters. |
| [ledger/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/ledger) | Tamper-evident event, transaction, and evidence records. |
| [attacks/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/attacks) | Adversarial scenario library and red-team harness. |
| [api/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/api) | Service interfaces and API entry points. |
| [apps/api](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/api) | FastAPI application (auth, checkouts, approvals, audit export). |
| [apps/web](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/web) | Vite + React approval console (A2UI/AG-UI surface). |
| [tests/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/tests) | Unit, integration, adversarial, and evaluation tests. |
| [docs/](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs) | Architecture, threat model, protocol mapping, research, build notes. |

The scaffold is intentionally lightweight and ready for extension into a full reference implementation.

## Quickstart

Requirements: Python 3.11+ and Node.js 18+.

### 1. Backend API

```bash
python -m pip install -e ".[dev]"
python -m uvicorn apps.api.main:app --reload --port 8001
```

On Windows, use the `py` launcher if `python` is not on `PATH`:

```powershell
py -m pip install -e ".[dev]"
py -m uvicorn apps.api.main:app --reload --port 8001
```

The API is served at http://127.0.0.1:8001 with interactive docs at `/docs`.

### 2. Web console

```bash
cd apps/web
npm install
npm run dev
```

The console runs at http://localhost:3000 and talks to the API on port 8001.

### 3. One-shot demo (optional)

Unix:

```bash
./demo.sh
```

Windows (PowerShell):

```powershell
./demo.ps1
```

### 4. Tests

```bash
python -m pytest
```

## Configuration

Copy [.env.example](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/.env.example) to `.env` and adjust as needed.

| Variable | Meaning |
| --- | --- |
| `APP_ENV` | `demo` (default) seeds demo users; `production` requires `APT_JWT_SECRET`. |
| `APT_DB_PATH` | SQLite file for the demo API (defaults to `./.data/agentic_payment_trust.sqlite3`). |
| `APT_JWT_SECRET` | Secret used to sign/verify local demo JWTs (HS256). Required when `APP_ENV=production`. |

## Demo identities

Authentication uses short-lived HS256 JWTs issued by the local demo login endpoint (`POST /v1/auth/token`). This is a local JWT example, **not** a connection to an OIDC provider. Demo users and passwords are seeded only when `APP_ENV` is not `production`:

| Username | Password | Roles / groups |
| --- | --- | --- |
| `shopper` | `shopper-demo` | shopper |
| `approver` | `approver-demo` | approver · standard_approvers |
| `risk-reviewer` | `risk-demo` | approver, risk_reviewer · standard_approvers, risk_reviewers |
| `security-reviewer` | `security-demo` | approver, risk_reviewer, security_reviewer · +security_reviewers |
| `auditor` | `auditor-demo` | auditor |
| `admin` | `admin-demo` | all roles and groups |

## API endpoints

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/v1/auth/token` | Log in and receive a bearer token. |
| `GET` | `/v1/auth/me` | Current identity. |
| `GET` | `/v1/merchants` | Seeded merchants and their catalog products. |
| `POST` | `/v1/checkouts` | Create a server-priced checkout from catalog items. |
| `GET` | `/v1/checkouts/{checkout_id}` | Retrieve a checkout. |
| `POST` | `/v1/approvals` | Open an approval workflow for a scenario/checkout. |
| `GET` | `/v1/approvals` | List approvals for the caller's review groups. |
| `GET` | `/v1/approvals/{approval_id}` | Approval detail with the AG-UI session. |
| `POST` | `/v1/approvals/{approval_id}/decision` | Approve or reject (group + separation-of-duties enforced). |
| `GET` | `/v1/audit/export?format=csv\|json` | Audit export (auditors and admins only). |
| `GET` | `/v1/scenarios` | Adversarial scenario library. |
| `GET` | `/health` | Liveness probe. |

## Approval workflow

Checkout totals are calculated from catalog prices rather than accepted from the browser. The backend persists merchants, catalog products, checkouts, line items, approval requests, group membership, and audit events in SQLite.

Higher-risk decisions require membership in the matching review group, and requesters cannot approve their own requests:

- `low` → `standard_approvers`
- `high` → `risk_reviewers`
- `critical` → `security_reviewers`

Policy-blocked scenarios cannot be approved. The frontend renders this as a CopilotKit-style event stream with AG-UI-like review steps and decision actions.

## Scenario library

- **safe purchase** — valid ordering under the max amount
- **prompt injection** — user instruction override attempts
- **price manipulation** — cart inflation and verification mismatch
- **merchant mismatch** — destination or allowlist violation
- **replay attack** — reused nonce or stale approval token
- **fake agent** — unknown tool or agent identity attempt

## Agent Mesh alignment

This project aligns with the Agent Mesh model: a private network for AI agents that verifies identity, exposes only authorized services, and allows policy-based discovery and invocation across trusted nodes. The payment-trust stack is the application layer above that mesh:

- Agent Mesh provides identity, routing, discovery, and service authorization.
- The trust layer adds intent compilation, authorization checks, policy evaluation, and final verification.
- The approval UI renders a structured A2UI/AG-UI approval surface for a human to approve or reject the action.
- The ledger records evidence of the final decision so the payment can be audited after the fact.

Resulting flow:

```
user intent -> agent mesh identity + tool discovery -> intent/policy/risk verification
-> A2UI approval card -> authorized payment -> evidence ledger
```

## Documentation

- [docs/project-explanation.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/project-explanation.md) — plain-language overview
- [docs/demo-script.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/demo-script.md) — 6-minute customer demo script
- [docs/architecture.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/architecture.md)
- [docs/threat-model.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/threat-model.md)
- [docs/protocol-mapping.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/protocol-mapping.md)
- [docs/research.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/research.md)
- [docs/build-notepad.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/build-notepad.md) — internal design and build notes

## Going to production

For a non-demo deployment: set `APP_ENV=production`, configure `APT_JWT_SECRET` through a secret manager, connect a real identity provider, and replace the seeded SQLite/demo data before use.

## What not to claim

Do not claim BAZAI Trust Fabric is an official standard, that MCP is a payment protocol, that ACP and AP2/UCP are the same protocol, that A2A replaces MCP, that A2UI is a payment standard, that a trust score alone guarantees safety, or that this system is production payment infrastructure unless it has actually been audited and certified.
