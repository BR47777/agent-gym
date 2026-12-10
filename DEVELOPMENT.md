# Bazai Agent Gym — Developer Guide

How to run, test, extend and update the app. For *what* the app is see
[README.md](README.md); for the control flow and invariants see [AGENT-PARADISE.md](AGENT-PARADISE.md);
for the full endpoint reference see [API.md](API.md).

- **Repository:** <https://github.com/BR47777/agent-gym>
- **Version:** `1.7.0` · **Service name:** `bazai-agent-paradise`
- **Runtimes:** Python (`agentui/`, FastAPI, default port **8000**) and Node/TypeScript (`agentui-node/`, `node:http`, default port **8787**)

---

## 1. Prerequisites

| Tool | Used by | Notes |
|---|---|---|
| Python **3.10+** | `agentui/` | invoked as `py` on Windows (`py -3` also works) |
| Node **22+** | `agentui-node/`, `agentui/web` | |
| `pnpm` **9+** | `agentui-node/` | `npm i -g pnpm` |
| `npm` | `agentui/web/` | ships with Node |

No API key is required to **start** either server. Keys are typed into the browser per request and are
never persisted (see [README → Keys](README.md#keys)).

---

## 2. Run it

### Python (`agentui/`)

```powershell
cd agentui
py -m pip install -r requirements.txt
py app.py                       # → http://127.0.0.1:8000/
```

`/` is the landing page, `/console` is the run console, and each module has its own page
(`/rag`, `/vision`, `/wallet`, `/security`, `/decisions`, `/observability`, `/voice`, `/music`).
Uvicorn runs **without reload** — restart after every code change.

### Node (`agentui-node/`)

```powershell
cd agentui-node
pnpm install
pnpm start                      # → http://127.0.0.1:8787/
```

`pnpm start` runs `node --import braintrust/hook.mjs --import tsx src/server.ts`; the `braintrust/hook.mjs`
preload auto-instruments the OpenAI SDK. Also **no watch mode** — restart after changes.

### Web A2UI renderer (`agentui/web/`)

The generative-UI surface is a small React bundle compiled to `static/a2ui-surface.js`. Rebuild it
only when you change `agentui/web/src`:

```powershell
cd agentui/web
npm ci
npm run build                   # writes ../static/a2ui-surface.js + .css
```

### Run both runtimes at once

Give them different ports (they default to 8000/8787 anyway) and point each at its own `.env`:

```powershell
# terminal 1
cd agentui      ; $env:PORT="8000" ; py app.py
# terminal 2
cd agentui-node ; $env:PORT="8787" ; pnpm start
```

Or launch both in one shot with the helper script (opens a titled window per runtime, prints the URLs):

```powershell
.\dev.ps1                       # both runtimes
.\dev.ps1 -Test                 # run the Python + Node suites, then exit
.\dev.ps1 -PythonPort 8001 -NodePort 8788
```

Both servers expose the **same** web API, so you can point any client at either one. Use this to
check parity by hand.

For containers, `docker compose up --build` starts both runtimes (Python :8000, Node :8787) with a
shared `agentgym-data` volume; per-runtime state files (`/data/python-*.json`, `/data/node-*.json`)
keep the two writers from contending on one file.

---

## 3. Update the app

```powershell
# from the repo root
git pull                                   # fetch the latest main

# Python runtime
cd agentui ; py -m pip install -r requirements.txt

# Node runtime
cd ../agentui-node ; pnpm install          # --frozen-lockfile in CI

# Web renderer (only if agentui/web changed)
cd ../agentui/web ; npm ci ; npm run build
```

Then **restart both servers** (neither is in reload mode) and hard-refresh the browser
(`Ctrl+F5`) so the cached HTML/JS is replaced.

To work on your own copy and open a change for review:

```powershell
git clone https://github.com/BR47777/agent-gym.git
cd agent-gym
git checkout -b my-feature
# ...edit, then run the tests in §5 before committing...
git add <files> ; git commit -m "Describe the change"
git push -u origin my-feature
```

Then open a pull request against `main` on GitHub. CI (§6) must be green before merge.

---

## 4. Repository layout

```
Agent Gym/
├── README.md · DEVELOPMENT.md · API.md · AGENT-PARADISE.md · ARCHITECTURE.md · SKILL.md · BACKLOG.md
├── .env.example                ← optional server config (see §7)
├── .github/workflows/ci.yml    ← python / node / web jobs
├── tests/fixtures/             ← shared golden fixtures (Python ⇄ Node parity)
│     golden.json · a2ui_golden.json · telemetry_golden.json
│     voice_golden.json · music_golden.json · discovery_golden.json
│     store_golden.json · tenant_golden.json
│     vault_golden.json · governor_golden.json · tasks_golden.json
├── agentui/                    ← Python runtime
│   ├── app.py                  #   FastAPI server (:8000): pages, REST, SSE, /mcp, discovery
│   ├── discovery.py            #   renders the agent-friendly discovery surfaces from discovery.json
│   ├── discovery.json          #   SINGLE SOURCE OF TRUTH for the discovery surfaces (mirrored, byte-identical)
│   ├── <engine>.py             #   one module per capability (rag, ocr, vision, wallet, security, decisions, telemetry, voice, music …)
│   ├── static/                 #   landing.html + one page per module + module-chat.js + a2ui-surface.*
│   ├── web/                    #   React A2UI renderer → static/a2ui-surface.js
│   └── tests/                  #   pytest suites
└── agentui-node/               ← Node/TypeScript runtime (mirrors agentui/)
    ├── src/server.ts           #   node:http server (:8787)
    ├── src/<engine>.ts         #   Node twin of each Python engine
    ├── src/discovery.ts        #   Node twin of discovery.py
    ├── discovery.json          #   byte-identical copy of agentui/discovery.json
    ├── static/                 #   byte-identical copy of agentui/static/
    └── test/                   #   node:test suites
```

---

## 5. Test it

Run the same three commands CI runs, from the repo root:

```powershell
cd agentui        ; py -m pytest tests -q        # Python suite (pytest)
cd ../agentui-node ; pnpm run typecheck          # tsc --noEmit
pnpm test                                        # Node suite (node:test)
cd ../agentui/web  ; npm run build               # A2UI bundle builds
```

Every module is covered by a dedicated suite in each runtime, and both read the **same** golden
fixtures under `tests/fixtures/`, so the two implementations can't silently drift apart.

### The mirrored-runtime rule

This repo ships **two complete implementations of the same behaviour**. When you change anything,
change it in **both**, and keep them provably identical:

| Kind of file | Rule |
|---|---|
| Engines (`agentui/x.py` ⇄ `agentui-node/src/x.ts`) | Same interface, same output. Guarded by a parity test. |
| Config / static (`*.json`, `static/*.html`, `static/*.js`) | **Byte-identical**. Copy with `Copy-Item`, then verify. |
| New state shape | Add a golden fixture under `tests/fixtures/`. |

Copy a config or static file and verify the pair (every line must report `Count 2`):

```powershell
Copy-Item agentui\discovery.json agentui-node\discovery.json -Force
Copy-Item agentui\static\music.html agentui-node\static\music.html -Force

Get-FileHash agentui\discovery.json, agentui-node\discovery.json -Algorithm MD5 |
  Group-Object Hash | Select-Object Count, Name
```

Any parity test failure or a `Count 1` line means the two runtimes have diverged.

### Definition of done for any change

1. Python + Node behave identically (guarded by a parity test).
2. A golden fixture exists under `tests/fixtures/` for any new state shape.
3. Config/static files copied byte-identical to `agentui-node/`, verified with
   `Get-FileHash -Algorithm MD5` (every pair `Count 2`).
4. `py -m pytest tests -q` and `pnpm test` are green; `pnpm run typecheck` clean; the web build OK.

---

## 6. Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs three jobs on every push to `main` and on
every pull request:

| Job | Working dir | Steps |
|---|---|---|
| **Python (pytest)** | `agentui` | `pip install -r requirements.txt` → `python -m pytest tests -q` |
| **Node (typecheck + test)** | `agentui-node` | `pnpm install --frozen-lockfile` → `pnpm run typecheck` → `pnpm test` |
| **Web (A2UI build)** | `agentui/web` | `npm ci` → `npm run build` |

Python **3.12** and Node **22** are the CI versions. Keep local versions comparable.

---

## 7. Configuration

Copy [.env.example](.env.example) to `.env` in a runtime directory (or the repo root). `.env` configures
the **server only** — API keys are still browser-supplied per request and are never read from it.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | Python `8000`, Node `8787` | HTTP port. Set per runtime, or the two servers fight for one port. |
| `HOST` | `127.0.0.1` | Bind address. |
| `AGENT_GYM_RUNS_FILE` | `runs.json` | Run history / regression baseline (the only file either app writes). |
| `AGENT_GYM_MODELS_FILE` | `nebius_models.json` | Cached Nebius Token Factory catalog. |
| `AGENT_GYM_VOICE_FILE` | `voice_store.json` | Voice sessions / consent / annotation state. |
| `AGENT_GYM_MUSIC_FILE` | `music_store.json` | Music jobs / takes state. |
| `AGENT_GYM_STORE_ROOT` | `store` | Root directory for the tenant-scoped record store (`<root>/<tenant>.<collection>.jsonl`). |
| `AGENT_GYM_ALLOW_BODY_ACTOR` | unset | Set to `1` to let `resolve_actor` read the dev-only `body.actor` (otherwise ignored). |
| `BAZAI_VAULT_KEY` | unset | **Master key** that encrypts provider credentials at rest. The one secret the *server* reads from `.env` (not a browser key). Unset ⇒ the vault endpoints return **503**. |
| `BAZAI_VAULT_FILE` | `vault.json` | Encrypted credential-vault file. |
| `BAZAI_TASKS_FILE` | `tasks.jsonl` | Durable task-queue ledger (append-only JSONL). |

Each request is written as a one-line access log, e.g.
`[agentui] GET /api/runs -> 200 (3 ms)`. `GET /api/health` is a readiness probe.

---

## 8. Working with the discovery stack

The agent-friendly surfaces (`/.well-known/ai-catalog.json`, `/.well-known/agent-card.json`,
`/.well-known/mcp.json`, the OAuth metadata documents, `/openapi.json`, `/llms.txt`, `/auth.md`,
`/robots.txt`, `/api/discovery` and the `POST /mcp` JSON-RPC endpoint) are all rendered from **one**
data file.

**`agentui/discovery.json` is the single source of truth.** Edit it there, then mirror it and re-verify:

1. Edit `agentui/discovery.json` (identity, links, scopes, capabilities, tools, tags, schemas, routes).
2. Copy it byte-identical: `Copy-Item agentui\discovery.json agentui-node\discovery.json -Force`.
3. Both renderers (`agentui/discovery.py`, `agentui-node/src/discovery.ts`) pick the change up
   automatically — there is no template to touch unless you change the *shape* of a document.
4. If a document's rendered output changes, regenerate `tests/fixtures/discovery_golden.json` by
   rendering every surface at the fixture origin/version, then run the suites (§5). The parity tests
   compare the golden file against both runtimes byte-for-byte.
5. Add the new surface to both `JSON_SURFACES`/`TEXT_SURFACES` maps (Python and TS) and to the route
   table in both servers.

**`POST /mcp`** speaks MCP JSON-RPC (`initialize`, `ping`, `tools/list`, `tools/call`). The envelope
lives in the shared `discovery` module so both runtimes share it; each server only supplies a
`call(name, origin)` closure mapping the 14 read-only tools to its REST handlers. Add a tool by
adding it to `discovery.json` `tools[]`, implementing the handler in the server's tool map, and
mapping it in `discovery.json` `routes[]`.

See [API.md](API.md#discovery-surfaces) for the full surface list and the tool → HTTP mapping.

---

## 9. Troubleshooting

| Symptom | Fix |
|---|---|
| Port already in use | Another server is running. Stop it or set a different `PORT`. |
| Python changes don't take effect | Uvicorn is not in reload mode — restart `py app.py`. |
| Node changes don't take effect | `pnpm start` has no watch mode — restart it. |
| Stale UI in the browser | Hard-refresh (`Ctrl+F5`); static pages are served with a short max-age. |
| Parity test fails after editing a config/static file | You edited one copy only. Re-copy and verify with `Get-FileHash -Algorithm MD5`. |
| `/openapi.json` shows an unrelated spec | The custom route must win over FastAPI's built-in one — `app = FastAPI(..., openapi_url="/api/openapi-native.json")` parks the native spec elsewhere. |
| Run fails immediately with an `error` frame | `OPENAI_API_KEY` / `NEBIUS_API_KEY` missing or invalid — use **Check keys**. |
| No sandbox execution | Set `E2B_API_KEY`; otherwise Execution falls back to the reasoning hypothesis. |
