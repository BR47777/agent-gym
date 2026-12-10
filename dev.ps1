<#
.SYNOPSIS
  One-command dev runner for the Bazai Agent Gym (Python + Node parity runtimes).

.DESCRIPTION
  Starts both runtimes, each in its own PowerShell window (so you can watch the
  access log), and prints the URLs. With -Test it instead runs the full
  verification suite across both runtimes and exits with the aggregate status.

  Both runtimes expose the same web API, so you can point a client at either.
  API keys are typed in the browser per request and are never read from this repo.

.EXAMPLE
  ./dev.ps1
  Start both runtimes: Python on http://127.0.0.1:8000 and Node on http://127.0.0.1:8787.

.EXAMPLE
  ./dev.ps1 -Test
  Run pytest (Python) + tsc + node:test (Node) and report a single pass/fail.

.EXAMPLE
  ./dev.ps1 -PythonPort 8100 -NodePort 8200
  Start both runtimes on custom ports.
#>
param(
  [switch]$Test,
  [int]$PythonPort = 8000,
  [int]$NodePort = 8787
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

function Invoke-Suites {
  Write-Host "== Python: pytest ==" -ForegroundColor Cyan
  Push-Location (Join-Path $root "agentui")
  py -3 -m pytest tests -q
  $pyOk = ($LASTEXITCODE -eq 0)
  Pop-Location

  Write-Host "== Node: typecheck + test ==" -ForegroundColor Cyan
  Push-Location (Join-Path $root "agentui-node")
  pnpm run typecheck
  $tsOk = ($LASTEXITCODE -eq 0)
  pnpm test
  $nodeOk = ($LASTEXITCODE -eq 0)
  Pop-Location

  if ($pyOk -and $tsOk -and $nodeOk) {
    Write-Host "All suites passed." -ForegroundColor Green
    exit 0
  }
  Write-Host "One or more suites FAILED." -ForegroundColor Red
  exit 1
}

if ($Test) {
  Invoke-Suites
}

Write-Host "Starting the Bazai Agent Gym runtimes..." -ForegroundColor Cyan

$pyCmd = "`$env:PORT='$PythonPort'; Set-Location '$root\agentui'; " +
         "`$host.UI.RawUI.WindowTitle='BAZAI python :$PythonPort'; py -3 app.py"
Start-Process powershell -ArgumentList '-NoExit', '-Command', $pyCmd | Out-Null

$nodeCmd = "`$env:PORT='$NodePort'; Set-Location '$root\agentui-node'; " +
           "`$host.UI.RawUI.WindowTitle='BAZAI node :$NodePort'; pnpm start"
Start-Process powershell -ArgumentList '-NoExit', '-Command', $nodeCmd | Out-Null

Start-Sleep -Seconds 4

Write-Host ""
Write-Host "  Python  http://127.0.0.1:$PythonPort/   (console: /console)" -ForegroundColor Green
Write-Host "  Node    http://127.0.0.1:$NodePort/   (console: /console)" -ForegroundColor Green
Write-Host ""
Write-Host "  Discovery   http://127.0.0.1:$PythonPort/.well-known/ai-catalog.json"
Write-Host "  OpenAPI     http://127.0.0.1:$PythonPort/openapi.json"
Write-Host "  MCP         POST http://127.0.0.1:$PythonPort/mcp"
Write-Host "  Health      http://127.0.0.1:$PythonPort/api/health"
Write-Host ""
Write-Host "  Close the two windows to stop the runtimes. Run ./dev.ps1 -Test to verify." -ForegroundColor DarkGray
