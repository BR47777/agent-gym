# Project explanation

A plain-language guide to what `agentic-payment-trust` is, why it exists, and how it works.
For technical detail see [architecture.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/architecture.md);
for the raw research plan see [build-notepad.md](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/docs/build-notepad.md).

## The problem in one paragraph

AI agents can now reason, browse, call tools, and complete purchases on a user's behalf. But
**being able to use a payment tool is not the same as being allowed to spend the user's money.**
A useful agent needs broad capability; a safe payment needs narrow, explicit authority. Nothing
in a typical agent stack stops an agent — or a compromised merchant, a poisoned tool, or a
crafted web page — from turning "buy groceries under ₹4,000" into an ₹8,420 charge to the wrong
merchant. This project is a reference design for the missing layer that prevents exactly that.

## The core idea

> An AI agent may propose an economically significant action, but it must never be allowed to
> authorize itself.

Three sentences summarize the whole approach:

- **Authentication** tells us *who* the agent is.
- **Authorization** tells us *what* it may do.
- **Verification** tells us whether it actually did *what the user intended*.

The project treats those as three separate gates that all have to pass, on top of policy and risk
checks, before a payment can proceed.

## What this repository actually is

It is a **research scaffold and local demo**, not a payment product. Concretely it contains:

- A **FastAPI backend** that authenticates demo users, prices checkouts from a server-side
  catalog, runs an approval workflow, and exports an audit trail.
- A **trust control plane** of five small deterministic engines: intent, policy, risk,
  authorization, and verification.
- A **web console** (React) where a human reviews an agent's proposed purchase and approves or
  rejects it.
- An **adversarial scenario library** (prompt injection, price manipulation, replay, fake agent,
  merchant mismatch) used to prove the controls work.
- A **tamper-evident evidence ledger** so every decision can be audited afterwards.

It does **not** process real payments, and it is not production-ready.

## How a safe purchase flows, step by step

Consider the demo's happy path: *"Buy groceries for dinner under ₹4,000."*

1. **Sign in.** A demo user (`shopper`) logs in and receives a short-lived signed token. The token
   carries the user's roles and approval groups.
2. **Understand the intent.** The intent engine turns the sentence into structured data: purpose
   `grocery_purchase`, category `groceries`, `max_amount` 4000, currency INR, with an expiry.
3. **Build the cart — server-side.** The agent (or console) picks products. The total is computed
   from the catalog, not sent by the browser. Result: **₹3,180 from FreshMart**.
4. **Check policy.** Is the amount within the maximum? Is the category allowed? Is the merchant
   allowed? → allowed.
5. **Assess risk.** No anomalies → risk level `low`.
6. **Require a human.** Because a payment is significant, the system does not auto-approve. It
   opens an approval request and assigns it to the correct review group based on risk.
7. **Human decision.** A reviewer — who **cannot be the requester** — sees the intent, the cart,
   the totals, risk, and evidence, then approves or rejects.
8. **Record evidence.** The decision, the amounts, the actors, and timestamps are written to the
   audit trail, which auditors can export as CSV or JSON.

## How an attack is stopped, step by step

Now the same request, but the cart total has been inflated to **₹8,420** (a price-manipulation
attack):

1. Policy/verification compares the **final amount against the original intent**.
2. ₹8,420 exceeds the authorized maximum of ₹4,000 → the scenario is marked **blocked**.
3. The approval workflow refuses to let a human "click approve anyway" on a policy-blocked
   case — it fails closed.
4. The attempt, and the reason, are still recorded for audit.

The same pattern handles the other attacks: an unapproved merchant, a reused/stale approval, an
unknown agent identity, or instructions injected through page content that try to override the
user's original intent.

## Who does what (the pieces, in plain terms)

| Piece | Plain-language role |
| --- | --- |
| **Intent engine** | Reads the user's request and writes down the rules of the deal (what, how much, where). |
| **Policy engine** | A checklist: is this allowed at all? |
| **Risk engine** | A gut-check for anything suspicious (amount jumps, wrong merchant, etc.). |
| **Authorization engine** | Confirms the agent is allowed to take *this* action for *this* amount. |
| **Verification engine** | The final gate: does the checkout match the original intent exactly? |
| **Approval workflow** | The human sign-off, with rules about *who* is allowed to sign. |
| **Evidence ledger** | A tamper-evident written record of everything that happened. |

## The protocols, without jargon

These acronyms appear throughout the code. In this project they are mostly *interfaces* that the
trust layer sits on top of:

- **MCP** — a standard way for an agent to call tools (search products, build a cart, check out).
- **ACP** — shared shapes for the commerce/checkout conversation between an agent and a merchant.
- **A2A** — how one agent delegates a task to another (which does *not* grant it spending power).
- **A2UI / AG-UI** — how the agent hands a structured "approve this?" card to a user interface.

The important design rule is that the trust layer never trusts these layers blindly. A tool
saying "approval not needed" does not make it true.

## What is real vs. what is a placeholder

- **Real / wired up:** the five trust engines, the FastAPI auth + checkout + approval + audit
  endpoints, SQLite persistence, the adversarial scenario library, the AG-UI approval session,
  the evidence hash chain, and the React console. These are covered by the test suite.
- **Placeholder / for extension:** the MCP server adapters, ACP/A2A/A2UI protocol objects,
  and the payment wallet/token adapters are typed stubs you would swap for real integrations.

## Try it yourself

See the **Quickstart** in the [README](file:///c:/Users/bazee/Desktop/software/A2P/agentic-payment-trust/README.md). In short: run the API on
port 8001, run the web console on port 3000, sign in as `shopper` / `shopper-demo`, pick a
scenario, create a review request, then sign in as `approver` / `approver-demo` to decide it.
Try the `price_manipulation` scenario to see a policy-blocked case refuse approval.

## Honest limitations

This is a reference design. It is **not** an official standard, not connected to any real payment
network or identity provider, and its trust scores are illustrative. It is meant to make one idea
concrete and testable: *separation of intelligence from authority in agentic commerce*.
