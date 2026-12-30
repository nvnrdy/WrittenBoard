import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertLifecycleEmulatorLaunch } from '../scripts/emulator-lifecycle-guard'
import { EMULATOR_PROJECT_ID, EMULATOR_STORAGE_BUCKET } from '../scripts/emulator-seed-broadcast-guard'

const baseEnv = {
  GCLOUD_PROJECT: EMULATOR_PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: EMULATOR_PROJECT_ID,
  FIREBASE_PROJECT_ID: EMULATOR_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: EMULATOR_PROJECT_ID,
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  FIREBASE_STORAGE_BUCKET: EMULATOR_STORAGE_BUCKET,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: EMULATOR_STORAGE_BUCKET,
  BROADCAST_MODE: 'dry-run',
}

describe('emulator lifecycle guard', () => {
  it('allows isolated demo-writtenboard dry-run env', () => {
    expect(assertLifecycleEmulatorLaunch(baseEnv).projectId).toBe(EMULATOR_PROJECT_ID)
  })

  it('refuses production project and credentials', () => {
    expect(() => assertLifecycleEmulatorLaunch({
      ...baseEnv,
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      GCLOUD_PROJECT: 'writtenboard',
      GOOGLE_CLOUD_PROJECT: 'writtenboard',
    })).toThrow(/writtenboard|demo-writtenboard/)
    expect(() => assertLifecycleEmulatorLaunch({
      ...baseEnv,
      GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\prod.json',
    })).toThrow(/GOOGLE_APPLICATION_CREDENTIALS/)
  })

  it('refuses rtmp / youtube configuration', () => {
    expect(() => assertLifecycleEmulatorLaunch({
      ...baseEnv,
      BROADCAST_MODE: 'rtmp',
      YOUTUBE_STREAM_KEY: 'x',
    })).toThrow(/rtmp|YOUTUBE/i)
  })

  it('wrapper does not load .env.local and forces dry-run', () => {
    const ps1 = readFileSync(resolve(process.cwd(), 'scripts/emulator-lifecycle-test.ps1'), 'utf8')
    expect(ps1).toContain('demo-writtenboard')
    expect(ps1).toContain('127.0.0.1:8080')
    expect(ps1).toContain('FIREBASE_AUTH_EMULATOR_HOST')
    expect(ps1).toContain('127.0.0.1:9099')
    expect(ps1).toContain('127.0.0.1:9199')
    expect(ps1).toContain("BROADCAST_MODE = $ExpectedMode")
    expect(ps1).toContain('dry-run')
    expect(ps1).toMatch(/Does NOT load \.env\.local/)
    expect(ps1).not.toMatch(/Get-Content.*\.env\.local|dotenv|bootstrap-admin-env/)
    expect(ps1).toContain('YOUTUBE_STREAM_KEY')
    expect(ps1).toContain('emulator-lifecycle-test.ts')
  })
})
