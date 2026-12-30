import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertWorkerMayStart } from '../lib/ops/safeguards'
import {
  applyStagingObsWorkerEnv,
  assertStagingObsPassword,
  assertStagingObsProject,
  STAGING_OBS_PROJECT_ID,
  STAGING_OBS_WEBSOCKET_URL,
} from '../scripts/staging-run-obs-worker'

const stagingBase = {
  FIREBASE_PROJECT_ID: 'writtenboard-staging',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
  FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  WRITTENBOARD_ENV: 'staging',
  WRITTENBOARD_CONFIRM_PRODUCTION: '',
  BROADCAST_MODE: 'dry-run',
  OBS_WEBSOCKET_PASSWORD: 'local-obs-test-password',
  OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455',
}

describe('staging OBS worker launcher', () => {
  it('rejects production and non-staging projects', () => {
    expect(() => assertStagingObsProject({
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      WRITTENBOARD_ENV: 'staging',
    })).toThrow(/writtenboard-staging/)
    expect(() => assertStagingObsProject({
      ...stagingBase,
      FIREBASE_PROJECT_ID: 'demo-writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard',
    })).toThrow(/writtenboard-staging/)
    expect(assertStagingObsProject(stagingBase)).toBe(STAGING_OBS_PROJECT_ID)
  })

  it('rejects missing OBS password and unsafe YouTube/RTMP/remote websocket config', () => {
    expect(() => assertStagingObsPassword({ ...stagingBase, OBS_WEBSOCKET_PASSWORD: '' }))
      .toThrow(/OBS_WEBSOCKET_PASSWORD/)

    expect(() => applyStagingObsWorkerEnv({
      ...stagingBase,
      YOUTUBE_STREAM_KEY: 'leak',
    })).toThrow(/YOUTUBE_STREAM_KEY/)

    expect(() => applyStagingObsWorkerEnv({
      ...stagingBase,
      BROADCAST_RTMP_URL: 'rtmp://a.rtmp.youtube.com/live2',
    })).toThrow(/BROADCAST_RTMP_URL/)

    expect(() => applyStagingObsWorkerEnv({
      ...stagingBase,
      OBS_WEBSOCKET_URL: 'ws://example.com:4455',
    })).toThrow(/127\.0\.0\.1|localhost|fail closed/)

    expect(() => applyStagingObsWorkerEnv({
      ...stagingBase,
      OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4456',
    })).toThrow(/4455/)
  })

  it('selects obs mode with worker confirm and local websocket after confirm was cleared', () => {
    const env: Record<string, string | undefined> = {
      ...stagingBase,
      FIREBASE_PRIVATE_KEY: 'fake',
      FIREBASE_CLIENT_EMAIL: 'sa@writtenboard-staging.iam.gserviceaccount.com',
    }
    expect(() => assertWorkerMayStart(env, 'obs')).toThrow(/worker/)

    applyStagingObsWorkerEnv(env)
    expect(env.BROADCAST_MODE).toBe('obs')
    expect(env.WRITTENBOARD_CONFIRM_PRODUCTION).toBe('worker')
    expect(env.OBS_WEBSOCKET_URL).toBe(STAGING_OBS_WEBSOCKET_URL)
    expect(env.OBS_WEBSOCKET_PASSWORD).toBe('local-obs-test-password')
    expect(env.FIREBASE_PRIVATE_KEY).toBeUndefined()
    expect(() => assertWorkerMayStart(env, 'obs')).not.toThrow()
  })

  it('does not read .env.local and does not print or hardcode the OBS password', () => {
    const src = readFileSync(resolve(process.cwd(), 'scripts/staging-run-obs-worker.ts'), 'utf8')
    expect(src).not.toMatch(/['"]\.env\.local['"]/)
    expect(src).not.toContain('loadEnvConfig')
    expect(src).toContain('prepareStagingProcessEnv')
    expect(src).toContain("BROADCAST_MODE = 'obs'")
    expect(src).toContain('password=(set, not printed)')
    expect(src).not.toMatch(/OBS_WEBSOCKET_PASSWORD\s*=\s*['"][A-Za-z0-9_+\/.-]{8,}['"]/)
  })
})
