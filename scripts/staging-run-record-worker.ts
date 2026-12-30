/**
 * Staging-only broadcast worker launcher for local record mode (.flv).
 *
 * Why this exists:
 * - `scripts/with-staging-env.ts` intentionally clears WRITTENBOARD_CONFIRM_PRODUCTION
 *   so Next/dev cannot inherit production confirms.
 * - Staging record mode still requires WRITTENBOARD_CONFIRM_PRODUCTION=worker
 *   (see lib/ops/safeguards.assertWorkerMayStart).
 * - This script re-applies record mode + the staging-safe confirm in-process after
 *   the staging loader has isolated `.env.staging`, then starts the worker.
 *
 * Isolation:
 * - Never reads `.env.local` (must be launched via with-staging-env).
 * - Refuses every project except writtenboard-staging.
 * - Forces BROADCAST_MODE=record; refuses YouTube/RTMP/OBS env.
 * - Does not change production safeguards.
 *
 * Usage:
 *   npx tsx scripts/with-staging-env.ts tsx scripts/staging-run-record-worker.ts
 *   npm run staging:worker:record
 *
 * Optional: BROADCAST_RECORD_FILE=path\to\out.flv (else workers/.work/record-*.flv)
 */
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { assertWorkerMayStart } from '../lib/ops/safeguards'

export const STAGING_RECORD_PROJECT_ID = 'writtenboard-staging'

export type EnvMap = Record<string, string | undefined>

export function assertStagingRecordProject(env: EnvMap = process.env): string {
  const adminId = (env.FIREBASE_PROJECT_ID || '').trim()
  const publicId = (env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim()
  if (adminId !== STAGING_RECORD_PROJECT_ID || publicId !== STAGING_RECORD_PROJECT_ID) {
    throw new Error(
      `Refusing staging record worker: FIREBASE_PROJECT_ID and NEXT_PUBLIC_FIREBASE_PROJECT_ID must both be "${STAGING_RECORD_PROJECT_ID}" (got admin="${adminId || '(empty)'}", public="${publicId || '(empty)'}").`,
    )
  }
  if ((env.WRITTENBOARD_ENV || '').trim() !== 'staging') {
    throw new Error('Refusing staging record worker: WRITTENBOARD_ENV must be staging.')
  }
  return STAGING_RECORD_PROJECT_ID
}

/**
 * Force record mode + staging confirm after with-staging-env cleared confirms.
 * Strips YouTube / RTMP / OBS so this launcher cannot start a livestream or OBS path.
 */
export function applyStagingRecordWorkerEnv(env: EnvMap): EnvMap {
  assertStagingRecordProject(env)

  env.BROADCAST_MODE = 'record'
  env.WRITTENBOARD_CONFIRM_PRODUCTION = 'worker'
  env.WRITTENBOARD_ENV = 'staging'

  delete env.YOUTUBE_STREAM_KEY
  delete env.BROADCAST_RTMP_URL
  delete env.OBS_WEBSOCKET_PASSWORD
  delete env.OBS_WEBSOCKET_URL

  // Prefer ADC for staging Admin access (same posture as staging-grant-moderator).
  delete env.FIREBASE_PRIVATE_KEY
  delete env.FIREBASE_CLIENT_EMAIL

  if ((env.BROADCAST_MODE || '').trim() !== 'record') {
    throw new Error('Refusing staging record worker: BROADCAST_MODE must be record.')
  }
  if ((env.WRITTENBOARD_CONFIRM_PRODUCTION || '').trim() !== 'worker') {
    throw new Error('Refusing staging record worker: WRITTENBOARD_CONFIRM_PRODUCTION must be worker.')
  }

  assertWorkerMayStart(env, 'record')
  return env
}

async function main() {
  applyStagingRecordWorkerEnv(process.env)

  console.log(
    `staging record worker: project=${STAGING_RECORD_PROJECT_ID} mode=record confirm=worker `
    + `(YouTube/OBS/RTMP env cleared). Starting workers/broadcast-worker.ts …`,
  )

  const tsxCli = resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
  const workerEntry = resolve(process.cwd(), 'workers/broadcast-worker.ts')
  const child = spawn(process.execPath, [tsxCli, workerEntry], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
    shell: false,
  })
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 1)
  })
}

const invokedDirectly = /staging-run-record-worker/i.test(process.argv[1] || '')
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
