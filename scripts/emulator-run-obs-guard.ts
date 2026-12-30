/**
 * Isolation checks for launching the OBS-mode broadcast worker against emulators only.
 * Complements emulator-run-broadcast-guard: locks mode to `obs`, refuses YouTube/RTMP,
 * requires localhost OBS WebSocket URL, and never loads .env.local.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assertAdminSelectionIsEmulator,
  assertModularWorkerCheckout,
  assertNoProductionCredentials,
} from './emulator-run-broadcast-guard'
import { EMULATOR_PROJECT_ID, type GuardEnv } from './emulator-seed-broadcast-guard'
import { parseObsWebsocketUrl } from '../workers/broadcast/config'
import { DEFAULT_OBS_WEBSOCKET_URL } from '../workers/broadcast/obs/constants'

export const EMULATOR_OBS_MODE = 'obs'

export function assertObsModeOnly(env: GuardEnv = process.env): string {
  const mode = (env.BROADCAST_MODE || '').trim().toLowerCase()
  if (mode !== EMULATOR_OBS_MODE) {
    throw new Error(
      `Refusing to run: BROADCAST_MODE must be exactly "${EMULATOR_OBS_MODE}" for the emulator OBS wrapper (got "${mode || '(empty)'}").`,
    )
  }
  if (env.YOUTUBE_STREAM_KEY?.trim()) {
    throw new Error(
      'Refusing to run: YOUTUBE_STREAM_KEY is set. OBS mode must never use a YouTube stream key.',
    )
  }
  if (env.BROADCAST_RTMP_URL?.trim()) {
    throw new Error(
      'Refusing to run: BROADCAST_RTMP_URL is set. OBS mode must never use an RTMP target.',
    )
  }
  return mode
}

export function assertObsWebsocketLocalOnly(env: GuardEnv = process.env): string {
  const password = (env.OBS_WEBSOCKET_PASSWORD || '').trim()
  if (!password) {
    throw new Error(
      'Refusing to run: OBS_WEBSOCKET_PASSWORD must be set in this process (do not load .env.local).',
    )
  }
  const raw = (env.OBS_WEBSOCKET_URL || DEFAULT_OBS_WEBSOCKET_URL).trim()
  let url: string
  try {
    url = parseObsWebsocketUrl(raw)
  } catch (err) {
    throw new Error(`Refusing to run: ${(err as Error).message}`)
  }
  if (url !== 'ws://127.0.0.1:4455') {
    throw new Error(`Refusing to run: OBS WebSocket must be ws://127.0.0.1:4455 (got "${url}").`)
  }
  return url
}

/** Rebuild branch must declare obs mode. */
export function assertObsWorkerCheckout(cwd: string = process.cwd()): string {
  const entryPath = assertModularWorkerCheckout(cwd)
  const configSrc = readFileSync(resolve(cwd, 'workers/broadcast/config.ts'), 'utf8')
  if (!configSrc.includes("'obs'") && !configSrc.includes('"obs"')) {
    throw new Error('Refusing to run: workers/broadcast/config.ts does not declare obs mode.')
  }
  const presenterPath = resolve(cwd, 'workers/broadcast/obs/presenter.ts')
  if (!existsSync(presenterPath)) {
    throw new Error('Refusing to run: workers/broadcast/obs/presenter.ts is missing.')
  }
  return entryPath
}

export function assertWorkerObsEmulatorLaunch(env: GuardEnv = process.env, cwd: string = process.cwd()) {
  assertAdminSelectionIsEmulator(env)
  assertNoProductionCredentials(env)
  const mode = assertObsModeOnly(env)
  const websocketUrl = assertObsWebsocketLocalOnly(env)
  const entryPath = assertObsWorkerCheckout(cwd)
  return {
    mode,
    entryPath,
    websocketUrl,
    projectId: EMULATOR_PROJECT_ID,
    // Never return or log the password.
    passwordConfigured: true,
  }
}
