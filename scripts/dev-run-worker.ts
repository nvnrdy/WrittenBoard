/**
 * Safe development entrypoint for `npm run worker:dev`.
 *
 * Refuses production Firebase (even with WRITTENBOARD_CONFIRM_PRODUCTION set)
 * and any non-emulator / non-staging environment before spawning the worker.
 * Staging launchers (`staging:worker:*`) are separate and unchanged.
 * Production safeguards on `workers/broadcast-worker.ts` remain intact for
 * deliberate non-dev entrypoints.
 *
 * Does not read `.env.local`. Does not print credentials.
 */
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { assertDevWorkerMayStart } from '../lib/ops/safeguards'

export type EnvMap = Record<string, string | undefined>

/** Resolve BROADCAST_MODE the same way loadConfig does (default dry-run). */
export function resolveDevWorkerMode(env: EnvMap): string {
  const mode = (env.BROADCAST_MODE || 'dry-run').trim().toLowerCase() || 'dry-run'
  if (mode !== 'dry-run' && mode !== 'rtmp' && mode !== 'record' && mode !== 'obs') {
    throw new Error(`Unknown BROADCAST_MODE "${mode}" (use dry-run, record, rtmp or obs)`)
  }
  return mode
}

/**
 * Fail closed for worker:dev: emulator or staging only, then full worker mode guards.
 * Returns the resolved mode for logging/tests. Does not start the worker.
 */
export function prepareDevWorkerLaunch(env: EnvMap = process.env): { mode: string } {
  const mode = resolveDevWorkerMode(env)
  assertDevWorkerMayStart(env, mode)
  return { mode }
}

async function main() {
  const { mode } = prepareDevWorkerLaunch(process.env)
  console.log(`worker:dev: mode=${mode} (emulator/staging only). Starting workers/broadcast-worker.ts …`)

  const tsxCli = resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
  const workerEntry = resolve(process.cwd(), 'workers/broadcast-worker.ts')
  const child = spawn(process.execPath, [tsxCli, workerEntry], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
  })

  const code: number = await new Promise((resolveExit) => {
    child.on('exit', (exitCode, signal) => {
      if (signal) resolveExit(1)
      else resolveExit(exitCode ?? 1)
    })
  })
  process.exit(code)
}

const invokedDirectly = /dev-run-worker/i.test(process.argv[1] || '')
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
