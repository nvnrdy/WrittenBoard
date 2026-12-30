import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assertAdminSelectionIsEmulator,
  assertNoProductionCredentials,
  assertRecordModeOnly,
  assertWorkerEmulatorLaunch,
  effectiveAdminBucket,
  effectiveAdminProjectId,
} from '../scripts/emulator-run-broadcast-guard'
import { EMULATOR_PROJECT_ID, EMULATOR_STORAGE_BUCKET } from '../scripts/emulator-seed-broadcast-guard'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

const baseEnv = {
  GCLOUD_PROJECT: EMULATOR_PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: EMULATOR_PROJECT_ID,
  FIREBASE_PROJECT_ID: EMULATOR_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: EMULATOR_PROJECT_ID,
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  FIREBASE_STORAGE_BUCKET: EMULATOR_STORAGE_BUCKET,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: EMULATOR_STORAGE_BUCKET,
  BROADCAST_MODE: 'record',
  BROADCAST_RECORD_FILE: 'D:\\tmp\\emulator-record.flv',
}

describe('emulator-run-broadcast guard', () => {
  it('mirrors admin.ts project and bucket precedence', () => {
    expect(effectiveAdminProjectId({
      FIREBASE_PROJECT_ID: 'demo-writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
    })).toBe('demo-writtenboard')
    expect(effectiveAdminProjectId({
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard',
    })).toBe('demo-writtenboard')
    expect(effectiveAdminBucket({
      FIREBASE_STORAGE_BUCKET: EMULATOR_STORAGE_BUCKET,
      NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
    })).toBe(EMULATOR_STORAGE_BUCKET)
  })

  it('refuses production project via NEXT_PUBLIC fallback path', () => {
    expect(() => assertAdminSelectionIsEmulator({
      ...baseEnv,
      FIREBASE_PROJECT_ID: '',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      GCLOUD_PROJECT: 'writtenboard',
      GOOGLE_CLOUD_PROJECT: 'writtenboard',
    })).toThrow(/writtenboard|must be set/)
  })

  it('refuses cert/ADC / FIREBASE_CONFIG production selection paths', () => {
    expect(() => assertNoProductionCredentials({
      FIREBASE_PRIVATE_KEY: 'pk',
      FIREBASE_CLIENT_EMAIL: 'sa@example.com',
    })).toThrow(/FIREBASE_PRIVATE_KEY|FIREBASE_CLIENT_EMAIL/)
    expect(() => assertNoProductionCredentials({
      GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\prod.json',
    })).toThrow(/GOOGLE_APPLICATION_CREDENTIALS/)
    expect(() => assertNoProductionCredentials({
      FIREBASE_CONFIG: JSON.stringify({ projectId: 'writtenboard' }),
    })).toThrow(/FIREBASE_CONFIG\.projectId/)
    expect(() => assertAdminSelectionIsEmulator({
      ...baseEnv,
      FIREBASE_PRIVATE_KEY: 'pk',
    })).toThrow(/FIREBASE_PRIVATE_KEY|FIREBASE_CLIENT_EMAIL/)
  })

  it('allows only record mode and blocks YouTube key/url', () => {
    expect(assertRecordModeOnly({ BROADCAST_MODE: 'record' })).toBe('record')
    expect(() => assertRecordModeOnly({ BROADCAST_MODE: 'rtmp' })).toThrow(/record/)
    expect(() => assertRecordModeOnly({ BROADCAST_MODE: 'dry-run' })).toThrow(/record/)
    expect(() => assertRecordModeOnly({
      BROADCAST_MODE: 'record',
      YOUTUBE_STREAM_KEY: 'x',
    })).toThrow(/YOUTUBE_STREAM_KEY/)
  })

  it('wrapper script forces both Admin project keys and record output path', () => {
    const ps1 = read('scripts/emulator-run-broadcast.ps1')
    expect(ps1).toContain('NEXT_PUBLIC_FIREBASE_PROJECT_ID')
    expect(ps1).toContain('FIREBASE_PROJECT_ID')
    expect(ps1).toContain('demo-writtenboard')
    expect(ps1).toContain('127.0.0.1:8080')
    expect(ps1).toContain('FIREBASE_AUTH_EMULATOR_HOST')
    expect(ps1).toContain('127.0.0.1:9099')
    expect(ps1).toContain('127.0.0.1:9199')
    expect(ps1).toContain('BROADCAST_MODE = $ExpectedMode')
    expect(ps1).toMatch(/emulator-record-\$stamp\.flv|emulator-record-.*\.flv/)
    expect(ps1).toContain('unique path this run')
    expect(ps1).toContain('YOUTUBE_STREAM_KEY')
    expect(ps1).toContain('FIREBASE_CONFIG')
    expect(ps1).toContain('GOOGLE_APPLICATION_CREDENTIALS')
    expect(ps1).toContain('emulator-run-broadcast-preflight.ts')
    expect(ps1).toContain('workers\\broadcast-worker.ts')
    expect(ps1).toMatch(/Does NOT load or modify \.env\.local/)
    expect(ps1).not.toMatch(/Get-Content.*\.env\.local|dotenv|bootstrap-admin-env/)
  })

  it('requires the worker to validate the environment before importing Admin', () => {
    const worker = read('workers/broadcast-worker.ts')
    const gate = worker.indexOf('assertWorkerMayStart(')
    const runtimeImport = worker.indexOf("await import('../lib/firebase/admin')")
    expect(gate).toBeGreaterThan(-1)
    expect(runtimeImport).toBeGreaterThan(gate)
  })

  it('refuses rtmp / missing record file before starting worker', () => {
    expect(() => assertWorkerEmulatorLaunch({
      ...baseEnv,
      BROADCAST_MODE: 'rtmp',
      YOUTUBE_STREAM_KEY: 'abc',
    })).toThrow(/record|YOUTUBE/i)

    expect(() => assertWorkerEmulatorLaunch({
      ...baseEnv,
      BROADCAST_RECORD_FILE: '',
    })).toThrow(/BROADCAST_RECORD_FILE|Modular worker|record mode/i)
  })

  it('on main without modular worker, launch assert fails closed', () => {
    const missingModular = !require('node:fs').existsSync(
      resolve(process.cwd(), 'workers/broadcast/config.ts'),
    )
    if (!missingModular) return
    expect(() => assertWorkerEmulatorLaunch(baseEnv)).toThrow(/broadcast-worker-rebuild|Modular worker/i)
  })
})

