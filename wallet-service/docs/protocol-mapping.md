# Protocol mapping

The architecture intentionally separates concerns among:

- `MCP`: product, cart, checkout, and payment connectivity adapters
- `ACP`: application-level commerce protocol validation and execution
- `Trust`: policy and verification layers for real-world authorization decisions
- `Ledger`: evidence and audit record generation

This separation makes it easier to reason about trust boundaries, integration risk, and security controls.
