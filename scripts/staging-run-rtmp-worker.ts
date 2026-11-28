/**
 * Staging-only RTMP broadcast worker launcher (ffmpeg → YouTube Live).
 *
 * Isolation:
 * - Loads private `.env.staging` via prepareStagingProcessEnv (never reads `.env.local`).
 * - Requires exact project writtenboard-staging and WRITTENBOARD_ENV=staging.
 * - Forces BROADCAST_MODE=rtmp and WRITTENBOARD_CONFIRM_PRODUCTION=worker-rtmp
 *   (with-staging-env / prepareStagingProcessEnv clear confirms and stream keys).
 * - Accepts YOUTUBE_STREAM_KEY from the operator shell only (never printed/hardcoded).
 *   Captured before staging env apply because prepareStagingProcessEnv clears it.
 * - Deletes BROADCAST_RTMP_URL so ambient overrides cannot redirect the ingest host;
 *   the worker then uses the default YouTube RTMP base + this stream key.
 * - Clears OBS WebSocket env so this launcher cannot drive OBS.
 * - Does not change production safeguards; production still needs a non-dev entrypoint.
 *
 * Usage (PowerShell): set YOUTUBE_STREAM_KEY in this shell (never commit), then:
 *   npm run staging:worker:rtmp
 *
 * Confirm YouTube Studio privacy (private/unlisted) before launching. This script
 * does not create or configure a YouTube broadcast.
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

export const STAGING_RTMP_PROJECT_ID = 'writtenboard-staging'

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

export function assertStagingRtmpProject(env: EnvMap): string {
  const adminId = (env.FIREBASE_PROJECT_ID || '').trim()
  const publicId = (env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim()
  if (adminId !== STAGING_RTMP_PROJECT_ID || publicId !== STAGING_RTMP_PROJECT_ID) {
    throw new Error(
      `Refusing staging RTMP worker: FIREBASE_PROJECT_ID and NEXT_PUBLIC_FIREBASE_PROJECT_ID must both be "${STAGING_RTMP_PROJECT_ID}" (got admin="${adminId || '(empty)'}", public="${publicId || '(empty)'}").`,
    )
  }
  if ((env.WRITTENBOARD_ENV || '').trim() !== 'staging') {
    throw new Error('Refusing staging RTMP worker: WRITTENBOARD_ENV must be staging.')
  }
  return STAGING_RTMP_PROJECT_ID
}

/**
 * Fail closed on missing/placeholder stream keys. Never logs the key value.
 */
export function assertStagingRtmpStreamKey(env: EnvMap): void {
  const key = (env.YOUTUBE_STREAM_KEY || '').trim()
  if (!key) {
    throw new Error(
      'Refusing staging RTMP worker: set YOUTUBE_STREAM_KEY in this shell before launch (do not put it in .env.local or commit it).',
    )
  }
  if (/\s/.test(key)) {
    throw new Error('Refusing staging RTMP worker: YOUTUBE_STREAM_KEY must not contain whitespace.')
  }
  if (/^rtmps?:\/\//i.test(key) || key.includes('/')) {
    throw new Error(
      'Refusing staging RTMP worker: YOUTUBE_STREAM_KEY must be the stream key only, not an RTMP URL.',
    )
  }
  if (key.length < 8) {
    throw new Error('Refusing staging RTMP worker: YOUTUBE_STREAM_KEY is too short.')
  }
}

/**
 * Force rtmp mode + worker-rtmp confirm; strip RTMP URL override and OBS env.
 * Does not log the stream key.
 */
export function applyStagingRtmpWorkerEnv(env: EnvMap): EnvMap {
  assertStagingRtmpProject(env)
  assertStagingRtmpStreamKey(env)

  // Drop ambient ingest-host overrides before mode/confirm are applied.
  delete env.BROADCAST_RTMP_URL
  delete env.OBS_WEBSOCKET_PASSWORD
  delete env.OBS_WEBSOCKET_URL

  env.BROADCAST_MODE = 'rtmp'
  env.WRITTENBOARD_CONFIRM_PRODUCTION = 'worker-rtmp'
  env.WRITTENBOARD_ENV = 'staging'

  // Prefer ADC for staging Admin access (same posture as other staging launchers).
  delete env.FIREBASE_PRIVATE_KEY
  delete env.FIREBASE_CLIENT_EMAIL

  if ((env.BROADCAST_MODE || '').trim() !== 'rtmp') {
    throw new Error('Refusing staging RTMP worker: BROADCAST_MODE must be rtmp.')
  }
  if ((env.WRITTENBOARD_CONFIRM_PRODUCTION || '').trim() !== 'worker-rtmp') {
    throw new Error('Refusing staging RTMP worker: WRITTENBOARD_CONFIRM_PRODUCTION must be worker-rtmp.')
  }
  if ((env.BROADCAST_RTMP_URL || '').trim()) {
    throw new Error('Refusing staging RTMP worker: BROADCAST_RTMP_URL must be unset (default YouTube ingest only).')
  }

  assertWorkerMayStart(env, 'rtmp')
  return env
}

/** Build an isolated env from `.env.staging` + shell stream key (never `.env.local`). */
export function loadStagingRtmpLaunchEnv(
  parentEnv: EnvMap = process.env,
  cwd: string = process.cwd(),
): EnvMap {
  const streamKey = (parentEnv.YOUTUBE_STREAM_KEY || '').trim()
  const stagingPath = resolve(cwd, STAGING_FILE)
  if (!existsSync(stagingPath)) {
    throw new Error(
      `Missing ${STAGING_FILE}. Copy ${EXAMPLE_FILE} to ${STAGING_FILE} and fill staging public values. Do not copy over .env.local.`,
    )
  }
  const stagingVars = parseEnvFile(readFileSync(stagingPath, 'utf8'))
  // Do not let an empty template line wipe the operator-provided shell stream key.
  delete stagingVars.YOUTUBE_STREAM_KEY
  delete stagingVars.BROADCAST_RTMP_URL
  delete stagingVars.WRITTENBOARD_CONFIRM_PRODUCTION

  const isolated = prepareStagingProcessEnv(toProcessEnv(parentEnv), stagingVars)
  if (streamKey) isolated.YOUTUBE_STREAM_KEY = streamKey
  return applyStagingRtmpWorkerEnv(isolated)
}

async function main() {
  const env = loadStagingRtmpLaunchEnv(process.env, process.cwd())

  console.log(
    `staging RTMP worker: project=${STAGING_RTMP_PROJECT_ID} mode=rtmp confirm=worker-rtmp `
    + 'streamKey=(set, not printed) rtmpUrl=(default YouTube ingest). '
    + 'Confirm Studio privacy before relying on this session.',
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

const invokedDirectly = /staging-run-rtmp-worker/i.test(process.argv[1] || '')
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
