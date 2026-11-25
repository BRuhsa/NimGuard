# NimGuard — Windows setup script
#
# Checks Node.js, installs dependencies, creates .env from the template, and
# prints startup instructions. Run with:  powershell -ExecutionPolicy Bypass -File setup.ps1

$ErrorActionPreference = 'Stop'

Write-Host "==> NimGuard setup" -ForegroundColor Cyan

# --- 1. Check Node.js (requires 18+) -----------------------------------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js is not installed or not on PATH. Install from https://nodejs.org/ (requires Node.js 18 or newer)."
    exit 1
}
$nodeVersion = [int]((node -v) -replace 'v', '' -split '\.' | Select-Object -First 1)
if ($nodeVersion -lt 18) {
    Write-Error "Node.js $nodeVersion detected, but NimGuard requires Node.js 18 or newer."
    exit 1
}
Write-Host "   Node.js $(node -v) detected" -ForegroundColor Green

# --- 2. Install dependencies -------------------------------------------------
Write-Host "==> Installing dependencies (npm install)" -ForegroundColor Cyan
npm install
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# --- 3. Create .env from template if missing ---------------------------------
if (-not (Test-Path '.env')) {
    Write-Host "==> Creating .env from .env.example" -ForegroundColor Cyan
    Copy-Item '.env.example' '.env'
    Write-Host "   Edit .env and set NIM_API_KEY before starting." -ForegroundColor Yellow
} else {
    Write-Host "   .env already exists, leaving it unchanged." -ForegroundColor Green
}

# --- 4. Next steps -----------------------------------------------------------
Write-Host ""
Write-Host "Setup complete." -ForegroundColor Green
Write-Host "  1. Edit .env and set NIM_API_KEY (your NVIDIA NIM API key)."
Write-Host "  2. Start the proxy:  npm start"
Write-Host "  3. Status endpoint:  http://127.0.0.1:8765/_/status"
Write-Host "  4. Client base URL:  http://127.0.0.1:8765/v1  (any non-empty API key placeholder)"
