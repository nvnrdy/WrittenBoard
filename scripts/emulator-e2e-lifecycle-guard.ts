/**
 * Isolation for the local end-to-end lifecycle harness.
 * Does not load .env.local and must never be pointed at production.
 */
import {
  assertEmulatorIsolation,
  EMULATOR_PROJECT_ID,
  type GuardEnv,
} from './emulator-seed-broadcast-guard'
import { EMULATOR_AUTH_HOST } from './emulator-security-rules-guard'

const LOOPBACK_OBS = /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i

export function assertE2eLifecycleEmulator(env: GuardEnv = process.env) {
  const isolation = assertEmulatorIsolation(env)
  const authHost = (env.FIREBASE_AUTH_EMULATOR_HOST || '').trim()
  if (authHost !== EMULATOR_AUTH_HOST) {
    throw new Error(
      `Refusing to run: FIREBASE_AUTH_EMULATOR_HOST must be exactly "${EMULATOR_AUTH_HOST}" (got "${authHost || '(empty)'}").`,
    )
  }
  for (const host of [isolation.firestoreHost, isolation.storageHost, authHost]) {
    if (!host.startsWith('127.0.0.1:')) {
      throw new Error(`Refusing to run: emulator host "${host}" is not loopback.`)
    }
  }

  const mode = (env.BROADCAST_MODE || '').trim().toLowerCase()
  if (mode && mode !== 'dry-run') {
    throw new Error(`Refusing to run: BROADCAST_MODE=${mode} is not allowed in the e2e lifecycle harness.`)
  }
  if (env.YOUTUBE_STREAM_KEY?.trim() || env.BROADCAST_RTMP_URL?.trim()) {
    throw new Error('Refusing to run: YouTube/RTMP env must be unset for the e2e lifecycle harness.')
  }
  if (env.OBS_WEBSOCKET_PASSWORD?.trim()) {
    throw new Error('Refusing to run: OBS_WEBSOCKET_PASSWORD must be unset. The harness uses an in-memory OBS fake.')
  }
  const obsUrl = (env.OBS_WEBSOCKET_URL || '').trim()
  if (obsUrl && !LOOPBACK_OBS.test(obsUrl)) {
    throw new Error('Refusing to run: OBS_WEBSOCKET_URL is not loopback.')
  }
  if (env.BROADCAST_RECORD_FILE?.trim()) {
    throw new Error('Refusing to run: BROADCAST_RECORD_FILE must be unset. The harness does not record.')
  }

  return {
    ...isolation,
    authHost,
    projectId: EMULATOR_PROJECT_ID,
  }
}
