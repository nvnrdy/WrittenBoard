#Requires -Version 5.1
<#
.SYNOPSIS
  Rules-enforced Auth, Firestore, and Storage checks against local emulators.

.DESCRIPTION
  Hard isolation for THIS process:
  - Forces project demo-writtenboard
  - Uses only loopback emulator ports
  - Unsets service-account keys and ADC
  - Does NOT load .env.local / .firebaserc values into the script environment
  - Starts emulators with firebase emulators:exec and shuts them down with the script
  - Does not deploy rules or touch the production project

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\emulator-security-rules.ps1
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

$env:GCLOUD_PROJECT = $ExpectedProject
$env:GOOGLE_CLOUD_PROJECT = $ExpectedProject
$env:FIREBASE_PROJECT_ID = $ExpectedProject
$env:NEXT_PUBLIC_FIREBASE_PROJECT_ID = $ExpectedProject
$env:FIRESTORE_EMULATOR_HOST = $ExpectedFirestore
$env:FIREBASE_AUTH_EMULATOR_HOST = $ExpectedAuth
$env:FIREBASE_STORAGE_EMULATOR_HOST = $ExpectedStorage
$env:FIREBASE_STORAGE_BUCKET = $ExpectedBucket
$env:NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = $ExpectedBucket

foreach ($name in @(
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'FIREBASE_CONFIG',
  'YOUTUBE_STREAM_KEY',
  'BROADCAST_RTMP_URL',
  'CLEANUP_JOB_SECRET',
  'OPENAI_API_KEY'
)) {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}

foreach ($port in 8080, 9099, 9199, 4000, 4400) {
  if (Test-TcpOpen '127.0.0.1' $port) {
    throw "Port 127.0.0.1:$port is already in use. Refusing to attach to an unknown emulator."
  }
}

Write-Host 'Security rules emulator (client SDK, demo-writtenboard, loopback only):' -ForegroundColor Cyan
Write-Host "  project   = $ExpectedProject"
Write-Host "  auth      = $ExpectedAuth"
Write-Host "  firestore = $ExpectedFirestore"
Write-Host "  storage   = $ExpectedStorage"
Write-Host '  (.env.local not loaded; credentials unset; emulators stop with this command)'

firebase emulators:exec --only auth,firestore,storage --project demo-writtenboard "npx tsx scripts/emulator-security-rules.ts"
exit $LASTEXITCODE
