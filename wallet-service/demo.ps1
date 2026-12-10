# PowerShell equivalent of demo.sh for Windows.
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

py -m pip install -e . | Out-Null

$webDir = Join-Path $Root "apps\web"
Push-Location $webDir
npm install | Out-Null
Pop-Location

$web = Start-Process -FilePath "npm.cmd" -ArgumentList "run", "dev" `
    -WorkingDirectory $webDir -PassThru

try {
    py -m uvicorn apps.api.main:app --host 0.0.0.0 --port 8001
}
finally {
    if ($web -and -not $web.HasExited) {
        Stop-Process -Id $web.Id -Force
    }
}
