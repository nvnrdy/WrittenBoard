import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assertApplyConfirmed,
  assertStagingGrantProject,
  buildModeratorClaims,
  parseGrantModeratorArgs,
  planProfileRole,
  preferStagingAdc,
  STAGING_GRANT_PROJECT_ID,
} from '../scripts/staging-grant-moderator'

const stagingEnv = {
  FIREBASE_PROJECT_ID: 'writtenboard-staging',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
  WRITTENBOARD_ENV: 'staging',
}

describe('staging grant moderator isolation', () => {
  it('accepts only writtenboard-staging and refuses every other project', () => {
    expect(assertStagingGrantProject(stagingEnv)).toBe(STAGING_GRANT_PROJECT_ID)
    expect(() => assertStagingGrantProject({
      ...stagingEnv,
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      WRITTENBOARD_ENV: 'production',
    })).toThrow(/exactly "writtenboard-staging"/)
    expect(() => assertStagingGrantProject({
      ...stagingEnv,
      FIREBASE_PROJECT_ID: 'demo-writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard',
    })).toThrow(/exactly "writtenboard-staging"/)
    expect(() => assertStagingGrantProject({
      FIREBASE_PROJECT_ID: 'writtenboard-staging',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      WRITTENBOARD_ENV: 'staging',
    })).toThrow(/exactly "writtenboard-staging"/)
    expect(() => assertStagingGrantProject({
      ...stagingEnv,
      WRITTENBOARD_ENV: '',
    })).toThrow(/WRITTENBOARD_ENV/)
  })

  it('clears inline service-account env so Admin SDK uses ADC', () => {
    const env: Record<string, string | undefined> = {
      FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nfake\\n-----END PRIVATE KEY-----\\n',
      FIREBASE_CLIENT_EMAIL: 'sa@writtenboard-staging.iam.gserviceaccount.com',
      FIREBASE_PROJECT_ID: 'writtenboard-staging',
    }
    preferStagingAdc(env)
    expect(env.FIREBASE_PRIVATE_KEY).toBeUndefined()
    expect(env.FIREBASE_CLIENT_EMAIL).toBeUndefined()
    expect(env.FIREBASE_PROJECT_ID).toBe('writtenboard-staging')
  })

  it('does not import production bootstrap or load .env.local', () => {
    const src = readFileSync(resolve(process.cwd(), 'scripts/staging-grant-moderator.ts'), 'utf8')
    expect(src).not.toContain('bootstrap-admin-env')
    expect(src).not.toContain('loadLocalEnv')
    expect(src).not.toContain('loadEnvConfig')
    expect(src).not.toMatch(/['"]\.env\.local['"]/)
    expect(src).toContain('with-staging-env')
    expect(src).toContain('Application Default Credentials')
    expect(src).toContain('preferStagingAdc')
  })
})

describe('staging grant moderator role assignment', () => {
  it('sets moderator claim, preserves others, and does not grant admin', () => {
    expect(buildModeratorClaims(undefined)).toEqual({ moderator: true })
    expect(buildModeratorClaims({ moderator: false, beta: true })).toEqual({
      beta: true,
      moderator: true,
    })
    expect(buildModeratorClaims({ admin: true, other: 1 })).toEqual({
      admin: true,
      other: 1,
      moderator: true,
    })
    const granted = buildModeratorClaims({ foo: 'bar' })
    expect(granted.admin).toBeUndefined()
    expect(granted.moderator).toBe(true)
  })

  it('plans profile role as moderator without demoting admin', () => {
    expect(planProfileRole(undefined)).toBe('moderator')
    expect(planProfileRole('user')).toBe('moderator')
    expect(planProfileRole('moderator')).toBe('moderator')
    expect(planProfileRole('admin')).toBe('admin')
  })

  it('defaults to dry-run and requires explicit apply confirmation', () => {
    expect(parseGrantModeratorArgs(['--uid', 'abc123XYZ'])).toEqual({
      uid: 'abc123XYZ',
      apply: false,
      yes: false,
    })
    expect(parseGrantModeratorArgs(['--uid=abc123XYZ', '--apply', '--yes'])).toEqual({
      uid: 'abc123XYZ',
      apply: true,
      yes: true,
    })
    expect(() => assertApplyConfirmed({}, {
      uid: 'abc123XYZ',
      apply: true,
      yes: false,
    })).toThrow(/dry-run is the default/)
    expect(() => assertApplyConfirmed({ WRITTENBOARD_CONFIRM_STAGING_MODERATOR: 'YES' }, {
      uid: 'abc123XYZ',
      apply: true,
      yes: false,
    })).not.toThrow()
    expect(() => parseGrantModeratorArgs([])).toThrow(/--uid/)
  })
})
