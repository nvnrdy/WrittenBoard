/**
 * Load private `.env.staging` into an isolated child env, then spawn a command.
 *
 * Isolation guarantees:
 * - Never reads, writes, prints, or deletes `.env.local`.
 * - Clears known Firebase/credential keys from the parent env before applying
 *   `.env.staging`, so ambient or `.env.local`-destined values cannot linger.
 * - Sets `__NEXT_PROCESSED_ENV=1` so Next.js `@next/env` skips applying
 *   `.env` / `.env.local` / mode files into process.env (it may still open those
 *   files for its loaded-file list, but values are not merged).
 * - Fail-closed: required staging settings must be present and non-empty;
 *   production project IDs, buckets, auth domains, and credential hints are rejected.
 *
 * - Never uses a shell. Only `next`, `tsx`, and `node` are accepted. Each runs
 *   as the current Node executable with an explicit argument array, so forwarded
 *   arguments reach the child unchanged on every platform.
 *
 * Usage:
 *   npx tsx scripts/with-staging-env.ts next dev
 *   npm run dev:staging
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const STAGING_PROJECT = 'writtenboard-staging'
export const STAGING_AUTH_DOMAIN = 'writtenboard-staging.firebaseapp.com'
export const STAGING_BUCKET = 'writtenboard-staging.firebasestorage.app'
export const STAGING_APP_ID = '1:676552544584:web:1921658e639d260efca37d'
export const STAGING_FILE = '.env.staging'
export const EXAMPLE_FILE = '.env.staging.example'
export const FORBIDDEN_PROJECT = 'writtenboard'
export const PRODUCTION_AUTH_DOMAIN = 'writtenboard.firebaseapp.com'
export const PRODUCTION_BUCKETS = [
  'writtenboard.firebasestorage.app',
  'writtenboard.appspot.com',
] as const

/** Keys stripped from the parent env before staging values are applied. */
export const STAGING_ENV_CLEAR_KEYS = [
  'NEXT_PUBLIC_FIREBASE_API_KEY',
  'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
  'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET',
  'NEXT_PUBLIC_FIREBASE_APP_ID',
  'NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST',
  'NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR',
  'NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY',
  'APP_CHECK_MODE',
  'ALLOWED_ORIGINS',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_STORAGE_BUCKET',
  'FIREBASE_CONFIG',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'FIREBASE_BOOTSTRAP_ADMIN_UID',
  'CLEANUP_JOB_SECRET',
  'WRITTENBOARD_RUNTIME',
  'WRITTENBOARD_CONFIRM_PRODUCTION',
  'WRITTENBOARD_ENV',
  'WRITTENBOARD_BOOTSTRAP_ADC',
  'YOUTUBE_STREAM_KEY',
  'BROADCAST_RTMP_URL',
  'OBS_WEBSOCKET_PASSWORD',
  'OPENAI_API_KEY',
] as const

export const REQUIRED_STAGING_KEYS = [
  'NEXT_PUBLIC_FIREBASE_API_KEY',
  'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
  'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET',
  'NEXT_PUBLIC_FIREBASE_APP_ID',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_STORAGE_BUCKET',
  'WRITTENBOARD_ENV',
] as const

/** Parse KEY=VALUE lines; does not execute shell syntax. */
export function parseEnvFile(contents: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

function looksLikeProductionCredential(vars: Record<string, string>): string | null {
  const email = (vars.FIREBASE_CLIENT_EMAIL || '').trim().toLowerCase()
  if (email.includes(FORBIDDEN_PROJECT) && !email.includes(STAGING_PROJECT)) {
    return 'FIREBASE_CLIENT_EMAIL references production project writtenboard'
  }
  const adc = (vars.GOOGLE_APPLICATION_CREDENTIALS || '').trim().toLowerCase()
  if (adc.includes(FORBIDDEN_PROJECT) && !adc.includes(STAGING_PROJECT)) {
    return 'GOOGLE_APPLICATION_CREDENTIALS path references production writtenboard'
  }
  return null
}

export function assertStagingEnv(vars: Record<string, string>): void {
  for (const key of REQUIRED_STAGING_KEYS) {
    const value = (vars[key] || '').trim()
    if (!value) {
      throw new Error(`Refusing staging loader: required setting ${key} is missing or empty.`)
    }
  }

  const publicProject = vars.NEXT_PUBLIC_FIREBASE_PROJECT_ID.trim()
  const adminProject = vars.FIREBASE_PROJECT_ID.trim()
  const authDomain = vars.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN.trim()
  const publicBucket = vars.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET.trim()
  const adminBucket = vars.FIREBASE_STORAGE_BUCKET.trim()
  const appId = vars.NEXT_PUBLIC_FIREBASE_APP_ID.trim()
  const envFlag = vars.WRITTENBOARD_ENV.trim()

  for (const id of [publicProject, adminProject]) {
    if (id === FORBIDDEN_PROJECT) {
      throw new Error(`Refusing staging loader: project must not be production "${FORBIDDEN_PROJECT}".`)
    }
  }
  if (publicProject !== STAGING_PROJECT || adminProject !== STAGING_PROJECT) {
    throw new Error(
      `Refusing staging loader: NEXT_PUBLIC_FIREBASE_PROJECT_ID and FIREBASE_PROJECT_ID must both be "${STAGING_PROJECT}".`,
    )
  }
  if (authDomain === PRODUCTION_AUTH_DOMAIN || authDomain !== STAGING_AUTH_DOMAIN) {
    throw new Error(`Refusing staging loader: unexpected NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN "${authDomain}".`)
  }
  for (const bucket of [publicBucket, adminBucket]) {
    if ((PRODUCTION_BUCKETS as readonly string[]).includes(bucket)) {
      throw new Error(`Refusing staging loader: storage bucket must not be production (${bucket}).`)
    }
    if (bucket !== STAGING_BUCKET) {
      throw new Error(`Refusing staging loader: storage bucket must be exactly "${STAGING_BUCKET}".`)
    }
  }
  if (appId !== STAGING_APP_ID) {
    throw new Error(`Refusing staging loader: unexpected NEXT_PUBLIC_FIREBASE_APP_ID.`)
  }
  if (envFlag !== 'staging') {
    throw new Error('Refusing staging loader: WRITTENBOARD_ENV must be staging.')
  }

  const credProblem = looksLikeProductionCredential(vars)
  if (credProblem) {
    throw new Error(`Refusing staging loader: ${credProblem}.`)
  }
}

/**
 * Build a child process env that cannot inherit Firebase/config secrets from the parent
 * (including values that would otherwise arrive via Next loading `.env.local`).
 */
export function prepareStagingProcessEnv(
  parentEnv: NodeJS.ProcessEnv,
  stagingVars: Record<string, string>,
): NodeJS.ProcessEnv {
  assertStagingEnv(stagingVars)

  const child: NodeJS.ProcessEnv = { ...parentEnv }
  for (const key of STAGING_ENV_CLEAR_KEYS) {
    delete child[key]
  }
  // Drop any other FIREBASE_* / NEXT_PUBLIC_FIREBASE_* ambient keys not listed above.
  for (const key of Object.keys(child)) {
    if (key.startsWith('FIREBASE_') || key.startsWith('NEXT_PUBLIC_FIREBASE_')) {
      delete child[key]
    }
  }

  for (const [key, value] of Object.entries(stagingVars)) {
    child[key] = value
  }

  // Prevent Next.js from merging `.env.local` (and siblings) into process.env.
  child.__NEXT_PROCESSED_ENV = '1'

  // Re-validate after merge so a bad parent cannot sneak production ids back in.
  assertStagingEnv({
    NEXT_PUBLIC_FIREBASE_API_KEY: child.NEXT_PUBLIC_FIREBASE_API_KEY || '',
    NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: child.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || '',
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: child.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '',
    NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: child.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || '',
    NEXT_PUBLIC_FIREBASE_APP_ID: child.NEXT_PUBLIC_FIREBASE_APP_ID || '',
    FIREBASE_PROJECT_ID: child.FIREBASE_PROJECT_ID || '',
    FIREBASE_STORAGE_BUCKET: child.FIREBASE_STORAGE_BUCKET || '',
    WRITTENBOARD_ENV: child.WRITTENBOARD_ENV || '',
    FIREBASE_CLIENT_EMAIL: child.FIREBASE_CLIENT_EMAIL || '',
    GOOGLE_APPLICATION_CREDENTIALS: child.GOOGLE_APPLICATION_CREDENTIALS || '',
  })

  return child
}

export const SUPPORTED_STAGING_COMMANDS = ['next', 'tsx', 'node'] as const

export type ResolvedStagingCommand = { file: string; args: string[] }

function refuseCommand(reason: string): never {
  throw new Error(`Refusing staging loader: ${reason}`)
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Returns the JavaScript entry a package declares for `bin`, confined to that package. */
function packageBinEntry(packageDir: string, bin: string): string {
  let manifest: { name?: unknown; bin?: unknown }
  try {
    manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  } catch {
    refuseCommand(`could not read the installed "${bin}" package.`)
  }
  if (!manifest || manifest.name !== bin) refuseCommand(`the installed package for "${bin}" has an unexpected name.`)
  const declared = typeof manifest.bin === 'string'
    ? manifest.bin
    : manifest.bin && typeof manifest.bin === 'object'
      ? (manifest.bin as Record<string, unknown>)[bin]
      : undefined
  if (typeof declared !== 'string' || !declared || isAbsolute(declared)) {
    refuseCommand(`"${bin}" does not declare a usable entry point.`)
  }
  const entry = resolve(packageDir, declared)
  const inside = relative(packageDir, entry)
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    refuseCommand(`the "${bin}" entry point is outside its package.`)
  }
  if (/\.(cmd|bat|ps1|exe|com|sh)$/i.test(entry) || !isFile(entry)) {
    refuseCommand(`the "${bin}" entry point is missing or is not a Node script.`)
  }
  return entry
}

/**
 * Maps an allowlisted command to the Node executable plus a validated script.
 * The `.cmd` shims npm installs on Windows are bypassed because Node cannot run
 * them without a shell. `npm` itself is excluded because `npm run` uses a shell.
 */
export function resolveStagingCommand(
  command: string,
  args: string[],
  options: { cwd?: string; nodePath?: string } = {},
): ResolvedStagingCommand {
  const cwd = resolve(options.cwd ?? process.cwd())
  const nodePath = options.nodePath ?? process.execPath
  if (!isAbsolute(nodePath) || !isFile(nodePath)) refuseCommand('the Node executable could not be resolved.')

  switch (command) {
    case 'node':
      return { file: nodePath, args: [...args] }
    case 'next':
    case 'tsx':
      return { file: nodePath, args: [packageBinEntry(join(cwd, 'node_modules', command), command), ...args] }
    default:
      refuseCommand(`unsupported command. Use one of: ${SUPPORTED_STAGING_COMMANDS.join(', ')}.`)
  }
}

export function spawnStagingCommand(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const resolved = resolveStagingCommand(command, args, { cwd })
  return spawn(resolved.file, resolved.args, {
    cwd,
    env,
    stdio: 'inherit',
    shell: false,
  })
}

function main() {
  const cwd = process.cwd()
  const stagingPath = resolve(cwd, STAGING_FILE)
  if (!existsSync(stagingPath)) {
    console.error(
      `Missing ${STAGING_FILE}. Copy ${EXAMPLE_FILE} to ${STAGING_FILE}, fill required staging values, then retry. `
      + `Do not copy over or read .env.local.`,
    )
    process.exit(1)
  }

  const parsed = parseEnvFile(readFileSync(stagingPath, 'utf8'))
  const childEnv = prepareStagingProcessEnv(process.env, parsed)

  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error('Usage: tsx scripts/with-staging-env.ts <command> [args...]')
    process.exit(1)
  }

  const [command, ...commandArgs] = args
  const child = spawnStagingCommand(command, commandArgs, cwd, childEnv)
  child.on('error', () => {
    console.error('Refusing staging loader: the child process could not be started.')
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 1)
  })
}

const invokedDirectly = /with-staging-env/i.test(process.argv[1] || '')
if (invokedDirectly) {
  try {
    main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
