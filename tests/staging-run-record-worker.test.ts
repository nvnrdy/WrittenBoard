import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertWorkerMayStart } from '../lib/ops/safeguards'
import {
  applyStagingRecordWorkerEnv,
  assertStagingRecordProject,
  STAGING_RECORD_PROJECT_ID,
} from '../scripts/staging-run-record-worker'

const stagingBase = {
  FIREBASE_PROJECT_ID: 'writtenboard-staging',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
  FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  WRITTENBOARD_ENV: 'staging',
  // Simulates with-staging-env clearing the confirm flag.
  WRITTENBOARD_CONFIRM_PRODUCTION: '',
  BROADCAST_MODE: 'dry-run',
}

describe('staging record worker launcher', () => {
  it('rejects production and non-staging projects', () => {
    expect(() => assertStagingRecordProject({
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      WRITTENBOARD_ENV: 'staging',
    })).toThrow(/writtenboard-staging/)
    expect(() => assertStagingRecordProject({
      ...stagingBase,
      FIREBASE_PROJECT_ID: 'demo-writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard',
    })).toThrow(/writtenboard-staging/)
    expect(() => assertStagingRecordProject({
      FIREBASE_PROJECT_ID: 'writtenboard-staging',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      WRITTENBOARD_ENV: 'staging',
    })).toThrow(/writtenboard-staging/)
    expect(assertStagingRecordProject(stagingBase)).toBe(STAGING_RECORD_PROJECT_ID)
  })

  it('selects record mode with worker confirm after staging loader cleared confirm', () => {
    const env: Record<string, string | undefined> = {
      ...stagingBase,
      YOUTUBE_STREAM_KEY: 'should-be-removed',
      BROADCAST_RTMP_URL: 'rtmp://example/live',
      OBS_WEBSOCKET_PASSWORD: 'obs-secret',
      OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455',
      FIREBASE_PRIVATE_KEY: 'fake-key',
      FIREBASE_CLIENT_EMAIL: 'sa@writtenboard-staging.iam.gserviceaccount.com',
    }
    // Without the launcher, staging record still refuses (confirm cleared).
    expect(() => assertWorkerMayStart(env, 'record')).toThrow(/worker/)

    applyStagingRecordWorkerEnv(env)
    expect(env.BROADCAST_MODE).toBe('record')
    expect(env.WRITTENBOARD_CONFIRM_PRODUCTION).toBe('worker')
    expect(env.WRITTENBOARD_ENV).toBe('staging')
    expect(env.YOUTUBE_STREAM_KEY).toBeUndefined()
    expect(env.BROADCAST_RTMP_URL).toBeUndefined()
    expect(env.OBS_WEBSOCKET_PASSWORD).toBeUndefined()
    expect(env.OBS_WEBSOCKET_URL).toBeUndefined()
    expect(env.FIREBASE_PRIVATE_KEY).toBeUndefined()
    expect(env.FIREBASE_CLIENT_EMAIL).toBeUndefined()
    expect(() => assertWorkerMayStart(env, 'record')).not.toThrow()
  })

  it('does not load .env.local and keeps production worker confirm path unchanged in safeguards', () => {
    const src = readFileSync(resolve(process.cwd(), 'scripts/staging-run-record-worker.ts'), 'utf8')
    expect(src).not.toMatch(/['"]\.env\.local['"]/)
    expect(src).not.toContain('loadEnvConfig')
    expect(src).toContain('with-staging-env')
    expect(src).toContain("BROADCAST_MODE = 'record'")
    expect(src).toContain("WRITTENBOARD_CONFIRM_PRODUCTION = 'worker'")

    const safeguards = readFileSync(resolve(process.cwd(), 'lib/ops/safeguards.ts'), 'utf8')
    expect(safeguards).toContain("confirm !== 'worker'")
    expect(safeguards).toContain("snapshot.classification === 'production'")
  })
})
