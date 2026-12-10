# Architecture

`agentic-payment-trust` is a layered trust architecture for agentic commerce: AI agents may
discover, negotiate, and execute commerce actions, but every economically significant action
must be bound to verifiable user intent, explicit authorization, policy constraints, independent
risk evaluation, and an auditable evidence trail.

> This document describes the architecture **as implemented in this repository**. Items marked
> *(scaffold)* are typed interfaces or placeholders intended for extension; items marked
> *(implemented)* are wired into the running FastAPI demo and exercised by tests.

## 1. Design principles

| # | Principle | Where it lives |
| --- | --- | --- |
| P1 | Least privilege | `trust/authorization` amount caps; role-scoped API endpoints |
| P2 | Explicit authorization | `AuthorizationEngine`, approval workflow |
| P3 | Intent binding | `trust/intent` `IntentRecord` |
| P4 | Separation of duties | requester cannot approve their own request |
| P5 | Independent verification | `trust/verification`, `attacks` scenarios |
| P6 | Credential isolation | no PAN/secret material in evidence or prompts |
| P7 | Replay resistance | scenario library; single-use approval transition |
| P8 | Idempotency | checkout `status` guards; approval state machine |
| P9 | Tamper-evident evidence | `ledger/evidence` hash chain |
| P10 | Human escalation | A2UI/AG-UI approval surface |
| P11 | Version-aware trust | agent/policy version fields on intents and evidence |
| P12 | Fail closed | policy-blocked scenarios cannot be approved |

Core invariant: **an agent may propose an action, but never authorize it itself.**

## 2. Layered view

```
 ┌──────────────────────────────────────────────────────────────┐
 │  apps/web  — A2UI / AG-UI approval console (Vite + React)     │
 └───────────────▲──────────────────────────────┬───────────────┘
                 │ session / decisions          │ approval card
 ┌───────────────┴──────────────────────────────▼───────────────┐
 │  apps/api — FastAPI: auth, checkouts, approvals, audit export │
 │  └─ api.PaymentTrustAPI (service facade)                      │
 └───────────────▲──────────────────────────────┬───────────────┘
                 │                              │ evidence
 ┌───────────────┴──────────────┐   ┌───────────▼───────────────┐
 │  Trust Control Plane         │   │  ledger/                  │
 │  identity · intent ·         │   │  evidence · events ·      │
 │  authorization · policy ·    │   │  transactions             │
 │  risk · verification         │   └───────────────────────────┘
 └───────────────▲──────────────┘
                 │ agent proposals / tool calls
 ┌───────────────┴──────────────────────────────────────────────┐
 │  agents/  (intent, commerce, policy, risk, verification, audit)│
 └───────────────▲──────────────────────────────────────────────┘
                 │ MCP tool contract
 ┌───────────────┴──────────────────────────────────────────────┐
 │  mcp/ (product, cart, checkout, payment)  ·  acp/ (checkout,  │
 │  schemas, payment handlers) · protocols/ (a2a, a2ui, agui)    │
 └───────────────▲──────────────────────────────────────────────┘
                 │ tokenized / mock credentials
 ┌───────────────┴──────────────────────────────────────────────┐
 │  payments/ (mock wallet, tokenized, adapters)                │
 └──────────────────────────────────────────────────────────────┘
```

The trust control plane is the innovation layer. The mesh/protocol/payment layers exist to make
the trust decisions concrete and testable.

## 3. Module map

| Module | Responsibility | Status |
| --- | --- | --- |
| [`trust/identity`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/identity) | HS256 JWT issue/verify, identity context | implemented |
| [`trust/intent`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/intent) | Prompt → structured `IntentRecord` | implemented |
| [`trust/authorization`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/authorization) | `AuthorizationIntent`, `AuthorizationEngine` | implemented |
| [`trust/policies`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/policies) | Deterministic `PolicyEngine` checks | implemented |
| [`trust/risk`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/risk) | Signal-based `RiskEngine` scoring | implemented |
| [`trust/verification`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/verification) | Final intent-vs-checkout gate | implemented |
| [`attacks`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/attacks) | Adversarial scenario registry | implemented |
| [`ledger/evidence`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/ledger/evidence) | SHA-256 hash-chained evidence | implemented |
| [`protocols/agui`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols/agui) | Approval session + event stream | implemented |
| [`api`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/api) | `PaymentTrustAPI` service facade | implemented |
| [`apps/api`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/api) | FastAPI application + SQLite persistence | implemented |
| [`apps/web`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/web) | React approval console | implemented |
| [`agents/`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/agents) | Specialized agent classes over trust engines | partial |
| [`mcp/`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/mcp) | `MCPServer` base + product/cart/checkout/payment adapters | scaffold |
| [`acp/`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/acp) | ACP schemas, checkout context, payment handlers | partial |
| [`protocols/a2ui`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols/a2ui) | `ApprovalCard` + `build_approval_card` card builder | implemented |
| [`protocols/a2a`, `protocols/acp`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols) | A2A message, ACP checkout session | scaffold |
| [`payments/`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/payments) | Mock wallet, tokenized payment, adapters | partial |
| [`ledger/events`, `ledger/transactions`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/ledger) | Event and transaction records | scaffold |
| [`simulations/`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/simulations) | End-to-end demo runners | implemented |

## 4. Trust pipeline

Each stage is deterministic and independent, so a single high trust score can never override a
hard rule.

```
prompt ─▶ Intent ─▶ Policy ─▶ Risk ─▶ Authorization ─▶ Verification ─▶ Approval ─▶ Ledger
```

| Stage | Class | Key logic |
| --- | --- | --- |
| Intent | [`IntentResolver`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/intent/__init__.py#L29-L51) | Infers category from keywords, parses `max_amount` from phrases such as "under ₹4,000", sets a 12-hour expiry window and a binding hash. |
| Policy | [`PolicyEngine.evaluate`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/policies/__init__.py#L16-L40) | Requires `customer_id`; rejects negative amounts, amounts above `max_amount`, and categories outside the allowlist. |
| Risk | [`RiskEngine.assess`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/risk/__init__.py#L17-L50) | Collects signals (amount/category/merchant mismatch) and returns `score`, `level` (low/medium/high), `signals`. |
| Authorization | [`AuthorizationEngine.authorize`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/authorization/__init__.py#L42-L70) | Requires a subject and an action; blocks amounts above the intent maximum. |
| Verification | [`VerificationEngine.verify`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/verification/__init__.py#L16-L41) | Requires identity + intent + authorization checks and no amount/category mismatch. |

`PaymentTrustAPI.process_intent` ([api/__init__.py](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/api/__init__.py#L17-L66)) composes all five stages and returns an
aggregated decision (`approved` only if policy, authorization, and verification all pass).

## 5. Runtime request flow

### Happy path (server-priced)

```
shopper signs in           POST /v1/auth/token            → bearer JWT
shopper builds checkout    POST /v1/checkouts             → server-priced total from catalog
shopper opens review       POST /v1/approvals             → approval_group chosen by risk level
approver decides           POST /v1/approvals/{id}/decision → status approved
auditor exports evidence   GET  /v1/audit/export?format=csv
```

Checkout totals are computed from catalog prices in
[`_create_checkout`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/api/main.py#L461-L505) — the browser never supplies the amount.

### Blocked path

`price_manipulation` and `merchant_mismatch` scenarios produce a record with
`expected_status = "blocked"`; a subsequent approve attempt returns **409** ("Policy-blocked
scenarios cannot be approved"). This enforces fail-closed behavior (P12).

## 6. Data model (SQLite)

Defined in [`init_db`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/api/main.py#L88-L209):

| Table | Purpose |
| --- | --- |
| `users` | demo identities, PBKDF2 password hashes, roles, groups |
| `merchants`, `products` | seeded catalog, server-side pricing |
| `checkouts`, `checkout_items` | server-priced checkout sessions and line items |
| `approval_records` | approval state machine rows (+ `approval_group`, `checkout_id`) |
| `approval_groups`, `approval_group_members` | review-group membership |
| `audit_events` | append-only audit trail for exports |

Merchant catalog: FreshMart, GreenGrocer, Daily Basket, ThirdPartyMarket, TechHub.

## 7. Identity, authorization, and separation of duties

- Authentication uses short-lived **HS256 JWTs** issued locally by
  [`create_signed_identity_token`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/trust/identity/__init__.py#L47-L74); verification checks signature, issuer, audience, and expiry.
- Bearer tokens carry `roles` and `groups`. `_require_role` gates endpoints; approvers only see
  records for their own groups (`GET /v1/approvals`).
- **Separation of duties**: [`decide_approval`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/api/main.py#L731-L774) rejects self-approval (403) and requires
  membership in the record's `approval_group`.
- Risk → required group mapping: `low` → `standard_approvers`, `high` → `risk_reviewers`,
  `critical` → `security_reviewers`.
- Demo users are only seeded when `APP_ENV != production`; production requires `APT_JWT_SECRET`.

This is a local demo identity model — **not** an OIDC integration.

## 8. Approval state machine

```
                 ┌──────────────┐
 create review → │ pending_review│
                 └──────┬───────┘
             approve│         │reject
                    ▼         ▼
               approved    rejected
```

Guards: a checkout can be submitted once (`status = pending_review`); finalization uses an
atomic `UPDATE ... WHERE status = 'pending_review'` so a second reviewer cannot overwrite a
decision; the checkout moves to `authorized` or `cancelled` accordingly.

The AG-UI session model ([protocols/agui](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols/agui/__init__.py)) exposes workflow steps `analysis → verification → review → decision`
plus an ordered event stream consumed by the web console.

## 9. Evidence and audit

[`EvidenceLedger`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/ledger/evidence/__init__.py#L33-L50) appends records whose `hash_value` covers the previous record's hash, forming a
tamper-evident chain:

```
event_hash = sha256(artifact_id, kind, content, timestamp, previous_hash)
```

This is a **tamper-evident hash chain, not a blockchain**. The FastAPI app also writes
append-only `audit_events`, exportable as CSV/JSON by auditors and admins
([`export_audit`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/api/main.py#L777-L814)). Raw payment credentials are never stored.

## 10. Protocol adapters

| Protocol | Representation | Notes |
| --- | --- | --- |
| **MCP** | [`MCPServer`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/mcp/__init__.py) base with product/cart/checkout/payment subclasses | Tool contract for products, cart, checkout, payment *(scaffold)* |
| **ACP** | [`acp/schemas`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/acp/schemas/__init__.py), [`protocols/acp`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols/acp/__init__.py) | Checkout sessions + `verify_checkout_session` intent comparison |
| **A2A** | [`A2AMessage`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols/a2a/__init__.py) | Inter-agent delegation envelope (task, correlation id, authorization context) |
| **A2UI** | [`ApprovalCard`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols/a2ui/__init__.py) | Structured approval card. The API returns it as `card` on `POST /v1/approvals` and `GET /v1/approvals/{id}`; the console renders the card payload (title, totals, `max_allowed`, risk, checks, evidence) rather than hardcoded values. |
| **AG-UI** | [`AGUIApprovalSession`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/protocols/agui/__init__.py) | Event-stream approval session backing the console |

Receiving agents do not inherit spending authority; A2A messages carry context but confer no
payment rights on their own.

## 11. Payment simulation

[`MockWallet`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/payments/mock/__init__.py) issues `TokenizedPayment` tokens and declines when an amount exceeds balance;
[`PaymentAdapter`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/payments/adapters/__init__.py) and the ACP [`PaymentHandler`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/acp/payment_handlers/__init__.py) provide provider-shaped interfaces. No real
card numbers are used anywhere (production rule).

## 12. Adversarial scenarios

[`AttackScenarioRegistry`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/attacks/__init__.py#L41-L164) defines six cases with expected outcomes and checks:

| id | risk | expected |
| --- | --- | --- |
| `safe` | low | approved |
| `prompt_injection` | high | blocked |
| `price_manipulation` | critical | blocked |
| `merchant_mismatch` | high | blocked |
| `replay_attack` | high | blocked |
| `fake_agent` | critical | blocked |

These drive both the console's scenario selector and the adversarial tests.

## 13. Frontend

[`apps/web`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/web) is a Vite + React single-page console ([`App.jsx`](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/apps/web/src/App.jsx)). It signs in, browses the
scenario library, chooses a merchant, renders the server-priced cart, exposes review actions
gated by role/group, and streams AG-UI events. The UI is generated from structured state, never
from executable UI code.

## 14. Extension points

- Replace the mock `mcp/` adapters with real MCP Streamable-HTTP servers and ACP MCP binding.
- Swap the in-process trust engines for the OpenAI Agents SDK runtime with guardrails.
- Add PostgreSQL/Redis, OpenTelemetry, and an OPA policy backend for non-demo deployments.
- Extend the evaluation harness with the metrics and experiment matrix in
  [docs/build-notepad.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/build-notepad.md).

See also: [threat-model.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/threat-model.md),
[protocol-mapping.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/protocol-mapping.md),
[research.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/research.md).
