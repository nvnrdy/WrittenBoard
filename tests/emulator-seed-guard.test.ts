import { describe, expect, it } from 'vitest'
import {
  EMULATOR_FIRESTORE_HOST,
  EMULATOR_PROJECT_ID,
  EMULATOR_STORAGE_HOST,
  assertEmulatorIsolation,
} from '../scripts/emulator-seed-broadcast-guard'

describe('emulator seed isolation guard', () => {
  const good = {
    GCLOUD_PROJECT: EMULATOR_PROJECT_ID,
    FIREBASE_PROJECT_ID: EMULATOR_PROJECT_ID,
    FIRESTORE_EMULATOR_HOST: EMULATOR_FIRESTORE_HOST,
    FIREBASE_STORAGE_EMULATOR_HOST: EMULATOR_STORAGE_HOST,
    FIREBASE_STORAGE_BUCKET: 'demo-writtenboard.appspot.com',
  }

  it('accepts demo-writtenboard with exact emulator hosts', () => {
    const r = assertEmulatorIsolation(good)
    expect(r.projectId).toBe('demo-writtenboard')
    expect(r.firestoreHost).toBe('127.0.0.1:8080')
    expect(r.storageHost).toBe('127.0.0.1:9199')
  })

  it('refuses production project id', () => {
    expect(() => assertEmulatorIsolation({
      ...good,
      FIREBASE_PROJECT_ID: 'writtenboard',
      GCLOUD_PROJECT: 'writtenboard',
    })).toThrow(/expected "demo-writtenboard"/i)
  })

  it('refuses missing or wrong emulator hosts', () => {
    expect(() => assertEmulatorIsolation({
      ...good,
      FIRESTORE_EMULATOR_HOST: '',
    })).toThrow(/FIRESTORE_EMULATOR_HOST/)
    expect(() => assertEmulatorIsolation({
      ...good,
      FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9999',
    })).toThrow(/FIREBASE_STORAGE_EMULATOR_HOST/)
  })

  it('refuses when production credentials are present in the process env', () => {
    expect(() => assertEmulatorIsolation({
      ...good,
      FIREBASE_PRIVATE_KEY: 'x',
    })).toThrow(/FIREBASE_PRIVATE_KEY/)
    expect(() => assertEmulatorIsolation({
      ...good,
      GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\sa.json',
    })).toThrow(/GOOGLE_APPLICATION_CREDENTIALS/)
  })
})
