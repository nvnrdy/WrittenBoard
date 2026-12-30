/**
 * Isolation for the security-rules emulator harness.
 * Does not load .env.local and must never be pointed at production.
 */
import {
  assertEmulatorIsolation,
  EMULATOR_PROJECT_ID,
  type GuardEnv,
} from './emulator-seed-broadcast-guard'

export const EMULATOR_AUTH_HOST = '127.0.0.1:9099'

export function assertSecurityRulesEmulator(env: GuardEnv = process.env) {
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
  if ((env.BROADCAST_MODE || '').trim().toLowerCase() === 'rtmp') {
    throw new Error('Refusing to run: BROADCAST_MODE=rtmp is not allowed in the security-rules harness.')
  }
  if (env.YOUTUBE_STREAM_KEY?.trim() || env.BROADCAST_RTMP_URL?.trim()) {
    throw new Error('Refusing to run: YouTube/RTMP env must be unset for the security-rules harness.')
  }
  return {
    ...isolation,
    authHost,
    projectId: EMULATOR_PROJECT_ID,
  }
}
