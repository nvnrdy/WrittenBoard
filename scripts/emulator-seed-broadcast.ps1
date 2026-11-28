#Requires -Version 5.1
<#
.SYNOPSIS
  Seed the local Firebase emulators with approved WrittenBoard queue items.

.DESCRIPTION
  Hard-isolates the process from production:
  - Forces project demo-writtenboard
  - Forces Firestore emulator 127.0.0.1:8080, Auth emulator 127.0.0.1:9099, and Storage emulator 127.0.0.1:9199
  - Auth host is set so Admin cannot fall through to production Auth. The Auth emulator does not have to be running.
  - Unsets service-account / ADC credential env vars for this process only
  - Does NOT read or modify .env.local or .firebaserc

  Does not start the broadcast worker.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\emulator-seed-broadcast.ps1
#>
$ErrorActionPreference = 'Stop'

$ExpectedProject = 'demo-writtenboard'
$ExpectedFirestore = '127.0.0.1:8080'
$ExpectedAuth = '127.0.0.1:9099'
$ExpectedStorage = '127.0.0.1:9199'
$ExpectedBucket = 'demo-writtenboard.appspot.com'

function Assert-ExactEnv([string]$Name, [string]$Expected) {
  $actual = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if ([string]::IsNullOrWhiteSpace($actual)) {
    throw "Missing process env $Name (expected '$Expected')."
  }
  if ($actual -ne $Expected) {
    throw "Unsafe env $Name='$actual' (expected '$Expected'). Refusing to continue."
  }
}

# --- Force emulator endpoints for THIS PowerShell process only ---
$env:GCLOUD_PROJECT = $ExpectedProject
$env:FIREBASE_PROJECT_ID = $ExpectedProject
$env:GOOGLE_CLOUD_PROJECT = $ExpectedProject
$env:FIRESTORE_EMULATOR_HOST = $ExpectedFirestore
$env:FIREBASE_AUTH_EMULATOR_HOST = $ExpectedAuth
$env:FIREBASE_STORAGE_EMULATOR_HOST = $ExpectedStorage
$env:FIREBASE_STORAGE_BUCKET = $ExpectedBucket
$env:NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = $ExpectedBucket

# Strip production credential paths from this process (do not touch User/Machine env permanently).
foreach ($name in @(
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'FIREBASE_BOOTSTRAP_ADMIN_UID'
)) {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}

Assert-ExactEnv 'FIREBASE_PROJECT_ID' $ExpectedProject
Assert-ExactEnv 'GCLOUD_PROJECT' $ExpectedProject
Assert-ExactEnv 'FIRESTORE_EMULATOR_HOST' $ExpectedFirestore
Assert-ExactEnv 'FIREBASE_AUTH_EMULATOR_HOST' $ExpectedAuth
Assert-ExactEnv 'FIREBASE_STORAGE_EMULATOR_HOST' $ExpectedStorage

if ($env:FIREBASE_PROJECT_ID -eq 'writtenboard' -or $env:GCLOUD_PROJECT -eq 'writtenboard') {
  throw 'Production project id detected. Aborting.'
}

# Quick liveness checks — fail closed if emulators are down.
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

if (-not (Test-Tcp '127.0.0.1' 8080)) {
  throw 'Firestore emulator not reachable at 127.0.0.1:8080. Start it in the other PowerShell window first.'
}
if (-not (Test-Tcp '127.0.0.1' 9199)) {
  throw 'Storage emulator not reachable at 127.0.0.1:9199. Start it in the other PowerShell window first.'
}

$mediaDir = Join-Path $env:USERPROFILE 'wb-test\media'
$env:WB_TEST_MEDIA_DIR = $mediaDir
foreach ($name in @('test.png', 'clip6s.mp4', 'clip20s.mp4')) {
  $p = Join-Path $mediaDir $name
  if (-not (Test-Path -LiteralPath $p)) {
    throw "Missing test media file: $p"
  }
}

Write-Host "Seeding emulators only:" -ForegroundColor Cyan
Write-Host "  project  = $ExpectedProject"
Write-Host "  firestore= $ExpectedFirestore"
Write-Host "  storage  = $ExpectedStorage"
Write-Host "  bucket   = $ExpectedBucket"
Write-Host "  media    = $mediaDir"
Write-Host "  (credentials unset in this process; .env.local not loaded)"

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

npx --yes tsx .\scripts\emulator-seed-broadcast.ts
if ($LASTEXITCODE -ne 0) {
  throw "emulator-seed-broadcast.ts failed with exit code $LASTEXITCODE"
}

Write-Host "Done. Worker was NOT started." -ForegroundColor Green
