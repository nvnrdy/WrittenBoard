/**
 * Isolation for the emulator lifecycle control harness (dry-run against demo emulators).
 * Does not load .env.local. Reuses seed isolation + credential refusals from the run guard.
 */
import {
  assertEmulatorIsolation,
  EMULATOR_PROJECT_ID,
  type GuardEnv,
} from './emulator-seed-broadcast-guard'
import { assertNoProductionCredentials, assertAdminSelectionIsEmulator } from './emulator-run-broadcast-guard'

export const LIFECYCLE_ID_PREFIX = 'emu-life-'

export function assertLifecycleEmulatorLaunch(env: GuardEnv = process.env) {
  assertEmulatorIsolation(env)
  assertNoProductionCredentials(env)
  assertAdminSelectionIsEmulator(env)

  if ((env.BROADCAST_MODE || '').trim() && (env.BROADCAST_MODE || '').trim().toLowerCase() === 'rtmp') {
    throw new Error('Refusing to run: BROADCAST_MODE=rtmp is not allowed in the emulator lifecycle harness.')
  }
  if (env.YOUTUBE_STREAM_KEY?.trim() || env.BROADCAST_RTMP_URL?.trim()) {
    throw new Error('Refusing to run: YouTube/RTMP env must be unset for the emulator lifecycle harness.')
  }

  return {
    projectId: EMULATOR_PROJECT_ID,
    prefix: LIFECYCLE_ID_PREFIX,
  }
}
