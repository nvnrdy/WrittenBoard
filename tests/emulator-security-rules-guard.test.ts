import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertSecurityRulesEmulator } from '../scripts/emulator-security-rules-guard'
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
}

describe('security-rules emulator guard', () => {
  it('allows isolated demo-writtenboard loopback env', () => {
    expect(assertSecurityRulesEmulator(baseEnv).projectId).toBe(EMULATOR_PROJECT_ID)
  })

  it('refuses production project, credentials, and non-loopback hosts', () => {
    expect(() => assertSecurityRulesEmulator({
      ...baseEnv,
      FIREBASE_PROJECT_ID: 'writtenboard',
      GCLOUD_PROJECT: 'writtenboard',
      GOOGLE_CLOUD_PROJECT: 'writtenboard',
    })).toThrow(/demo-writtenboard/)
    expect(() => assertSecurityRulesEmulator({
      ...baseEnv,
      GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\prod.json',
    })).toThrow(/GOOGLE_APPLICATION_CREDENTIALS/)
    expect(() => assertSecurityRulesEmulator({
      ...baseEnv,
      FIREBASE_AUTH_EMULATOR_HOST: '10.0.0.5:9099',
    })).toThrow(/127\.0\.0\.1:9099/)
  })

  it('wrapper starts emulators for demo-writtenboard and does not deploy or load .env.local', () => {
    const ps1 = readFileSync(resolve(process.cwd(), 'scripts/emulator-security-rules.ps1'), 'utf8')
    expect(ps1).toContain('demo-writtenboard')
    expect(ps1).toContain('127.0.0.1:8080')
    expect(ps1).toContain('127.0.0.1:9099')
    expect(ps1).toContain('127.0.0.1:9199')
    expect(ps1).toContain('emulators:exec')
    expect(ps1).toContain('--project demo-writtenboard')
    expect(ps1).toContain('emulator-security-rules.ts')
    expect(ps1).toMatch(/Does NOT load \.env\.local/)
    expect(ps1).not.toMatch(/Get-Content.*\.env\.local|dotenv|bootstrap-admin-env/)
    expect(ps1).not.toMatch(/firebase deploy|emulators:start/)
  })
})
