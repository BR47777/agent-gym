#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

python -m pip install -e . >/dev/null

(
  cd "$ROOT/apps/web"
  npm install >/dev/null
  npm run dev -- --host 0.0.0.0 --port 3000
) &

python -m uvicorn apps.api.main:app --host 0.0.0.0 --port 8001
