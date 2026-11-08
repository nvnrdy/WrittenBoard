import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertE2eLifecycleEmulator } from '../scripts/emulator-e2e-lifecycle-guard'
import { EMULATOR_PROJECT_ID, EMULATOR_STORAGE_BUCKET } from '../scripts/emulator-seed-broadcast-guard'

const baseEnv = {
  GCLOUD_PROJECT: EMULATOR_PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: EMULATOR_PROJECT_ID,
  FIREBASE_PROJECT_ID: EMULATOR_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: EMULATOR_PROJECT_ID,
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  FIREBASE_STORAGE_BUCKET: EMULATOR_STORAGE_BUCKET,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: EMULATOR_STORAGE_BUCKET,
  BROADCAST_MODE: 'dry-run',
}

describe('e2e lifecycle emulator guard', () => {
  it('allows isolated demo-writtenboard dry-run env', () => {
    expect(assertE2eLifecycleEmulator(baseEnv).projectId).toBe(EMULATOR_PROJECT_ID)
  })

  it('refuses production, credentials, remote hosts, and live broadcast env', () => {
    expect(() => assertE2eLifecycleEmulator({
      ...baseEnv,
      FIREBASE_PROJECT_ID: 'writtenboard',
      GCLOUD_PROJECT: 'writtenboard',
      GOOGLE_CLOUD_PROJECT: 'writtenboard',
    })).toThrow(/demo-writtenboard/)
    expect(() => assertE2eLifecycleEmulator({
      ...baseEnv,
      GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\prod.json',
    })).toThrow(/GOOGLE_APPLICATION_CREDENTIALS/)
    expect(() => assertE2eLifecycleEmulator({
      ...baseEnv,
      FIREBASE_AUTH_EMULATOR_HOST: '10.0.0.8:9099',
    })).toThrow(/127\.0\.0\.1:9099/)
    expect(() => assertE2eLifecycleEmulator({
      ...baseEnv,
      BROADCAST_MODE: 'rtmp',
      YOUTUBE_STREAM_KEY: 'secret',
    })).toThrow(/rtmp|YOUTUBE/i)
    expect(() => assertE2eLifecycleEmulator({
      ...baseEnv,
      OBS_WEBSOCKET_PASSWORD: 'secret',
      OBS_WEBSOCKET_URL: 'ws://example.com:4455',
    })).toThrow(/OBS_WEBSOCKET/)
    expect(() => assertE2eLifecycleEmulator({
      ...baseEnv,
      BROADCAST_RECORD_FILE: 'C:\\clip.flv',
    })).toThrow(/BROADCAST_RECORD_FILE/)
  })

  it('wrapper starts demo emulators and does not deploy, record, or load .env.local', () => {
    const ps1 = readFileSync(resolve(process.cwd(), 'scripts/emulator-e2e-lifecycle.ps1'), 'utf8')
    const harness = readFileSync(resolve(process.cwd(), 'scripts/emulator-e2e-lifecycle.ts'), 'utf8')
    expect(ps1).toContain('demo-writtenboard')
    expect(ps1).toContain('127.0.0.1:8080')
    expect(ps1).toContain('127.0.0.1:9099')
    expect(ps1).toContain('127.0.0.1:9199')
    expect(ps1).toContain('3117')
    expect(ps1).toContain('emulators:exec')
    expect(ps1).toContain('--project demo-writtenboard')
    expect(ps1).toContain('emulator-e2e-lifecycle.ts')
    expect(ps1).toContain("BROADCAST_MODE = 'dry-run'")
    expect(ps1).toMatch(/Does NOT load \.env\.local/)
    expect(ps1).not.toMatch(/Get-Content.*\.env\.local|dotenv|bootstrap-admin-env/)
    expect(ps1).not.toMatch(/firebase deploy|emulators:start/)
    expect(ps1).toContain('YOUTUBE_STREAM_KEY')
    expect(ps1).toContain('OBS_WEBSOCKET_PASSWORD')
    expect(ps1).toContain("NEXT_PUBLIC_FIREBASE_API_KEY = 'demo-api-key'")
    expect(ps1).toContain("NEXT_PUBLIC_FIREBASE_APP_ID = '1:000000000000:web:demo'")
    expect(ps1).toContain('NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST = $ExpectedAuth')
    expect(ps1).toContain("NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR = 'demo-loopback'")
    expect(ps1).toContain('npm.cmd run build')
    expect(ps1).toContain('Remove-Item -LiteralPath $nextDir')
    expect(ps1).toContain("WRITTENBOARD_REUSE_NEXT_BUILD -eq '1'")
    expect(ps1).toContain('scripts/assert-synthetic-demo-build.ts')
    expect(ps1.indexOf("WRITTENBOARD_REUSE_NEXT_BUILD -eq '1'")).toBeLessThan(
      ps1.indexOf('Remove-Item -LiteralPath $nextDir'),
    )
    expect(ps1).not.toMatch(/FIREBASE_PRIVATE_KEY\s*=/)
    expect(harness).toContain('delete env.FIREBASE_CONFIG')
    expect(harness).toContain('DEMO_FIRESTORE_EMULATOR_HOST')
    expect(harness).toContain('emulator-loopback')
    expect(harness).toContain('is not a GCS signed URL')
    expect(harness).toContain('Refusing emulator put')
    expect(harness).toContain('scripts/emulator-lifecycle-test.ts')
    expect(harness).toContain('scripts/emulator-security-rules.ts')
    expect(harness).toContain('taskkill')
    expect(harness).toContain('claimBlockedByEncoder')
    expect(harness).toContain('holdingRestored: false')
    expect(harness).toContain('backpressure')
    expect(harness).not.toContain('new EncoderSink')
    expect(harness).not.toContain('createObsClient')
    expect(harness).not.toMatch(/firebase deploy/)
  })
})
