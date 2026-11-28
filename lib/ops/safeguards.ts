/**
 * Fail-closed runtime checks for scripts and hosted cleanup.
 * Pure: no Firebase import, no network, no secret values in errors.
 */
import { EMULATOR_PROJECT_ID } from '../../scripts/emulator-seed-broadcast-guard'

export const PRODUCTION_PROJECT_ID = 'writtenboard'
export const DEMO_EMULATOR_PROJECT_ID = EMULATOR_PROJECT_ID

export type RuntimeClass = 'emulator' | 'production' | 'staging' | 'unconfigured' | 'unsafe'

export type Env = Record<string, string | undefined>

export class SafeguardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SafeguardError'
  }
}

export interface RuntimeSnapshot {
  classification: RuntimeClass
  adminProjectId: string | null
  adminBucket: string | null
  credentialsPresent: boolean
  problems: string[]
}

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost):(\d+)$/i

function trim(value: string | undefined): string {
  return value?.trim() || ''
}

function isLoopbackHost(host: string): boolean {
  const match = LOOPBACK_HOST.exec(host)
  if (!match) return false
  const port = Number(match[2])
  return port >= 1 && port <= 65535
}

export function credentialsPresent(env: Env): boolean {
  return Boolean(
    trim(env.FIREBASE_PRIVATE_KEY)
    || trim(env.FIREBASE_CLIENT_EMAIL)
    || trim(env.GOOGLE_APPLICATION_CREDENTIALS)
    || trim(env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE),
  )
}

function isProductionId(id: string): boolean {
  return id.toLowerCase() === PRODUCTION_PROJECT_ID
}

function readFirebaseConfigProject(raw: string, problems: string[]): string | null {
  try {
    const parsed = JSON.parse(raw) as { projectId?: unknown }
    if (parsed.projectId === undefined) return null
    if (typeof parsed.projectId !== 'string' || !parsed.projectId.trim()) {
      problems.push('FIREBASE_CONFIG projectId is not a project id')
      return null
    }
    return parsed.projectId.trim()
  } catch {
    problems.push('FIREBASE_CONFIG is set but is not valid JSON')
    return null
  }
}

/**
 * Classifies the process environment the way Admin SDK startup would see it.
 * Unsafe means a later client could mix the emulator with production or follow ADC implicitly.
 */
export function assessRuntime(env: Env = process.env): RuntimeSnapshot {
  const firebaseProject = trim(env.FIREBASE_PROJECT_ID)
  const publicProject = trim(env.NEXT_PUBLIC_FIREBASE_PROJECT_ID)
  const gcloudProject = trim(env.GCLOUD_PROJECT) || trim(env.GOOGLE_CLOUD_PROJECT)
  const adminProjectId = firebaseProject || publicProject || null
  const firebaseBucket = trim(env.FIREBASE_STORAGE_BUCKET)
  const publicBucket = trim(env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET)
  const adminBucket = firebaseBucket || publicBucket || null
  const hosts = {
    firestore: trim(env.FIRESTORE_EMULATOR_HOST),
    auth: trim(env.FIREBASE_AUTH_EMULATOR_HOST),
    storage: trim(env.FIREBASE_STORAGE_EMULATOR_HOST),
  }
  const problems: string[] = []
  const emulatorRequested = Boolean(hosts.firestore || hosts.auth || hosts.storage)
  const creds = credentialsPresent(env)

  if (firebaseProject && publicProject && firebaseProject !== publicProject) {
    problems.push('FIREBASE_PROJECT_ID and NEXT_PUBLIC_FIREBASE_PROJECT_ID disagree')
  }
  if (firebaseBucket && publicBucket && firebaseBucket !== publicBucket) {
    problems.push('FIREBASE_STORAGE_BUCKET and NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET disagree')
  }
  if (adminProjectId && gcloudProject && gcloudProject !== adminProjectId) {
    problems.push('GCLOUD_PROJECT and the Admin project id disagree')
  }
  for (const id of [firebaseProject, publicProject, gcloudProject]) {
    if (id && isProductionId(id) && id !== PRODUCTION_PROJECT_ID) {
      problems.push('production project id must be exactly writtenboard')
    }
  }

  const configProject = trim(env.FIREBASE_CONFIG)
    ? readFirebaseConfigProject(trim(env.FIREBASE_CONFIG), problems)
    : null
  if (configProject && adminProjectId && configProject !== adminProjectId) {
    problems.push('FIREBASE_CONFIG projectId and the Admin project id disagree')
  }
  if (configProject && !adminProjectId) {
    problems.push('FIREBASE_CONFIG is set without an explicit FIREBASE_PROJECT_ID')
  }

  if (emulatorRequested) {
    const hostLabels: Array<[string, string]> = [
      ['FIRESTORE_EMULATOR_HOST', hosts.firestore],
      ['FIREBASE_AUTH_EMULATOR_HOST', hosts.auth],
      ['FIREBASE_STORAGE_EMULATOR_HOST', hosts.storage],
    ]
    for (const [name, host] of hostLabels) {
      if (host && !isLoopbackHost(host)) problems.push(`${name} is not a loopback host`)
    }
    if (!hosts.firestore || !hosts.auth || !hosts.storage) {
      problems.push('partial emulator configuration can send other services to production')
    }
    if (adminProjectId !== DEMO_EMULATOR_PROJECT_ID) {
      problems.push(`emulator hosts require project ${DEMO_EMULATOR_PROJECT_ID}`)
    }
    if (creds) problems.push('emulator tooling must not carry Admin credentials or ADC paths')
    if (adminBucket && !adminBucket.includes(DEMO_EMULATOR_PROJECT_ID)) {
      problems.push('emulator storage bucket must be a demo-writtenboard bucket')
    }
    if (configProject && configProject !== DEMO_EMULATOR_PROJECT_ID) {
      problems.push(`FIREBASE_CONFIG projectId must be ${DEMO_EMULATOR_PROJECT_ID} when emulator hosts are set`)
    }
  } else if (!adminProjectId && gcloudProject) {
    problems.push('GCLOUD_PROJECT is set without FIREBASE_PROJECT_ID; Admin ADC could select that project')
  } else if (
    adminProjectId === DEMO_EMULATOR_PROJECT_ID
    || publicProject === DEMO_EMULATOR_PROJECT_ID
    || gcloudProject === DEMO_EMULATOR_PROJECT_ID
  ) {
    problems.push(`${DEMO_EMULATOR_PROJECT_ID} without emulator hosts can fall through to the network`)
  }

  let classification: RuntimeClass
  if (problems.length) classification = 'unsafe'
  else if (emulatorRequested) classification = 'emulator'
  else if (!adminProjectId) classification = 'unconfigured'
  else if (
    adminProjectId === PRODUCTION_PROJECT_ID
    || publicProject === PRODUCTION_PROJECT_ID
    || gcloudProject === PRODUCTION_PROJECT_ID
  ) {
    const ids = [adminProjectId, publicProject, gcloudProject].filter(Boolean)
    classification = ids.every((id) => id === PRODUCTION_PROJECT_ID) ? 'production' : 'unsafe'
    if (classification === 'unsafe') problems.push('production project id is mixed with another project')
  } else classification = 'staging'

  return {
    classification,
    adminProjectId,
    adminBucket,
    credentialsPresent: creds,
    problems,
  }
}

function refuse(message: string): never {
  throw new SafeguardError(message)
}

function requireConfigured(snapshot: RuntimeSnapshot, action: string): void {
  if (snapshot.classification === 'unsafe') {
    refuse(`Refusing ${action} before Firebase init: ${snapshot.problems.join('; ')}`)
  }
  if (snapshot.classification === 'unconfigured') {
    refuse(`Refusing ${action} before Firebase init: Firebase project id is not set`)
  }
}

/** Local cleanup CLI. Production and staging need an explicit owner confirm. Dry-run is the default. */
export function assertCleanupScript(env: Env = process.env): { dryRun: boolean; classification: RuntimeClass } {
  const snapshot = assessRuntime(env)
  requireConfigured(snapshot, 'cleanup')
  if (!snapshot.adminBucket) refuse('Refusing cleanup before Firebase init: storage bucket is not configured')
  const dryRun = trim(env.CLEANUP_DRY_RUN ?? '1') !== '0'
  const confirm = trim(env.WRITTENBOARD_CONFIRM_PRODUCTION)
  if (snapshot.classification === 'emulator') return { dryRun, classification: snapshot.classification }
  if (snapshot.classification === 'production') {
    if (confirm !== 'cleanup') {
      refuse(
        'Refusing cleanup of production before Firebase init. Set WRITTENBOARD_CONFIRM_PRODUCTION=cleanup for an owner-operated run. Deletes also require CLEANUP_DRY_RUN=0.',
      )
    }
    return { dryRun, classification: snapshot.classification }
  }
  if (trim(env.WRITTENBOARD_ENV) !== 'staging') {
    refuse('Refusing cleanup: set WRITTENBOARD_ENV=staging for a non-production project, or use the demo emulator')
  }
  if (confirm !== 'cleanup') {
    refuse('Refusing staging cleanup before Firebase init. Set WRITTENBOARD_CONFIRM_PRODUCTION=cleanup. Deletes also require CLEANUP_DRY_RUN=0.')
  }
  return { dryRun, classification: snapshot.classification }
}

/**
 * HTTP cleanup. The deployed app may plan deletes only when it is explicitly marked hosted.
 * Committed App Hosting config keeps CLEANUP_FORCE_DRY_RUN=1 so a deploy cannot delete yet.
 */
export function assertCleanupHandler(env: Env = process.env): void {
  const snapshot = assessRuntime(env)
  if (snapshot.classification === 'unsafe' || snapshot.classification === 'unconfigured' || !snapshot.adminBucket) {
    throw Object.assign(new Error('Cleanup refused'), { status: 503 })
  }
  if (snapshot.classification === 'emulator') return
  if (trim(env.WRITTENBOARD_RUNTIME) !== 'app-hosting') {
    throw Object.assign(new Error('Cleanup refused'), { status: 503 })
  }
  if (snapshot.classification === 'staging' && trim(env.WRITTENBOARD_ENV) !== 'staging') {
    throw Object.assign(new Error('Cleanup refused'), { status: 503 })
  }
}

export function cleanupRequestIsDryRun(env: Env, requested: boolean): boolean {
  if (trim(env.CLEANUP_FORCE_DRY_RUN) === '1') return true
  return requested
}

/** One-time admin bootstrap. Must be confirmed and must not be aimed at the emulator. */
export function assertBootstrapMayStart(env: Env = process.env): void {
  const snapshot = assessRuntime(env)
  requireConfigured(snapshot, 'bootstrap')
  if (snapshot.classification !== 'production' || snapshot.adminProjectId !== PRODUCTION_PROJECT_ID) {
    refuse('Refusing bootstrap before Firebase init: effective project must be writtenboard with no emulator hosts')
  }
  if (trim(env.WRITTENBOARD_CONFIRM_PRODUCTION) !== 'bootstrap') {
    refuse('Refusing bootstrap before Firebase init. Set WRITTENBOARD_CONFIRM_PRODUCTION=bootstrap for the one-time owner command.')
  }
  const hasCert = Boolean(trim(env.FIREBASE_CLIENT_EMAIL) && trim(env.FIREBASE_PRIVATE_KEY))
  const hasAdc = Boolean(trim(env.GOOGLE_APPLICATION_CREDENTIALS) || trim(env.WRITTENBOARD_BOOTSTRAP_ADC) === '1')
  if (!hasCert && !hasAdc) {
    refuse(
      'Refusing bootstrap before Firebase init: set FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY, or WRITTENBOARD_BOOTSTRAP_ADC=1 when using application-default credentials.',
    )
  }
}

/** Worker process. Called after mode parsing and before the Admin SDK import. */
export function assertWorkerMayStart(env: Env, mode: string): void {
  const snapshot = assessRuntime(env)
  requireConfigured(snapshot, 'worker')
  const confirm = trim(env.WRITTENBOARD_CONFIRM_PRODUCTION)
  if (snapshot.classification === 'emulator') {
    if (mode === 'rtmp' || trim(env.YOUTUBE_STREAM_KEY) || trim(env.BROADCAST_RTMP_URL)) {
      refuse('Refusing to start: rtmp and YouTube settings are not allowed against the emulator')
    }
    return
  }
  if (snapshot.classification === 'production') {
    if (mode === 'rtmp') {
      if (confirm !== 'worker-rtmp') {
        refuse('Refusing to start rtmp against production before Firebase init. Set WRITTENBOARD_CONFIRM_PRODUCTION=worker-rtmp only for an owner-operated stream.')
      }
      return
    }
    if (confirm !== 'worker' && confirm !== 'worker-rtmp') {
      refuse('Refusing to start the worker against production before Firebase init. Set WRITTENBOARD_CONFIRM_PRODUCTION=worker for an owner-operated dry-run, record, or obs worker.')
    }
    return
  }
  if (trim(env.WRITTENBOARD_ENV) !== 'staging') {
    refuse('Refusing to start the worker: a non-production project requires WRITTENBOARD_ENV=staging before Firebase init')
  }
  if (mode === 'rtmp' && confirm !== 'worker-rtmp') {
    refuse('Refusing to start rtmp without WRITTENBOARD_CONFIRM_PRODUCTION=worker-rtmp')
  }
  if (mode !== 'dry-run' && mode !== 'rtmp' && confirm !== 'worker' && confirm !== 'worker-rtmp') {
    refuse('Refusing to start record or obs without WRITTENBOARD_CONFIRM_PRODUCTION=worker')
  }
}

/**
 * Guard for `npm run worker:dev` only.
 * Allows emulator and staging; always refuses production (even with confirm).
 * Does not weaken assertWorkerMayStart — production still requires confirms on a non-dev entrypoint.
 */
export function assertDevWorkerMayStart(env: Env, mode: string): void {
  const snapshot = assessRuntime(env)
  requireConfigured(snapshot, 'worker:dev')
  if (snapshot.classification === 'production') {
    refuse(
      'Refusing worker:dev against production Firebase. Use the emulator (demo-writtenboard + loopback hosts) or staging (WRITTENBOARD_ENV=staging). Production requires a deliberate non-dev worker entrypoint with WRITTENBOARD_CONFIRM_PRODUCTION=worker or worker-rtmp.',
    )
  }
  if (snapshot.classification !== 'emulator' && snapshot.classification !== 'staging') {
    refuse(
      `Refusing worker:dev: only emulator or staging environments are allowed (got ${snapshot.classification})`,
    )
  }
  assertWorkerMayStart(env, mode)
}

/** Synthetic CI build: public project ids are allowed; credentials and confirms are not. */
export function assertCiBuild(env: Env = process.env): void {
  const snapshot = assessRuntime(env)
  if (snapshot.classification === 'unsafe') {
    refuse(`Refusing CI build: ${snapshot.problems.join('; ')}`)
  }
  if (snapshot.classification === 'emulator') {
    refuse('Refusing CI build: emulator hosts are set')
  }
  if (snapshot.credentialsPresent) {
    refuse('Refusing CI build: Admin credentials or ADC paths are set')
  }
  const blocked = [
    'YOUTUBE_STREAM_KEY',
    'OBS_WEBSOCKET_PASSWORD',
    'CLEANUP_JOB_SECRET',
    'FIREBASE_BOOTSTRAP_ADMIN_UID',
    'WRITTENBOARD_CONFIRM_PRODUCTION',
    'BROADCAST_RTMP_URL',
  ] as const
  for (const key of blocked) {
    if (trim(env[key])) refuse(`Refusing CI build: ${key} must be unset`)
  }
}
