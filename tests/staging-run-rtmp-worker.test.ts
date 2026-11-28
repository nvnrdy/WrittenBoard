import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertWorkerMayStart } from '../lib/ops/safeguards'
import {
  applyStagingRtmpWorkerEnv,
  assertStagingRtmpProject,
  assertStagingRtmpStreamKey,
  STAGING_RTMP_PROJECT_ID,
} from '../scripts/staging-run-rtmp-worker'

const stagingBase = {
  FIREBASE_PROJECT_ID: 'writtenboard-staging',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
  FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  WRITTENBOARD_ENV: 'staging',
  WRITTENBOARD_CONFIRM_PRODUCTION: '',
  BROADCAST_MODE: 'dry-run',
  YOUTUBE_STREAM_KEY: 'xxxx-yyyy-zzzz-wwww',
}

describe('staging RTMP worker launcher', () => {
  it('rejects production and non-staging projects', () => {
    expect(() => assertStagingRtmpProject({
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      WRITTENBOARD_ENV: 'staging',
    })).toThrow(/writtenboard-staging/)

    expect(() => assertStagingRtmpProject({
      ...stagingBase,
      FIREBASE_PROJECT_ID: 'demo-writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard',
    })).toThrow(/writtenboard-staging/)

    expect(() => assertStagingRtmpProject({
      FIREBASE_PROJECT_ID: 'writtenboard-staging',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      WRITTENBOARD_ENV: 'staging',
    })).toThrow(/writtenboard-staging/)

    expect(() => assertStagingRtmpProject({
      ...stagingBase,
      WRITTENBOARD_ENV: 'production',
    })).toThrow(/WRITTENBOARD_ENV must be staging/)

    expect(assertStagingRtmpProject(stagingBase)).toBe(STAGING_RTMP_PROJECT_ID)
  })

  it('rejects missing or invalid stream keys without echoing the secret', () => {
    expect(() => assertStagingRtmpStreamKey({ ...stagingBase, YOUTUBE_STREAM_KEY: '' }))
      .toThrow(/YOUTUBE_STREAM_KEY/)
    expect(() => assertStagingRtmpStreamKey({ ...stagingBase, YOUTUBE_STREAM_KEY: '   ' }))
      .toThrow(/YOUTUBE_STREAM_KEY/)
    expect(() => assertStagingRtmpStreamKey({ ...stagingBase, YOUTUBE_STREAM_KEY: 'short' }))
      .toThrow(/too short/)
    expect(() => assertStagingRtmpStreamKey({
      ...stagingBase,
      YOUTUBE_STREAM_KEY: 'xxxx yyyy',
    })).toThrow(/whitespace/)
    expect(() => assertStagingRtmpStreamKey({
      ...stagingBase,
      YOUTUBE_STREAM_KEY: 'rtmp://a.rtmp.youtube.com/live2/abcd-1234',
    })).toThrow(/stream key only|not an RTMP URL/)

    expect(() => assertStagingRtmpStreamKey(stagingBase)).not.toThrow()

    try {
      assertStagingRtmpStreamKey({
        ...stagingBase,
        YOUTUBE_STREAM_KEY: 'rtmp://evil.example/live/secret-key-must-not-leak',
      })
      throw new Error('expected throw')
    } catch (err) {
      expect((err as Error).message).toMatch(/stream key only|not an RTMP URL/)
      expect((err as Error).message).not.toContain('secret-key-must-not-leak')
    }
  })

  it('allows staging rtmp with worker-rtmp and strips ambient RTMP URL / OBS / certs', () => {
    const env: Record<string, string | undefined> = {
      ...stagingBase,
      BROADCAST_RTMP_URL: 'rtmp://evil.example/live2',
      OBS_WEBSOCKET_PASSWORD: 'obs-secret',
      OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455',
      FIREBASE_PRIVATE_KEY: 'fake-key',
      FIREBASE_CLIENT_EMAIL: 'sa@writtenboard-staging.iam.gserviceaccount.com',
    }
    // Confirm was cleared — staging rtmp still refuses until launcher applies worker-rtmp.
    expect(() => assertWorkerMayStart(env, 'rtmp')).toThrow(/worker-rtmp/)

    applyStagingRtmpWorkerEnv(env)
    expect(env.BROADCAST_MODE).toBe('rtmp')
    expect(env.WRITTENBOARD_CONFIRM_PRODUCTION).toBe('worker-rtmp')
    expect(env.WRITTENBOARD_ENV).toBe('staging')
    expect(env.YOUTUBE_STREAM_KEY).toBe('xxxx-yyyy-zzzz-wwww')
    expect(env.BROADCAST_RTMP_URL).toBeUndefined()
    expect(env.OBS_WEBSOCKET_PASSWORD).toBeUndefined()
    expect(env.OBS_WEBSOCKET_URL).toBeUndefined()
    expect(env.FIREBASE_PRIVATE_KEY).toBeUndefined()
    expect(env.FIREBASE_CLIENT_EMAIL).toBeUndefined()
    expect(() => assertWorkerMayStart(env, 'rtmp')).not.toThrow()
  })

  it('refuses production project ids even when a stream key and worker-rtmp are present', () => {
    expect(() => applyStagingRtmpWorkerEnv({
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
      NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
      WRITTENBOARD_ENV: 'staging',
      WRITTENBOARD_CONFIRM_PRODUCTION: 'worker-rtmp',
      YOUTUBE_STREAM_KEY: 'xxxx-yyyy-zzzz-wwww',
    })).toThrow(/writtenboard-staging/)
  })

  it('wires npm run staging:worker:rtmp without reading .env.local or printing the stream key', () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(pkg.scripts['staging:worker:rtmp']).toContain('scripts/staging-run-rtmp-worker.ts')
    expect(pkg.scripts['staging:worker:obs']).toContain('staging-run-obs-worker')
    expect(pkg.scripts['staging:worker:record']).toContain('staging-run-record-worker')

    const src = readFileSync(resolve(process.cwd(), 'scripts/staging-run-rtmp-worker.ts'), 'utf8')
    expect(src).not.toMatch(/['"]\.env\.local['"]/)
    expect(src).not.toContain('loadEnvConfig')
    expect(src).toContain('prepareStagingProcessEnv')
    expect(src).toContain("BROADCAST_MODE = 'rtmp'")
    expect(src).toContain("WRITTENBOARD_CONFIRM_PRODUCTION = 'worker-rtmp'")
    expect(src).toContain('delete env.BROADCAST_RTMP_URL')
    expect(src).toContain('streamKey=(set, not printed)')
    expect(src).not.toMatch(/YOUTUBE_STREAM_KEY\s*=\s*['"][A-Za-z0-9_-]{8,}['"]/)
  })
})
