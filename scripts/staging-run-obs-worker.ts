/**
 * Staging-only OBS-mode broadcast worker launcher.
 *
 * Isolation:
 * - Loads private `.env.staging` via prepareStagingProcessEnv (never reads `.env.local`).
 * - Requires exact project writtenboard-staging and WRITTENBOARD_ENV=staging.
 * - Forces BROADCAST_MODE=obs and WRITTENBOARD_CONFIRM_PRODUCTION=worker
 *   (with-staging-env clears confirms; this script re-applies the staging-safe value).
 * - OBS WebSocket only at ws://127.0.0.1:4455.
 * - Requires OBS_WEBSOCKET_PASSWORD from the operator shell (never printed/hardcoded).
 *   Captured before staging env apply because prepareStagingProcessEnv clears it.
 * - Clears YouTube stream key / RTMP URL.
 * - Worker startup still refuses if OBS is streaming or recording (existing presenter guard).
 *
 * Usage (PowerShell): set OBS_WEBSOCKET_PASSWORD in this shell (never commit), then:
 *   npm run staging:worker:obs
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertWorkerMayStart } from '../lib/ops/safeguards'
import {
  EXAMPLE_FILE,
  STAGING_FILE,
  parseEnvFile,
  prepareStagingProcessEnv,
} from './with-staging-env'
import { parseObsWebsocketUrl } from '../workers/broadcast/config'

export const STAGING_OBS_PROJECT_ID = 'writtenboard-staging'
export const STAGING_OBS_WEBSOCKET_URL = 'ws://127.0.0.1:4455'

export type EnvMap = Record<string, string | undefined>

/**
 * Next.js augments ProcessEnv with a required NODE_ENV union. EnvMap stays a
 * loose record for unit tests; bridge here before ProcessEnv-typed APIs.
 */
function toProcessEnv(env: EnvMap): NodeJS.ProcessEnv {
  const nodeEnv =
    env.NODE_ENV === 'development' || env.NODE_ENV === 'production' || env.NODE_ENV === 'test'
      ? env.NODE_ENV
      : process.env.NODE_ENV
  const out: NodeJS.ProcessEnv = { NODE_ENV: nodeEnv }
  for (const key of Object.keys(env)) {
    if (key === 'NODE_ENV') continue
    out[key] = env[key]
  }
  return out
}

export function assertStagingObsProject(env: EnvMap): string {
  const adminId = (env.FIREBASE_PROJECT_ID || '').trim()
  const publicId = (env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim()
  if (adminId !== STAGING_OBS_PROJECT_ID || publicId !== STAGING_OBS_PROJECT_ID) {
    throw new Error(
      `Refusing staging OBS worker: FIREBASE_PROJECT_ID and NEXT_PUBLIC_FIREBASE_PROJECT_ID must both be "${STAGING_OBS_PROJECT_ID}" (got admin="${adminId || '(empty)'}", public="${publicId || '(empty)'}").`,
    )
  }
  if ((env.WRITTENBOARD_ENV || '').trim() !== 'staging') {
    throw new Error('Refusing staging OBS worker: WRITTENBOARD_ENV must be staging.')
  }
  return STAGING_OBS_PROJECT_ID
}

export function assertStagingObsPassword(env: EnvMap): void {
  if (!(env.OBS_WEBSOCKET_PASSWORD || '').trim()) {
    throw new Error(
      'Refusing staging OBS worker: set OBS_WEBSOCKET_PASSWORD in this shell before launch (do not put it in .env.local or commit it).',
    )
  }
}

/**
 * Force obs mode + local WebSocket + staging confirm; strip YouTube/RTMP.
 * Does not log the OBS password.
 */
export function applyStagingObsWorkerEnv(env: EnvMap): EnvMap {
  assertStagingObsProject(env)
  assertStagingObsPassword(env)

  if ((env.YOUTUBE_STREAM_KEY || '').trim()) {
    throw new Error('Refusing staging OBS worker: YOUTUBE_STREAM_KEY must be unset.')
  }
  if ((env.BROADCAST_RTMP_URL || '').trim()) {
    throw new Error('Refusing staging OBS worker: BROADCAST_RTMP_URL must be unset.')
  }

  const rawUrl = (env.OBS_WEBSOCKET_URL || STAGING_OBS_WEBSOCKET_URL).trim()
  const url = parseObsWebsocketUrl(rawUrl)
  if (url !== STAGING_OBS_WEBSOCKET_URL) {
    throw new Error(`Refusing staging OBS worker: WebSocket must be ${STAGING_OBS_WEBSOCKET_URL} (got "${url}").`)
  }

  env.BROADCAST_MODE = 'obs'
  env.WRITTENBOARD_CONFIRM_PRODUCTION = 'worker'
  env.WRITTENBOARD_ENV = 'staging'
  env.OBS_WEBSOCKET_URL = STAGING_OBS_WEBSOCKET_URL

  delete env.FIREBASE_PRIVATE_KEY
  delete env.FIREBASE_CLIENT_EMAIL

  if ((env.BROADCAST_MODE || '').trim() !== 'obs') {
    throw new Error('Refusing staging OBS worker: BROADCAST_MODE must be obs.')
  }

  assertWorkerMayStart(env, 'obs')
  return env
}

/** Build an isolated env from `.env.staging` + shell OBS password (never `.env.local`). */
export function loadStagingObsLaunchEnv(
  parentEnv: EnvMap = process.env,
  cwd: string = process.cwd(),
): EnvMap {
  const obsPassword = (parentEnv.OBS_WEBSOCKET_PASSWORD || '').trim()
  const stagingPath = resolve(cwd, STAGING_FILE)
  if (!existsSync(stagingPath)) {
    throw new Error(
      `Missing ${STAGING_FILE}. Copy ${EXAMPLE_FILE} to ${STAGING_FILE} and fill staging public values. Do not copy over .env.local.`,
    )
  }
  const stagingVars = parseEnvFile(readFileSync(stagingPath, 'utf8'))
  // Do not let an empty template line wipe the operator-provided shell password.
  delete stagingVars.OBS_WEBSOCKET_PASSWORD

  const isolated = prepareStagingProcessEnv(toProcessEnv(parentEnv), stagingVars)
  if (obsPassword) isolated.OBS_WEBSOCKET_PASSWORD = obsPassword
  return applyStagingObsWorkerEnv(isolated)
}

async function main() {
  const env = loadStagingObsLaunchEnv(process.env, process.cwd())

  console.log(
    `staging OBS worker: project=${STAGING_OBS_PROJECT_ID} mode=obs confirm=worker `
    + `obsUrl=${STAGING_OBS_WEBSOCKET_URL} password=(set, not printed). `
    + 'Worker will refuse to claim if OBS streaming or recording is ON.',
  )

  const tsxCli = resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
  const workerEntry = resolve(process.cwd(), 'workers/broadcast-worker.ts')
  const child = spawn(process.execPath, [tsxCli, workerEntry], {
    cwd: process.cwd(),
    env: toProcessEnv(env),
    stdio: 'inherit',
    shell: false,
  })
  child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 1)
  })
}

const invokedDirectly = /staging-run-obs-worker/i.test(process.argv[1] || '')
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
