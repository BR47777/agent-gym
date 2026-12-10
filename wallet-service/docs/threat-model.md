# Threat model

The system assumes adversarial conditions common to agentic commerce systems:

- prompt injection against the assistant or agent boundary
- price manipulation and policy bypass
- fake-agent impersonation or spoofed identity
- tool poisoning through untrusted MCP connectors
- replay attacks against checkout or payment APIs

Each domain includes explicit controls for identity binding, intent verification, policy enforcement, and event evidence generation.
