import { describe, expect, it } from 'vitest'
import {
  DEMO_AUTH_EMULATOR_HOST,
  DEMO_AUTH_EMULATOR_OPT_IN,
  DEMO_PROJECT_ID,
  DEMO_STORAGE_BUCKET,
  authEmulatorUrl,
  demoLoopbackEmulatorGate,
  gatedLoopbackHttpOrigin,
  loopbackRequestOrigin,
  sessionCookieSecure,
  type EmulatorEnv,
} from '@/lib/firebase/emulator-gate'

const demoEnv: EmulatorEnv = {
  FIREBASE_PROJECT_ID: DEMO_PROJECT_ID,
  GCLOUD_PROJECT: DEMO_PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: DEMO_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: DEMO_PROJECT_ID,
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: DEMO_AUTH_EMULATOR_HOST,
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  FIREBASE_STORAGE_BUCKET: DEMO_STORAGE_BUCKET,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: DEMO_STORAGE_BUCKET,
}

describe('demo loopback emulator gate', () => {
  it('allows only the exact demo project on loopback emulator ports', () => {
    expect(demoLoopbackEmulatorGate(demoEnv)).toEqual({ ok: true })
  })

  it('refuses production, partial hosts, credentials, and confirm flags', () => {
    const reason = (env: EmulatorEnv) => {
      const result = demoLoopbackEmulatorGate(env)
      if (result.ok) throw new Error('expected the gate to close')
      return result.reason
    }
    expect(demoLoopbackEmulatorGate({ ...demoEnv, FIREBASE_PROJECT_ID: 'writtenboard' }).ok).toBe(false)
    expect(reason({ ...demoEnv, GCLOUD_PROJECT: 'writtenboard' })).toBe('gcloud')
    expect(reason({ ...demoEnv, NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard' })).toBe('public-project')
    expect(reason({ ...demoEnv, FIREBASE_AUTH_EMULATOR_HOST: '10.0.0.8:9099' })).toBe('auth')
    expect(reason({ ...demoEnv, FIRESTORE_EMULATOR_HOST: 'localhost:8080' })).toBe('firestore')
    expect(reason({ ...demoEnv, FIREBASE_STORAGE_EMULATOR_HOST: '' })).toBe('storage')
    expect(reason({ ...demoEnv, FIREBASE_STORAGE_BUCKET: 'writtenboard.appspot.com' })).toBe('bucket')
    expect(reason({ ...demoEnv, FIREBASE_PRIVATE_KEY: 'not-a-real-key' })).toBe('private-key')
    expect(reason({ ...demoEnv, FIREBASE_CLIENT_EMAIL: 'a@b.c' })).toBe('client-email')
    expect(reason({ ...demoEnv, GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\adc.json' })).toBe('adc')
    expect(reason({ ...demoEnv, FIREBASE_CONFIG: '{"projectId":"writtenboard"}' })).toBe('firebase-config')
    expect(reason({ ...demoEnv, WRITTENBOARD_CONFIRM_PRODUCTION: 'worker-rtmp' })).toBe('confirm')
    expect(reason({ ...demoEnv, WRITTENBOARD_ENV: 'production' })).toBe('runtime')
    expect(reason({ ...demoEnv, WRITTENBOARD_RUNTIME: 'app-hosting' })).toBe('app-hosting')
  })
})

describe('auth emulator url', () => {
  const enabled = {
    projectId: DEMO_PROJECT_ID,
    host: DEMO_AUTH_EMULATOR_HOST,
    enabled: DEMO_AUTH_EMULATOR_OPT_IN,
  }

  it('returns the fixed loopback URL only when every public opt-in matches', () => {
    expect(authEmulatorUrl(enabled)).toBe('http://127.0.0.1:9099')
  })

  it('ignores production projects and any other host', () => {
    expect(authEmulatorUrl({ ...enabled, projectId: 'writtenboard' })).toBeNull()
    expect(authEmulatorUrl({ ...enabled, host: '10.0.0.8:9099' })).toBeNull()
    expect(authEmulatorUrl({ ...enabled, host: 'http://127.0.0.1:9099' })).toBeNull()
    expect(authEmulatorUrl({ ...enabled, enabled: '1' })).toBeNull()
    expect(authEmulatorUrl({ ...enabled, enabled: undefined })).toBeNull()
  })
})

describe('loopback session exception', () => {
  it('accepts only an http loopback origin while the gate is open', () => {
    expect(gatedLoopbackHttpOrigin('http://127.0.0.1:3117', demoEnv)).toBe(true)
    expect(gatedLoopbackHttpOrigin('http://localhost:3117', demoEnv)).toBe(true)
    expect(gatedLoopbackHttpOrigin('https://127.0.0.1:3117', demoEnv)).toBe(false)
    expect(gatedLoopbackHttpOrigin('http://10.0.0.8:3117', demoEnv)).toBe(false)
    expect(gatedLoopbackHttpOrigin('http://127.0.0.1:3117', { ...demoEnv, FIREBASE_PRIVATE_KEY: 'x' })).toBe(false)
    expect(loopbackRequestOrigin({ url: 'http://127.0.0.1:3117/api/uploads/prepare' })).toBe('http://127.0.0.1:3117')
    expect(loopbackRequestOrigin({ url: 'https://storage.googleapis.com/bucket/o' })).toBeNull()
    expect(loopbackRequestOrigin({
      url: 'http://localhost:3117/api/uploads/prepare',
      headers: new Headers({ origin: 'http://127.0.0.1:3117' }),
    })).toBe('http://127.0.0.1:3117')
    expect(loopbackRequestOrigin({
      url: 'http://localhost:3117/api/uploads/prepare',
      headers: new Headers({ host: '127.0.0.1:3117' }),
    })).toBe('http://127.0.0.1:3117')
    expect(loopbackRequestOrigin({
      url: 'http://127.0.0.1:3117/api/uploads/prepare',
      headers: new Headers({ origin: 'https://evil.example', host: 'evil.example' }),
    })).toBe('http://127.0.0.1:3117')
  })

  it('keeps production cookies Secure except for that gated loopback origin', () => {
    expect(sessionCookieSecure('production', 'http://127.0.0.1:3117', demoEnv)).toBe(false)
    expect(sessionCookieSecure('production', 'https://writtenboard.com', demoEnv)).toBe(true)
    expect(sessionCookieSecure('production', 'http://127.0.0.1:3117', {})).toBe(true)
    expect(sessionCookieSecure('production', 'http://127.0.0.1:3117', { ...demoEnv, FIREBASE_PROJECT_ID: 'writtenboard' })).toBe(true)
    expect(sessionCookieSecure('development', 'http://localhost:3000', {})).toBe(false)
  })
})
