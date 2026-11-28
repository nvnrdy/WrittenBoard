import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DEMO_EMULATOR_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  assertDevWorkerMayStart,
  assertWorkerMayStart,
} from '../lib/ops/safeguards'
import { prepareDevWorkerLaunch, resolveDevWorkerMode } from '../scripts/dev-run-worker'

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')

const emulator = {
  FIREBASE_PROJECT_ID: DEMO_EMULATOR_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: DEMO_EMULATOR_PROJECT_ID,
  GCLOUD_PROJECT: DEMO_EMULATOR_PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: DEMO_EMULATOR_PROJECT_ID,
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  FIREBASE_STORAGE_BUCKET: 'demo-writtenboard.appspot.com',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'demo-writtenboard.appspot.com',
}

const production = {
  FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
  FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
}

const staging = {
  FIREBASE_PROJECT_ID: 'writtenboard-staging',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
  FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  WRITTENBOARD_ENV: 'staging',
}

describe('worker:dev startup safety', () => {
  it('refuses production even when WRITTENBOARD_CONFIRM_PRODUCTION is set', () => {
    expect(() => assertDevWorkerMayStart({
      ...production,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'worker',
    }, 'dry-run')).toThrow(/worker:dev|production/)

    expect(() => assertDevWorkerMayStart({
      ...production,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'worker-rtmp',
    }, 'rtmp')).toThrow(/worker:dev|production/)

    expect(() => prepareDevWorkerLaunch({
      ...production,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'worker',
      BROADCAST_MODE: 'obs',
    })).toThrow(/production/)

    // Production safeguards remain available on the non-dev worker entrypoint.
    expect(() => assertWorkerMayStart({
      ...production,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'worker',
    }, 'obs')).not.toThrow()
  })

  it('allows emulator development environments', () => {
    expect(() => assertDevWorkerMayStart(emulator, 'dry-run')).not.toThrow()
    expect(() => assertDevWorkerMayStart(emulator, 'record')).not.toThrow()
    expect(() => assertDevWorkerMayStart(emulator, 'obs')).not.toThrow()
    expect(prepareDevWorkerLaunch({ ...emulator, BROADCAST_MODE: 'dry-run' })).toEqual({ mode: 'dry-run' })
    expect(() => assertDevWorkerMayStart(emulator, 'rtmp')).toThrow(/rtmp/)
  })

  it('allows staging when WRITTENBOARD_ENV=staging and mode confirms are met', () => {
    expect(() => assertDevWorkerMayStart(staging, 'dry-run')).not.toThrow()
    expect(() => assertDevWorkerMayStart(staging, 'record')).toThrow(/worker/)
    expect(() => assertDevWorkerMayStart({
      ...staging,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'worker',
    }, 'record')).not.toThrow()
    expect(prepareDevWorkerLaunch({
      ...staging,
      BROADCAST_MODE: 'dry-run',
    })).toEqual({ mode: 'dry-run' })
  })

  it('refuses unconfigured and non-staging project ids', () => {
    expect(() => assertDevWorkerMayStart({}, 'dry-run')).toThrow(/not set|worker:dev/)
    expect(() => assertDevWorkerMayStart({
      FIREBASE_PROJECT_ID: 'some-other-project',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'some-other-project',
      FIREBASE_STORAGE_BUCKET: 'some-other-project.appspot.com',
      NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'some-other-project.appspot.com',
    }, 'dry-run')).toThrow(/WRITTENBOARD_ENV=staging|staging/)
  })

  it('wires npm run worker:dev through the safe launcher without bypassing production confirms', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts['worker:dev']).toContain('scripts/dev-run-worker.ts')
    expect(pkg.scripts['worker:dev']).not.toMatch(/workers\/broadcast-worker\.ts/)
    expect(pkg.scripts['staging:worker:obs']).toContain('staging-run-obs-worker')
    expect(pkg.scripts['staging:worker:record']).toContain('staging-run-record-worker')

    const launcher = read('scripts/dev-run-worker.ts')
    expect(launcher).toContain('assertDevWorkerMayStart')
    expect(launcher).toContain('workers/broadcast-worker.ts')
    expect(launcher).not.toMatch(/WRITTENBOARD_CONFIRM_PRODUCTION\s*=/)
    expect(resolveDevWorkerMode({})).toBe('dry-run')
    expect(resolveDevWorkerMode({ BROADCAST_MODE: 'obs' })).toBe('obs')
  })
})
