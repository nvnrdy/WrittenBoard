#Requires -Version 5.1
<#
.SYNOPSIS
  One-shot visitor-to-revocation validation against local Firebase emulators.

.DESCRIPTION
  Hard isolation for THIS process:
  - Forces project demo-writtenboard and loopback Auth, Firestore, and Storage
  - Forces BROADCAST_MODE=dry-run and unsets YouTube, RTMP, OBS, and record targets
  - Does NOT load .env.local / .firebaserc values into the script environment
  - Rebuilds Next with public synthetic demo web config and the loopback Auth emulator opt-in
  - Set WRITTENBOARD_REUSE_NEXT_BUILD=1 to keep an existing build after that same public config
  - Starts emulators with firebase emulators:exec and shuts them down with the script
  - The node harness starts next start only for API and browser checks, then taskkills it
  - Does not deploy, push, start the broadcast worker, or open a real OBS/RTMP socket
  - Does NOT load .env.local

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1
#>
$ErrorActionPreference = 'Stop'

$ExpectedProject = 'demo-writtenboard'
$ExpectedFirestore = '127.0.0.1:8080'
$ExpectedAuth = '127.0.0.1:9099'
$ExpectedStorage = '127.0.0.1:9199'
$ExpectedBucket = 'demo-writtenboard.appspot.com'

function Test-TcpOpen([string]$HostName, [int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect($HostName, $Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(400)
    if (-not $ok) { return $false }
    $client.EndConnect($iar) | Out-Null
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

foreach ($name in @('.env.local', '.env.production.local', '.env.development.local')) {
  if (Test-Path -LiteralPath (Join-Path $root $name)) {
    throw "Refusing to build: $name is present. The lifecycle harness must not load local env files."
  }
}

$env:GCLOUD_PROJECT = $ExpectedProject
$env:GOOGLE_CLOUD_PROJECT = $ExpectedProject
$env:FIREBASE_PROJECT_ID = $ExpectedProject
$env:NEXT_PUBLIC_FIREBASE_PROJECT_ID = $ExpectedProject
$env:FIRESTORE_EMULATOR_HOST = $ExpectedFirestore
$env:FIREBASE_AUTH_EMULATOR_HOST = $ExpectedAuth
$env:FIREBASE_STORAGE_EMULATOR_HOST = $ExpectedStorage
$env:FIREBASE_STORAGE_BUCKET = $ExpectedBucket
$env:NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = $ExpectedBucket
$env:BROADCAST_MODE = 'dry-run'
$env:APP_CHECK_MODE = 'off'
# Public synthetic web config. These are not secrets. The Auth emulator accepts any API key.
$env:NEXT_PUBLIC_FIREBASE_API_KEY = 'demo-api-key'
$env:NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN = 'demo-writtenboard.firebaseapp.com'
$env:NEXT_PUBLIC_FIREBASE_APP_ID = '1:000000000000:web:demo'
$env:NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST = $ExpectedAuth
$env:NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR = 'demo-loopback'
Remove-Item Env:NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY -ErrorAction SilentlyContinue

foreach ($name in @(
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'FIREBASE_CONFIG',
  'YOUTUBE_STREAM_KEY',
  'BROADCAST_RTMP_URL',
  'BROADCAST_RECORD_FILE',
  'OBS_WEBSOCKET_PASSWORD',
  'OBS_WEBSOCKET_URL',
  'CLEANUP_JOB_SECRET',
  'OPENAI_API_KEY',
  'WRITTENBOARD_CONFIRM_PRODUCTION'
)) {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}

$nextDir = Join-Path $root '.next'
$reuseBuild = $env:WRITTENBOARD_REUSE_NEXT_BUILD -eq '1'
if ($reuseBuild) {
  Write-Host 'Reusing the existing production build (WRITTENBOARD_REUSE_NEXT_BUILD=1).' -ForegroundColor Cyan
  if (-not (Test-Path -LiteralPath (Join-Path $nextDir 'BUILD_ID'))) {
    throw 'Refusing to reuse: .next\BUILD_ID is missing. Run npm run build with the synthetic demo config first.'
  }
  npx.cmd tsx scripts/assert-synthetic-demo-build.ts
  if ($LASTEXITCODE -ne 0) { throw "synthetic demo build check failed ($LASTEXITCODE)" }
} else {
  if (Test-Path -LiteralPath $nextDir) {
    Remove-Item -LiteralPath $nextDir -Recurse -Force
  }
  Write-Host 'Building with public synthetic demo config (no private key, Auth emulator opt-in):' -ForegroundColor Cyan
  npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build failed ($LASTEXITCODE)" }
  if (-not (Test-Path -LiteralPath (Join-Path $root '.next\BUILD_ID'))) {
    throw 'Production build is missing after npm run build.'
  }
}

foreach ($port in 8080, 9099, 9199, 4000, 4400, 3117) {
  if (Test-TcpOpen '127.0.0.1' $port) {
    throw "Port 127.0.0.1:$port is already in use. Refusing to attach to an unknown process."
  }
}

Write-Host 'E2E lifecycle (demo-writtenboard, loopback emulators, dry-run, no real OBS/RTMP):' -ForegroundColor Cyan
Write-Host "  project   = $ExpectedProject"
Write-Host "  auth      = $ExpectedAuth"
Write-Host "  firestore = $ExpectedFirestore"
Write-Host "  storage   = $ExpectedStorage"
Write-Host '  (.env.local not loaded; credentials unset; next start and emulators stop with this command)'

firebase emulators:exec --only auth,firestore,storage --project demo-writtenboard "npx tsx scripts/emulator-e2e-lifecycle.ts"
exit $LASTEXITCODE
