#Requires -Version 5.1
<#
.SYNOPSIS
  Launch the WrittenBoard broadcast worker against Firebase emulators only (OBS mode).

.DESCRIPTION
  Hard isolation for THIS process:
  - Forces project demo-writtenboard (both FIREBASE_PROJECT_ID and NEXT_PUBLIC_FIREBASE_PROJECT_ID)
  - Forces Storage bucket demo-writtenboard.appspot.com (both FIREBASE_* and NEXT_PUBLIC_*)
  - Forces Firestore emulator 127.0.0.1:8080, Auth emulator 127.0.0.1:9099, and Storage emulator 127.0.0.1:9199
  - Auth host is set so Admin cannot fall through to production Auth. The Auth emulator does not have to be running.
  - Unsets service-account keys, ADC path, and YouTube stream settings
  - Forces BROADCAST_MODE=obs (never RTMP / never YouTube stream key)
  - Forces OBS_WEBSOCKET_URL=ws://127.0.0.1:4455
  - Requires OBS_WEBSOCKET_PASSWORD already set in THIS shell (never printed)
  - Does NOT load or modify .env.local / .firebaserc
  - Worker startup additionally refuses if OBS streaming/recording is ON

  Env must be set BEFORE Node loads workers/broadcast-worker.ts.

.EXAMPLE
  $env:OBS_WEBSOCKET_PASSWORD = 'your-local-obs-password'
  powershell -ExecutionPolicy Bypass -File .\scripts\emulator-run-obs.ps1
#>
$ErrorActionPreference = 'Stop'

$ExpectedProject = 'demo-writtenboard'
$ExpectedFirestore = '127.0.0.1:8080'
$ExpectedAuth = '127.0.0.1:9099'
$ExpectedStorage = '127.0.0.1:9199'
$ExpectedBucket = 'demo-writtenboard.appspot.com'
$ExpectedMode = 'obs'
$ExpectedObsUrl = 'ws://127.0.0.1:4455'

function Assert-ExactEnv([string]$Name, [string]$Expected) {
  $actual = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if ([string]::IsNullOrWhiteSpace($actual)) {
    throw "Missing process env $Name (expected '$Expected')."
  }
  if ($actual -ne $Expected) {
    throw "Unsafe env $Name='$actual' (expected '$Expected'). Refusing to continue."
  }
}

function Test-Tcp([string]$HostName, [int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect($HostName, $Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(1500)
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

if (-not (Test-Path -LiteralPath (Join-Path $root 'workers\broadcast\obs\presenter.ts'))) {
  throw @"
OBS presenter not found (workers/broadcast/obs/presenter.ts missing).
Check out the rebuild branch first, then re-run:
  git checkout broadcast-worker-rebuild
  powershell -ExecutionPolicy Bypass -File .\scripts\emulator-run-obs.ps1
"@
}

if ([string]::IsNullOrWhiteSpace($env:OBS_WEBSOCKET_PASSWORD)) {
  throw 'OBS_WEBSOCKET_PASSWORD must be set in this shell before launch (do not put it in .env.local).'
}

$workDir = Join-Path $root 'workers\.work'
New-Item -ItemType Directory -Force -Path $workDir | Out-Null

# --- Force emulator + OBS configuration for THIS process only ---
$env:GCLOUD_PROJECT = $ExpectedProject
$env:GOOGLE_CLOUD_PROJECT = $ExpectedProject
$env:FIREBASE_PROJECT_ID = $ExpectedProject
$env:NEXT_PUBLIC_FIREBASE_PROJECT_ID = $ExpectedProject
$env:FIRESTORE_EMULATOR_HOST = $ExpectedFirestore
$env:FIREBASE_AUTH_EMULATOR_HOST = $ExpectedAuth
$env:FIREBASE_STORAGE_EMULATOR_HOST = $ExpectedStorage
$env:FIREBASE_STORAGE_BUCKET = $ExpectedBucket
$env:NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = $ExpectedBucket
$env:BROADCAST_MODE = $ExpectedMode
$env:BROADCAST_WORK_DIR = $workDir
$env:OBS_WEBSOCKET_URL = $ExpectedObsUrl
# OBS_WEBSOCKET_PASSWORD retained from caller shell; never written to logs below.
# BROADCAST_HOLD_MS is intentionally NOT unset: if the caller set it (e.g. 45000 for C3),
# it is inherited by the worker child process. Do not force a default here.

# Strip production credentials and YouTube RTMP material from this process.
foreach ($name in @(
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'FIREBASE_CONFIG',
  'FIREBASE_BOOTSTRAP_ADMIN_UID',
  'YOUTUBE_STREAM_KEY',
  'BROADCAST_RTMP_URL',
  'BROADCAST_RECORD_FILE',
  'CLEANUP_JOB_SECRET',
  'OPENAI_API_KEY',
  'WRITTENBOARD_CONFIRM_PRODUCTION'
)) {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}

Assert-ExactEnv 'FIREBASE_PROJECT_ID' $ExpectedProject
Assert-ExactEnv 'NEXT_PUBLIC_FIREBASE_PROJECT_ID' $ExpectedProject
Assert-ExactEnv 'GCLOUD_PROJECT' $ExpectedProject
Assert-ExactEnv 'GOOGLE_CLOUD_PROJECT' $ExpectedProject
Assert-ExactEnv 'FIRESTORE_EMULATOR_HOST' $ExpectedFirestore
Assert-ExactEnv 'FIREBASE_AUTH_EMULATOR_HOST' $ExpectedAuth
Assert-ExactEnv 'FIREBASE_STORAGE_EMULATOR_HOST' $ExpectedStorage
Assert-ExactEnv 'FIREBASE_STORAGE_BUCKET' $ExpectedBucket
Assert-ExactEnv 'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET' $ExpectedBucket
Assert-ExactEnv 'BROADCAST_MODE' $ExpectedMode
Assert-ExactEnv 'OBS_WEBSOCKET_URL' $ExpectedObsUrl

if ($env:FIREBASE_PROJECT_ID -eq 'writtenboard' -or $env:NEXT_PUBLIC_FIREBASE_PROJECT_ID -eq 'writtenboard') {
  throw 'Production project id detected. Aborting.'
}
if (-not [string]::IsNullOrWhiteSpace($env:FIREBASE_PRIVATE_KEY) -or -not [string]::IsNullOrWhiteSpace($env:FIREBASE_CLIENT_EMAIL)) {
  throw 'Service-account credentials still set after unset. Aborting.'
}
if (-not [string]::IsNullOrWhiteSpace($env:GOOGLE_APPLICATION_CREDENTIALS)) {
  throw 'GOOGLE_APPLICATION_CREDENTIALS still set after unset. Aborting.'
}
if (-not [string]::IsNullOrWhiteSpace($env:FIREBASE_CONFIG)) {
  throw 'FIREBASE_CONFIG still set after unset. Aborting.'
}
if (-not [string]::IsNullOrWhiteSpace($env:YOUTUBE_STREAM_KEY) -or -not [string]::IsNullOrWhiteSpace($env:BROADCAST_RTMP_URL)) {
  throw 'YouTube/RTMP env still set after unset. Aborting.'
}
if ($env:BROADCAST_MODE -ne 'obs') {
  throw 'BROADCAST_MODE must remain obs. Aborting.'
}
if ([string]::IsNullOrWhiteSpace($env:OBS_WEBSOCKET_PASSWORD)) {
  throw 'OBS_WEBSOCKET_PASSWORD missing after setup. Aborting.'
}

if (-not (Test-Tcp '127.0.0.1' 8080)) {
  throw 'Firestore emulator not reachable at 127.0.0.1:8080.'
}
if (-not (Test-Tcp '127.0.0.1' 9199)) {
  throw 'Storage emulator not reachable at 127.0.0.1:9199.'
}
if (-not (Test-Tcp '127.0.0.1' 4455)) {
  throw 'OBS WebSocket not reachable at 127.0.0.1:4455. Start OBS with WebSocket enabled (streaming/recording OFF).'
}

$holdMsDisplay = $env:BROADCAST_HOLD_MS
if ([string]::IsNullOrWhiteSpace($holdMsDisplay)) {
  $holdMsDisplay = '(unset → worker default 8000)'
} else {
  # Re-assert so nested npx/tsx definitely see the same process value.
  $env:BROADCAST_HOLD_MS = $holdMsDisplay
  Assert-ExactEnv 'BROADCAST_HOLD_MS' $holdMsDisplay
}

Write-Host 'Emulator worker launch (OBS mode only):' -ForegroundColor Cyan
Write-Host "  project     = $ExpectedProject"
Write-Host "  firestore   = $ExpectedFirestore"
Write-Host "  auth        = $ExpectedAuth"
Write-Host "  storage     = $ExpectedStorage"
Write-Host "  bucket      = $ExpectedBucket"
Write-Host "  mode        = $ExpectedMode"
Write-Host "  holdMs      = $holdMsDisplay" -ForegroundColor Yellow
Write-Host "  obs url     = $ExpectedObsUrl"
Write-Host '  obs password = (set, not printed)' -ForegroundColor Yellow
Write-Host '  (.env.local not loaded; SA/ADC/YouTube env unset in this process)'
Write-Host '  Worker will refuse to claim if OBS streaming or recording is ON.'

Write-Host 'Running preflight isolation checks...' -ForegroundColor Cyan
npx --yes tsx .\scripts\emulator-run-obs-preflight.ts
if ($LASTEXITCODE -ne 0) {
  throw "Preflight failed with exit code $LASTEXITCODE"
}

Write-Host 'Starting OBS worker (Ctrl+C to stop). Worker was not started by a previous step.' -ForegroundColor Green
npx --yes tsx .\workers\broadcast-worker.ts
exit $LASTEXITCODE
