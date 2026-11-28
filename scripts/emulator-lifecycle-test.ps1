#Requires -Version 5.1
<#
.SYNOPSIS
  Run automated broadcast lifecycle control tests against Firebase emulators only (dry-run).

.DESCRIPTION
  Hard isolation for THIS process:
  - Forces project demo-writtenboard
  - Forces Firestore 127.0.0.1:8080, Auth 127.0.0.1:9099, and Storage 127.0.0.1:9199
  - Auth host is set so Admin cannot fall through to production Auth. The Auth emulator does not have to be running.
  - Unsets service-account keys, ADC path, YouTube/RTMP settings
  - Forces BROADCAST_MODE=dry-run (no ffmpeg recording, no RTMP)
  - Does NOT load .env.local / .firebaserc
  - Uses isolated emu-life-* documents and deletes them afterward
  - Does not touch workers\.work recordings

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\emulator-lifecycle-test.ps1
#>
$ErrorActionPreference = 'Stop'

$ExpectedProject = 'demo-writtenboard'
$ExpectedFirestore = '127.0.0.1:8080'
$ExpectedAuth = '127.0.0.1:9099'
$ExpectedStorage = '127.0.0.1:9199'
$ExpectedBucket = 'demo-writtenboard.appspot.com'
$ExpectedMode = 'dry-run'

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

if (-not (Test-Path -LiteralPath (Join-Path $root 'workers\broadcast\config.ts'))) {
  throw @"
Modular worker not found. Check out broadcast-worker-rebuild first:
  git checkout broadcast-worker-rebuild
  powershell -ExecutionPolicy Bypass -File .\scripts\emulator-lifecycle-test.ps1
"@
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
$env:BROADCAST_MODE = $ExpectedMode

foreach ($name in @(
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'FIREBASE_CONFIG',
  'YOUTUBE_STREAM_KEY',
  'BROADCAST_RTMP_URL',
  'BROADCAST_RECORD_FILE',
  'CLEANUP_JOB_SECRET',
  'OPENAI_API_KEY'
)) {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}

Assert-ExactEnv 'FIREBASE_PROJECT_ID' $ExpectedProject
Assert-ExactEnv 'NEXT_PUBLIC_FIREBASE_PROJECT_ID' $ExpectedProject
Assert-ExactEnv 'FIRESTORE_EMULATOR_HOST' $ExpectedFirestore
Assert-ExactEnv 'FIREBASE_AUTH_EMULATOR_HOST' $ExpectedAuth
Assert-ExactEnv 'FIREBASE_STORAGE_EMULATOR_HOST' $ExpectedStorage
Assert-ExactEnv 'BROADCAST_MODE' $ExpectedMode

if (-not (Test-Tcp '127.0.0.1' 8080)) {
  throw 'Firestore emulator not reachable at 127.0.0.1:8080.'
}
if (-not (Test-Tcp '127.0.0.1' 9199)) {
  throw 'Storage emulator not reachable at 127.0.0.1:9199.'
}

Write-Host 'Emulator lifecycle tests (dry-run, isolated emu-life-* docs):' -ForegroundColor Cyan
Write-Host "  project   = $ExpectedProject"
Write-Host "  firestore = $ExpectedFirestore"
Write-Host "  storage   = $ExpectedStorage"
Write-Host "  mode      = $ExpectedMode"
Write-Host '  (.env.local not loaded; SA/ADC/YouTube unset; recordings untouched)'

npx --yes tsx .\scripts\emulator-lifecycle-test.ts
exit $LASTEXITCODE
