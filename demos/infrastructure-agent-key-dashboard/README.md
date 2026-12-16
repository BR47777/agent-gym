# Infrastructure-as-Agent key dashboard demo

Standalone Vite + React demo for the Infrastructure-as-Agent dashboard and API key UI.

## Run locally

```sh
npm ci
npm run dev
```

Open the local URL printed by Vite.

The DeepAgents and Hugging Face fields are UI-only demo controls. Keys remain in React memory, are cleared on reload, and are not sent to either provider. Add a backend vault and provider validation before using real credentials.
