import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assertObsModeOnly,
  assertObsWebsocketLocalOnly,
  assertWorkerObsEmulatorLaunch,
} from '../scripts/emulator-run-obs-guard'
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
  BROADCAST_MODE: 'obs',
  OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455',
  OBS_WEBSOCKET_PASSWORD: 'local-test-password',
}

describe('emulator-run-obs guard', () => {
  it('allows only obs mode and blocks YouTube key/url', () => {
    expect(assertObsModeOnly({ BROADCAST_MODE: 'obs' })).toBe('obs')
    expect(() => assertObsModeOnly({ BROADCAST_MODE: 'record' })).toThrow(/obs/)
    expect(() => assertObsModeOnly({ BROADCAST_MODE: 'rtmp' })).toThrow(/obs/)
    expect(() => assertObsModeOnly({
      BROADCAST_MODE: 'obs',
      YOUTUBE_STREAM_KEY: 'x',
    })).toThrow(/YOUTUBE_STREAM_KEY/)
    expect(() => assertObsModeOnly({
      BROADCAST_MODE: 'obs',
      BROADCAST_RTMP_URL: 'rtmp://a.rtmp.youtube.com/live2',
    })).toThrow(/BROADCAST_RTMP_URL/)
  })

  it('requires localhost OBS WebSocket and a password without exposing it', () => {
    expect(assertObsWebsocketLocalOnly(baseEnv)).toBe('ws://127.0.0.1:4455')
    expect(() => assertObsWebsocketLocalOnly({
      ...baseEnv,
      OBS_WEBSOCKET_PASSWORD: '',
    })).toThrow(/OBS_WEBSOCKET_PASSWORD/)
    expect(() => assertObsWebsocketLocalOnly({
      ...baseEnv,
      OBS_WEBSOCKET_URL: 'ws://192.168.1.9:4455',
    })).toThrow(/127\.0\.0\.1|localhost/)
  })

  it('wrapper script forces emulator + obs isolation and never loads .env.local', () => {
    const ps1 = read('scripts/emulator-run-obs.ps1')
    expect(ps1).toContain('demo-writtenboard')
    expect(ps1).toContain('127.0.0.1:8080')
    expect(ps1).toContain('FIREBASE_AUTH_EMULATOR_HOST')
    expect(ps1).toContain('127.0.0.1:9099')
    expect(ps1).toContain('127.0.0.1:9199')
    expect(ps1).toContain('BROADCAST_MODE = $ExpectedMode')
    expect(ps1).toContain("ExpectedMode = 'obs'")
    expect(ps1).toContain('ws://127.0.0.1:4455')
    expect(ps1).toContain('YOUTUBE_STREAM_KEY')
    expect(ps1).toContain('GOOGLE_APPLICATION_CREDENTIALS')
    expect(ps1).toContain('emulator-run-obs-preflight.ts')
    expect(ps1).toContain('workers\\broadcast-worker.ts')
    expect(ps1).toMatch(/Does NOT load or modify \.env\.local/)
    expect(ps1).not.toMatch(/Get-Content.*\.env\.local|dotenv|bootstrap-admin-env/)
    expect(ps1).toContain('OBS_WEBSOCKET_PASSWORD')
    expect(ps1).toContain('(set, not printed)')
    expect(ps1).toContain('Test-Tcp')
    expect(ps1).toContain('4455')
    // C3 / long-hold: caller BROADCAST_HOLD_MS must survive into the worker child.
    expect(ps1).toContain('BROADCAST_HOLD_MS')
    expect(ps1).toMatch(/BROADCAST_HOLD_MS is intentionally NOT unset|Assert-ExactEnv 'BROADCAST_HOLD_MS'/)
    expect(ps1).not.toMatch(/Remove-Item.*BROADCAST_HOLD_MS/)
  })

  it('refuses non-obs modes and missing password before starting worker', () => {
    expect(() => assertWorkerObsEmulatorLaunch({
      ...baseEnv,
      BROADCAST_MODE: 'record',
    })).toThrow(/obs/)

    expect(() => assertWorkerObsEmulatorLaunch({
      ...baseEnv,
      OBS_WEBSOCKET_PASSWORD: '',
    })).toThrow(/OBS_WEBSOCKET_PASSWORD/)

    const ok = assertWorkerObsEmulatorLaunch(baseEnv)
    expect(ok.mode).toBe('obs')
    expect(ok.websocketUrl).toBe('ws://127.0.0.1:4455')
    expect(ok.passwordConfigured).toBe(true)
    expect(JSON.stringify(ok)).not.toContain('local-test-password')
  })
})
