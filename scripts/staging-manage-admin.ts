/**
 * Staging-only administrator management for one dedicated test account.
 *
 * Launch only through the guarded staging loader:
 *   npm run staging:manage-admin -- --action inspect --uid <UID>
 *   npm run staging:manage-admin -- --action grant --uid <UID>
 *   npm run staging:manage-admin -- --action revoke --uid <UID>
 *
 * - Accepts only writtenboard-staging. Every isolation check runs before the
 *   Firebase Admin SDK is imported.
 * - Uses Application Default Credentials on a dedicated, named Admin app.
 * - Grant and revoke are dry-run unless --apply, a matching --confirm-uid, and
 *   --yes (or an interactive YES) are given. No environment variable authorizes writes.
 * - Moderator-only accounts are protected. Promoting one requires the explicit
 *   --promote-moderator flag and keeps moderator=true.
 * - Never creates Auth accounts or profiles. Never reads environment files itself.
 *
 * See docs/staging.md for the procedure, recovery steps, and limitations.
 */
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import { assessRuntime, DEMO_EMULATOR_PROJECT_ID, PRODUCTION_PROJECT_ID } from '../lib/ops/safeguards'
import {
  assertStagingEnv,
  REQUIRED_STAGING_KEYS,
  STAGING_APP_ID,
  STAGING_AUTH_DOMAIN,
  STAGING_BUCKET,
  STAGING_PROJECT,
} from './with-staging-env'

export const STAGING_ADMIN_APP_NAME = 'writtenboard-staging-manage-admin'
const STAGING_PROJECT_NUMBER = STAGING_APP_ID.split(':')[1]!

export const EXIT_OK = 0
export const EXIT_REFUSED = 1
export const EXIT_INCOMPLETE = 2

export type EnvMap = Record<string, string | undefined>
export type Claims = Record<string, unknown>
export type Action = 'inspect' | 'grant' | 'revoke'
export type ProfileRole = 'user' | 'moderator' | 'admin'

/** An error whose message is written by this utility and is safe to print. */
export class ManageAdminError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ManageAdminError'
  }
}

function refuse(message: string): never {
  throw new ManageAdminError(message)
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export type ManageAdminArgs = {
  action: Action
  uid: string
  apply: boolean
  confirmUid: string | null
  yes: boolean
  recover: boolean
  promoteModerator: boolean
}

const VALUE_FLAGS = ['--action', '--uid', '--confirm-uid']
const BOOL_FLAGS = ['--apply', '--dry-run', '--yes', '--recover', '--promote-moderator']
const UID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/

export const USAGE = `Usage (staging only):
  npm run staging:manage-admin -- --action inspect --uid <UID>
  npm run staging:manage-admin -- --action grant --uid <UID>
  npm run staging:manage-admin -- --action revoke --uid <UID>
Live change: add --apply --confirm-uid <UID> --yes (omit --yes to confirm interactively).
Recovery after a partial failure: add --recover to the same grant or revoke command.
Moderator promotion: add --promote-moderator to a grant (and to its recovery).`

function validateUid(flag: string, value: string): string {
  if (value.includes('@')) refuse(`${flag} must be a Firebase Auth UID. Email targeting is not supported.`)
  if (/[,;|\s*]/.test(value) || /^(all|everyone)$/i.test(value)) {
    refuse(`${flag} must be exactly one UID. Bulk operations are not supported.`)
  }
  if (!UID_PATTERN.test(value)) {
    refuse(`${flag} is not a valid UID (6-128 letters, digits, "_" or "-", starting with a letter or digit).`)
  }
  return value
}

export function parseManageAdminArgs(argv: string[]): ManageAdminArgs {
  const values = new Map<string, string>()
  const flags = new Set<string>()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('--')) {
      refuse('Unexpected positional argument. Pass exactly one UID with --uid. Bulk operations are not supported.')
    }
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)

    if (/^--(e-?mail|user-?email)/i.test(name)) refuse('Email targeting is not supported. Use --uid.')
    if (/^--(uids|all|bulk|batch|file|users|list)/i.test(name)) {
      refuse('Bulk operations are not supported. Pass exactly one --uid.')
    }
    if (/^--(create|new|add-user|upsert)/i.test(name)) {
      refuse('Account and profile creation are not supported.')
    }
    if (values.has(name) || flags.has(name)) refuse(`Duplicate argument ${name}.`)

    if (BOOL_FLAGS.includes(name)) {
      if (inline !== undefined) refuse(`${name} does not take a value.`)
      flags.add(name)
      continue
    }
    if (!VALUE_FLAGS.includes(name)) refuse('Unknown argument. Run with --help to see the supported flags.')

    const value = inline ?? argv[++i]
    if (value === undefined || value === '' || value.startsWith('-')) refuse(`${name} requires a value.`)
    values.set(name, value)
  }

  const action = values.get('--action')
  if (action === undefined) refuse('Missing required --action <inspect|grant|revoke>.')
  if (action !== 'inspect' && action !== 'grant' && action !== 'revoke') {
    refuse('--action must be exactly inspect, grant, or revoke.')
  }
  const rawUid = values.get('--uid')
  if (rawUid === undefined) refuse('Missing required --uid <UID>.')
  const uid = validateUid('--uid', rawUid)

  const apply = flags.has('--apply')
  const yes = flags.has('--yes')
  const recover = flags.has('--recover')
  const promoteModerator = flags.has('--promote-moderator')
  const rawConfirm = values.get('--confirm-uid')

  if (action === 'inspect' && (flags.size > 0 || rawConfirm !== undefined)) {
    refuse('inspect is read-only and accepts only --action and --uid.')
  }
  if (promoteModerator && action !== 'grant') {
    refuse('--promote-moderator is only valid with --action grant.')
  }
  if (apply && flags.has('--dry-run')) refuse('--apply and --dry-run cannot be combined.')
  if (!apply && (yes || rawConfirm !== undefined)) {
    refuse('--confirm-uid and --yes are only valid together with --apply.')
  }

  let confirmUid: string | null = null
  if (apply) {
    if (rawConfirm === undefined) refuse('--apply requires --confirm-uid <UID>.')
    confirmUid = validateUid('--confirm-uid', rawConfirm)
    if (confirmUid !== uid) refuse('--confirm-uid does not match --uid.')
  }

  return { action, uid, apply, confirmUid, yes, recover, promoteModerator }
}

// ---------------------------------------------------------------------------
// Project isolation
// ---------------------------------------------------------------------------

const REQUIRED_EXACT: Array<[string, string]> = [
  ['FIREBASE_PROJECT_ID', STAGING_PROJECT],
  ['NEXT_PUBLIC_FIREBASE_PROJECT_ID', STAGING_PROJECT],
  ['WRITTENBOARD_ENV', 'staging'],
  ['FIREBASE_STORAGE_BUCKET', STAGING_BUCKET],
  ['NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET', STAGING_BUCKET],
  ['NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN', STAGING_AUTH_DOMAIN],
  ['NEXT_PUBLIC_FIREBASE_APP_ID', STAGING_APP_ID],
]

const OPTIONAL_PROJECT_KEYS = [
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GCP_PROJECT',
  'GCP_PROJECT_ID',
  'GOOGLE_PROJECT_ID',
  'CLOUDSDK_CORE_PROJECT',
  'CLOUDSDK_BILLING_QUOTA_PROJECT',
  'CLOUDSDK_PROJECT',
  'PROJECT_ID',
  'DEVSHELL_PROJECT_ID',
]

const OPTIONAL_EXACT: Record<string, string> = {
  ...Object.fromEntries(OPTIONAL_PROJECT_KEYS.map((key) => [key, STAGING_PROJECT])),
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: STAGING_PROJECT_NUMBER,
  FIREBASE_MESSAGING_SENDER_ID: STAGING_PROJECT_NUMBER,
  FIREBASE_AUTH_DOMAIN: STAGING_AUTH_DOMAIN,
  FIREBASE_APP_ID: STAGING_APP_ID,
  GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'googleapis.com',
}

const FORBIDDEN_KEYS = [
  'WRITTENBOARD_CONFIRM_PRODUCTION',
  'WRITTENBOARD_BOOTSTRAP_ADC',
  'WRITTENBOARD_RUNTIME',
  'FIREBASE_BOOTSTRAP_ADMIN_UID',
  'FIREBASE_TOKEN',
  'FIREBASE_SERVICE_ACCOUNT',
  'FIREBASE_SERVICE_ACCOUNT_KEY',
  'GOOGLE_CREDENTIALS',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES',
  'GOOGLE_API_CERTIFICATE_CONFIG',
  'GCE_METADATA_HOST',
  'GCE_METADATA_IP',
  'GCE_METADATA_ROOT',
  'GOOGLE_SDK_NODE_LOGGING',
  'GRPC_TRACE',
  'GRPC_NODE_TRACE',
  'NODE_DEBUG',
]

const KNOWN_FIREBASE_KEYS = new Set([
  ...REQUIRED_EXACT.map(([key]) => key),
  'NEXT_PUBLIC_FIREBASE_API_KEY',
  'NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CONFIG',
])

function present(value: string | undefined): value is string {
  return value !== undefined && value !== ''
}

export function isStagingServiceAccount(email: unknown): boolean {
  return typeof email === 'string'
    && /^[a-z][a-z0-9-]{4,62}@writtenboard-staging\.iam\.gserviceaccount\.com$/.test(email)
}

function assertProjectId(key: string, value: unknown): void {
  if (value === STAGING_PROJECT) return
  const loose = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (loose === PRODUCTION_PROJECT_ID) refuse(`Refusing before Firebase init: ${key} is the production project.`)
  if (loose === DEMO_EMULATOR_PROJECT_ID || loose.startsWith('demo-')) {
    refuse(`Refusing before Firebase init: ${key} is a demo project.`)
  }
  refuse(`Refusing before Firebase init: ${key} must be exactly ${STAGING_PROJECT}.`)
}

function assertFirebaseConfig(raw: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    refuse('Refusing before Firebase init: FIREBASE_CONFIG must be a JSON object.')
  }
  if (!isRecord(parsed)) refuse('Refusing before Firebase init: FIREBASE_CONFIG must be a JSON object.')
  assertProjectId('FIREBASE_CONFIG.projectId', parsed.projectId)
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'projectId') continue
    if (key === 'storageBucket' && value === STAGING_BUCKET) continue
    refuse('Refusing before Firebase init: FIREBASE_CONFIG contains an unexpected or non-staging setting.')
  }
}

/** Pure, fail-closed isolation checks. Error text never includes configured values. */
export function assertStagingAdminEnv(env: EnvMap): typeof STAGING_PROJECT {
  for (const [key, expected] of REQUIRED_EXACT) {
    const value = env[key]
    if (!present(value)) refuse(`Refusing before Firebase init: ${key} is missing.`)
    if (expected === STAGING_PROJECT) assertProjectId(key, value)
    else if (value !== expected) refuse(`Refusing before Firebase init: ${key} must be exactly ${expected}.`)
  }

  for (const [rawKey, value] of Object.entries(env)) {
    if (!present(value)) continue
    const key = rawKey.toUpperCase()
    // Firestore's auth library ignores this override and would load a different, uninspected ADC file.
    if (key === 'CLOUDSDK_CONFIG') {
      refuse('Refusing before Firebase init: CLOUDSDK_CONFIG must be unset so Auth and Firestore use the same credentials.')
    }
    const relevant = /FIREBASE|FIRESTORE|GCLOUD|GOOGLE|CLOUDSDK|GCP|EMULATOR|GCE_|WRITTENBOARD/.test(key)
      || key in OPTIONAL_EXACT || FORBIDDEN_KEYS.includes(key)
    if (!relevant) continue
    if (rawKey !== key) refuse(`Refusing before Firebase init: ${key} must use its uppercase name.`)
    if (key.includes('EMULATOR')) refuse(`Refusing before Firebase init: emulator setting ${key} is set.`)
    if (FORBIDDEN_KEYS.includes(key) || key.startsWith('CLOUDSDK_AUTH_')) {
      refuse(`Refusing before Firebase init: ${key} must be unset.`)
    }
    const expected = Object.prototype.hasOwnProperty.call(OPTIONAL_EXACT, key) ? OPTIONAL_EXACT[key] : undefined
    if (expected === STAGING_PROJECT) assertProjectId(key, value)
    else if (expected !== undefined) {
      if (value !== expected) refuse(`Refusing before Firebase init: ${key} must be exactly ${expected}.`)
    } else if (/^(NEXT_PUBLIC_)?FIREBASE_/.test(key) && !KNOWN_FIREBASE_KEYS.has(key)) {
      refuse(`Refusing before Firebase init: unrecognized Firebase setting ${key}.`)
    }
  }

  if (present(env.FIREBASE_CONFIG)) assertFirebaseConfig(env.FIREBASE_CONFIG)

  const clientEmail = env.FIREBASE_CLIENT_EMAIL
  if (present(clientEmail) && !isStagingServiceAccount(clientEmail)) {
    refuse('Refusing before Firebase init: FIREBASE_CLIENT_EMAIL is not a writtenboard-staging service account.')
  }
  if (present(env.FIREBASE_PRIVATE_KEY) && !present(clientEmail)) {
    refuse('Refusing before Firebase init: FIREBASE_PRIVATE_KEY is set without a staging FIREBASE_CLIENT_EMAIL.')
  }
  const adcPath = (env.GOOGLE_APPLICATION_CREDENTIALS || '').toLowerCase()
  if (adcPath.split(STAGING_PROJECT).join('').includes(PRODUCTION_PROJECT_ID)) {
    refuse('Refusing before Firebase init: GOOGLE_APPLICATION_CREDENTIALS appears to reference production.')
  }

  const runtime = assessRuntime(env)
  if (
    runtime.classification !== 'staging'
    || runtime.adminProjectId !== STAGING_PROJECT
    || runtime.adminBucket !== STAGING_BUCKET
    || runtime.problems.length > 0
  ) {
    refuse(`Refusing before Firebase init: runtime safeguards classified this environment as ${runtime.classification}.`)
  }

  try {
    const vars: Record<string, string> = {}
    for (const key of REQUIRED_STAGING_KEYS) vars[key] = env[key] || ''
    assertStagingEnv(vars)
  } catch {
    refuse('Refusing before Firebase init: staging loader checks failed.')
  }

  if (env.__NEXT_PROCESSED_ENV !== '1') {
    refuse('Refusing before Firebase init: launch through npm run staging:manage-admin.')
  }
  return STAGING_PROJECT
}

/**
 * Removes inline service-account material and pins SDK project discovery to staging.
 * Affects only this process; the active Firebase CLI and gcloud projects are untouched.
 */
export function isolateCredentialEnv(env: EnvMap): void {
  delete env.FIREBASE_PRIVATE_KEY
  delete env.FIREBASE_CLIENT_EMAIL
  delete env.FIREBASE_CONFIG
  env.GCLOUD_PROJECT = STAGING_PROJECT
  env.GOOGLE_CLOUD_PROJECT = STAGING_PROJECT
  env.GOOGLE_CLOUD_QUOTA_PROJECT = STAGING_PROJECT
  env.METADATA_SERVER_DETECTION = 'none'
}

/** Checks the identity fields of the ADC document the SDK loaded, before any token request. */
export function assertStagingAdc(doc: unknown, nested = false): void {
  const bad = (why: string): never => refuse(`Refusing Application Default Credentials: ${why}.`)
  if (!isRecord(doc)) return bad('no local ADC file was found')
  if (doc.quota_project_id !== undefined && doc.quota_project_id !== STAGING_PROJECT) {
    bad('the ADC quota project is not writtenboard-staging')
  }
  if (doc.universe_domain !== undefined && doc.universe_domain !== 'googleapis.com') {
    bad('unexpected universe domain')
  }
  if (doc.type === 'authorized_user') {
    if (doc.project_id !== undefined && doc.project_id !== STAGING_PROJECT) bad('project is not writtenboard-staging')
    return
  }
  if (doc.type === 'service_account') {
    if (doc.project_id !== STAGING_PROJECT || !isStagingServiceAccount(doc.client_email)) {
      bad('service account does not belong to writtenboard-staging')
    }
    return
  }
  if (doc.type === 'impersonated_service_account' && !nested) {
    const url = typeof doc.service_account_impersonation_url === 'string' ? doc.service_account_impersonation_url : ''
    const match = /^https:\/\/iamcredentials\.googleapis\.com\/v1\/projects\/-\/serviceAccounts\/([^/:]+):generateAccessToken$/.exec(url)
    if (!match || !isStagingServiceAccount(match[1])) bad('impersonated account does not belong to writtenboard-staging')
    if (doc.delegates !== undefined && !(Array.isArray(doc.delegates) && doc.delegates.length === 0)) {
      bad('delegation chains are not supported')
    }
    assertStagingAdc(doc.source_credentials, true)
    return
  }
  bad('unsupported credential type')
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export type AuthAccount = {
  uid: string
  disabled: boolean
  claims: Claims
  /** Epoch milliseconds of tokensValidAfterTime, or null when unset. */
  tokensValidAfter: number | null
}

export type Profile = { uid: unknown; role: unknown }

export interface ReadAdapter {
  readonly projectId: string
  /** Resolves null when the account does not exist. */
  getAccount(uid: string): Promise<AuthAccount | null>
  getProfile(uid: string): Promise<Profile | null>
}

export interface AdminAdapter extends ReadAdapter {
  setClaims(uid: string, claims: Claims): Promise<void>
  revokeSessions(uid: string): Promise<void>
  /** Updates an existing profile only if its role still equals expectedRole. Never creates one. */
  setProfileRole(uid: string, expectedRole: unknown, role: ProfileRole): Promise<void>
  close(): Promise<void>
}

function readOnly(adapter: ReadAdapter): ReadAdapter {
  return {
    projectId: adapter.projectId,
    getAccount: (uid) => adapter.getAccount(uid),
    getProfile: (uid) => adapter.getProfile(uid),
  }
}

type SdkCredential = {
  getAccessToken(): Promise<{ access_token: string; expires_in: number }>
  googleAuth?: { getClient(): Promise<unknown>; jsonContent?: unknown }
}
type SdkApp = { name: string; options: { projectId?: string; credential?: unknown } }
type SdkDocRef = { get(): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }> }

/** The narrow slice of firebase-admin this utility uses, injectable for tests. */
export type AdminSdk = {
  getApps(): unknown[]
  applicationDefault(): SdkCredential
  initializeApp(options: { projectId: string; storageBucket: string; credential: SdkCredential }, name: string): SdkApp
  deleteApp(app: SdkApp): Promise<void>
  getAuth(app: SdkApp): {
    getUser(uid: string): Promise<{ uid: string; disabled: boolean; customClaims?: Claims; tokensValidAfterTime?: string }>
    setCustomUserClaims(uid: string, claims: Claims): Promise<void>
    revokeRefreshTokens(uid: string): Promise<void>
  }
  getFirestore(app: SdkApp): {
    collection(name: string): { doc(id: string): SdkDocRef }
    runTransaction<T>(fn: (tx: {
      get(ref: SdkDocRef): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>
      update(ref: SdkDocRef, data: Record<string, unknown>): unknown
    }) => Promise<T>): Promise<T>
  }
  serverTimestamp(): unknown
}

async function loadAdminSdk(): Promise<AdminSdk> {
  const app = await import('firebase-admin/app')
  const auth = await import('firebase-admin/auth')
  const firestore = await import('firebase-admin/firestore')
  return {
    getApps: app.getApps,
    applicationDefault: () => app.applicationDefault(),
    initializeApp: (options, name) => app.initializeApp(options, name),
    deleteApp: (instance) => app.deleteApp(instance as Parameters<typeof app.deleteApp>[0]),
    getAuth: (instance) => auth.getAuth(instance as Parameters<typeof auth.getAuth>[0]),
    getFirestore: (instance) => firestore.getFirestore(instance as Parameters<typeof firestore.getFirestore>[0]) as unknown as ReturnType<AdminSdk['getFirestore']>,
    serverTimestamp: () => firestore.FieldValue.serverTimestamp(),
  }
}

export async function createFirebaseAdapter(
  env: EnvMap,
  loadSdk: () => Promise<AdminSdk> = loadAdminSdk,
): Promise<AdminAdapter> {
  assertStagingAdminEnv(env)
  isolateCredentialEnv(env)

  let sdk: AdminSdk | undefined
  let app: SdkApp | undefined
  try {
    sdk = await loadSdk()
    if (sdk.getApps().length > 0) refuse('Refusing Firebase init: another Admin app already exists in this process.')

    const credential = sdk.applicationDefault()
    // Inspect identity before requesting a token. Missing internals fail closed.
    if (!credential.googleAuth) refuse('Refusing Application Default Credentials: identity could not be inspected.')
    await credential.googleAuth.getClient()
    assertStagingAdc(credential.googleAuth.jsonContent)
    const token = await credential.getAccessToken()
    if (!token || typeof token.access_token !== 'string' || !token.access_token) {
      refuse('Application Default Credentials did not return an access token.')
    }

    app = sdk.initializeApp(
      { projectId: STAGING_PROJECT, storageBucket: STAGING_BUCKET, credential },
      STAGING_ADMIN_APP_NAME,
    )
    if (app.name !== STAGING_ADMIN_APP_NAME || app.options.projectId !== STAGING_PROJECT || !app.options.credential) {
      refuse('Refusing Firebase init: the Admin app does not match the staging configuration.')
    }
    const auth = sdk.getAuth(app)
    const db = sdk.getFirestore(app)
    const loaded = sdk
    const instance = app
    const profileRef = (uid: string) => db.collection('profiles').doc(uid)

    return {
      projectId: STAGING_PROJECT,
      async getAccount(uid) {
        try {
          const user = await auth.getUser(uid)
          const validAfter = user.tokensValidAfterTime ? Date.parse(user.tokensValidAfterTime) : NaN
          return {
            uid: user.uid,
            disabled: user.disabled,
            claims: { ...(user.customClaims || {}) },
            tokensValidAfter: Number.isFinite(validAfter) ? validAfter : null,
          }
        } catch (err) {
          if (errorCode(err) === 'auth/user-not-found') return null
          throw err
        }
      },
      async getProfile(uid) {
        const snap = await profileRef(uid).get()
        if (!snap.exists) return null
        const data = snap.data() || {}
        return { uid: data.uid, role: data.role }
      },
      async setClaims(uid, claims) {
        await auth.setCustomUserClaims(uid, claims)
      },
      async revokeSessions(uid) {
        await auth.revokeRefreshTokens(uid)
      },
      async setProfileRole(uid, expectedRole, role) {
        const ref = profileRef(uid)
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref)
          if (!snap.exists) refuse('profile no longer exists')
          if (!isDeepStrictEqual(snap.data()?.role, expectedRole)) refuse('profile role changed concurrently')
          tx.update(ref, { role, updatedAt: loaded.serverTimestamp() })
        })
      },
      async close() {
        await loaded.deleteApp(instance)
      },
    }
  } catch (err) {
    if (sdk && app) await sdk.deleteApp(app).catch(() => undefined)
    if (err instanceof ManageAdminError) throw err
    refuse(`Firebase Admin initialization or ADC authentication failed (${errorCode(err)}). No fallback was attempted.`)
  }
}

// ---------------------------------------------------------------------------
// State and safe output
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function has(claims: Claims, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(claims, key)
}

/** Only short, code-shaped identifiers from SDK errors are ever printed. */
function errorCode(err: unknown): string {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  if (typeof code === 'number' && Number.isInteger(code)) return `code ${code}`
  if (typeof code === 'string' && /^[a-z][a-z0-9_-]*(\/[a-z0-9_-]+)?$/.test(code) && code.length <= 60) return code
  return 'details withheld'
}

function safeReason(err: unknown): string {
  return err instanceof ManageAdminError ? err.message : errorCode(err)
}

export function maskUid(uid: string): string {
  return uid.length >= 12 ? `${uid.slice(0, 3)}***${uid.slice(-3)}` : `${uid.slice(0, 1)}***`
}

function claimStatus(claims: Claims, key: 'admin' | 'moderator'): string {
  if (!has(claims, key)) return 'absent'
  if (claims[key] === true) return 'true'
  if (claims[key] === false) return 'false'
  return 'unexpected value'
}

function roleStatus(profile: Profile | null): string {
  if (!profile) return '(no profile)'
  if (profile.role === undefined || profile.role === null || profile.role === '') return '(unset)'
  return profile.role === 'user' || profile.role === 'moderator' || profile.role === 'admin'
    ? profile.role
    : '(unexpected)'
}

function sessionStatus(account: AuthAccount): string {
  return account.tokensValidAfter === null
    ? 'no revocation recorded'
    : `sessions before ${new Date(account.tokensValidAfter).toISOString()} are revoked`
}

function claimIsOff(claims: Claims, key: string): boolean {
  return !has(claims, key) || claims[key] === false
}

function hasUnexpectedStaffClaim(claims: Claims): boolean {
  return Object.keys(claims).some((key) => key !== 'admin' && key !== 'moderator'
    && /admin|moderat|staff|role|owner|super|root|operator|perm|scope|priv|access|manage/i.test(key))
}

export function roleFromClaims(claims: Claims): ProfileRole {
  if (claims.admin === true) return 'admin'
  return claims.moderator === true ? 'moderator' : 'user'
}

function consistency(account: AuthAccount, profile: Profile | null): string {
  const { claims } = account
  if (claimStatus(claims, 'admin') === 'unexpected value' || claimStatus(claims, 'moderator') === 'unexpected value'
    || hasUnexpectedStaffClaim(claims)) return 'unexpected staff claims'
  if (!profile) return 'profile missing'
  if (profile.uid !== account.uid) return 'profile uid mismatch'
  return profile.role === roleFromClaims(claims) ? 'consistent' : 'inconsistent (profile role does not match claims)'
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

type Plan = {
  kind: 'grant' | 'grant-recovery' | 'promote' | 'promote-recovery' | 'revoke' | 'revoke-recovery'
  account: AuthAccount
  /** undefined when the profile was deliberately not read before the security steps. */
  profile: Profile | null | undefined
  nextClaims: Claims
  nextRole: ProfileRole
}

/**
 * Explicit promotion of a consistent moderator account. It adds admin=true only;
 * moderator=true and every unrelated claim are kept.
 */
async function planModeratorPromotion(adapter: ReadAdapter, args: ManageAdminArgs, account: AuthAccount): Promise<Plan> {
  const { claims } = account
  if (account.disabled !== false) refuse('Refusing moderator promotion: the Auth account is disabled.')
  if (claims.moderator !== true) {
    refuse('Refusing moderator promotion: the account does not have moderator=true. Use a normal grant for a visitor account.')
  }
  if (hasUnexpectedStaffClaim(claims)) refuse('Refusing moderator promotion: the account has unexpected staff claims.')

  if (args.recover) {
    if (claims.admin !== true) {
      refuse('Nothing to recover: admin=true is not set. Run the promotion without --recover.')
    }
  } else if (claims.admin === true) {
    refuse('Refusing moderator promotion: admin=true is already set. To finish an interrupted promotion, rerun with --recover.')
  } else if (!claimIsOff(claims, 'admin')) {
    refuse('Refusing moderator promotion: the admin claim has an unexpected value.')
  }

  const profile = await adapter.getProfile(args.uid)
  if (!profile) refuse('Refusing moderator promotion: no profile exists.')
  if (profile.uid !== args.uid) refuse('Refusing moderator promotion: the profile uid does not match.')
  const allowed = args.recover ? ['moderator', 'admin'] : ['moderator']
  if (typeof profile.role !== 'string' || !allowed.includes(profile.role)) {
    refuse(`Refusing moderator promotion: profile role ${roleStatus(profile)} is inconsistent with this operation.`)
  }
  return {
    kind: args.recover ? 'promote-recovery' : 'promote',
    account,
    profile,
    nextClaims: args.recover ? { ...claims } : { ...claims, admin: true },
    nextRole: 'admin',
  }
}

async function requireAccount(adapter: ReadAdapter, uid: string): Promise<AuthAccount> {
  const account = await adapter.getAccount(uid)
  if (!account) refuse('No Auth account exists for that UID. This utility never creates accounts.')
  if (account.uid !== uid) refuse('Auth returned a different account than requested.')
  if (!isRecord(account.claims)) refuse('Custom claims have an unexpected shape.')
  return account
}

function withoutAdmin(claims: Claims): Claims {
  const next = { ...claims }
  delete next.admin
  return next
}

export async function planOperation(adapter: ReadAdapter, args: ManageAdminArgs, readProfile = true): Promise<Plan> {
  const account = await requireAccount(adapter, args.uid)
  const { claims } = account

  if (args.action === 'grant' && args.promoteModerator) return planModeratorPromotion(adapter, args, account)

  if (args.action === 'grant') {
    if (account.disabled !== false) refuse('Refusing grant: the Auth account is disabled.')
    if (claims.moderator === true) {
      refuse(claims.admin === true
        ? 'Refusing grant: the account also holds moderator=true, which this utility does not manage.'
        : 'Refusing grant: moderator-only accounts are protected. Use a dedicated visitor test account.')
    }
    if (!claimIsOff(claims, 'moderator') || hasUnexpectedStaffClaim(claims)) {
      refuse('Refusing grant: the account has unexpected staff claims.')
    }
    if (args.recover) {
      if (claims.admin !== true) refuse('Nothing to recover: admin=true is not set. Run grant without --recover.')
    } else if (claims.admin === true) {
      refuse('Refusing grant: admin=true is already set. To finish an interrupted grant, rerun with --recover.')
    } else if (!claimIsOff(claims, 'admin')) {
      refuse('Refusing grant: the admin claim has an unexpected value.')
    }

    const profile = await adapter.getProfile(args.uid)
    if (!profile) refuse('Refusing grant: no profile exists. Sign in once as the test account first.')
    if (profile.uid !== args.uid) refuse('Refusing grant: the profile uid does not match.')
    const allowed = args.recover ? ['user', 'admin'] : ['user']
    if (typeof profile.role !== 'string' || !allowed.includes(profile.role)) {
      refuse(`Refusing grant: profile role ${roleStatus(profile)} is inconsistent with this operation.`)
    }
    return {
      kind: args.recover ? 'grant-recovery' : 'grant',
      account,
      profile,
      nextClaims: args.recover ? { ...claims } : { ...claims, admin: true },
      nextRole: 'admin',
    }
  }

  if (args.action !== 'revoke') refuse('Only grant and revoke can be planned.')
  const nextClaims = withoutAdmin(claims)
  const nextRole = roleFromClaims(nextClaims)

  if (!args.recover) {
    if (claimIsOff(claims, 'admin')) {
      refuse(claims.moderator === true
        ? 'Refusing revoke: the account has no admin claim. Moderator-only accounts are protected. Use --recover only to finish an interrupted revoke.'
        : 'Refusing revoke: the account has no admin claim. To finish an interrupted revoke, rerun with --recover.')
    }
    const profile = readProfile ? await adapter.getProfile(args.uid).catch(() => undefined) : undefined
    return { kind: 'revoke', account, profile, nextClaims, nextRole }
  }

  if (!claimIsOff(claims, 'admin')) refuse('The admin claim is still present. Run revoke without --recover.')
  if (hasUnexpectedStaffClaim(claims) || (!claimIsOff(claims, 'moderator') && claims.moderator !== true)) {
    refuse('Refusing revoke recovery: the account has unexpected staff claims.')
  }
  if (claims.moderator === true) {
    // Only a leftover admin profile role shows that this was an interrupted revoke.
    const profile = await adapter.getProfile(args.uid).catch(() => null)
    if (!profile || profile.role !== 'admin' || (profile.uid !== undefined && profile.uid !== args.uid)) {
      refuse('Refusing revoke recovery: moderator-only accounts are protected.')
    }
    return { kind: 'revoke-recovery', account, profile, nextClaims: { ...claims }, nextRole }
  }
  const profile = readProfile ? await adapter.getProfile(args.uid).catch(() => undefined) : undefined
  return { kind: 'revoke-recovery', account, profile, nextClaims: { ...claims }, nextRole }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

type StepStatus = 'ok' | 'skipped' | 'failed' | 'not attempted'
type Step = { name: string; status: StepStatus; detail?: string }

class Ledger {
  readonly steps: Step[]
  constructor(names: string[]) {
    this.steps = names.map((name) => ({ name, status: 'not attempted' }))
  }
  private set(name: string, status: StepStatus, detail?: string) {
    const step = this.steps.find((s) => s.name === name)!
    step.status = status
    step.detail = detail
  }
  skip(name: string, detail: string) {
    this.set(name, 'skipped', detail)
  }
  async run(name: string, fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn()
      this.set(name, 'ok')
      return true
    } catch (err) {
      this.set(name, 'failed', safeReason(err))
      return false
    }
  }
  get complete() {
    return this.steps.every((s) => s.status === 'ok' || s.status === 'skipped')
  }
}

const STEP_CLAIMS = 'write claims'
const STEP_VERIFY = 'verify claims'
const STEP_SESSIONS = 'revoke sessions'
const STEP_PROFILE = 'sync profile role'
const STEP_FINAL = 'verify final state'

async function execute(adapter: AdminAdapter, plan: Plan, now: () => number) {
  const uid = plan.account.uid
  const isGrant = plan.kind === 'grant' || plan.kind === 'grant-recovery'
    || plan.kind === 'promote' || plan.kind === 'promote-recovery'
  const ledger = new Ledger(isGrant
    ? [STEP_CLAIMS, STEP_VERIFY, STEP_PROFILE, STEP_SESSIONS, STEP_FINAL]
    : [STEP_CLAIMS, STEP_VERIFY, STEP_SESSIONS, STEP_PROFILE, STEP_FINAL])

  let claimsWritten = true
  if (plan.kind === 'grant' || plan.kind === 'promote' || plan.kind === 'revoke') {
    claimsWritten = await ledger.run(STEP_CLAIMS, () => adapter.setClaims(uid, { ...plan.nextClaims }))
  } else {
    ledger.skip(STEP_CLAIMS, 'claims already in the target state')
  }

  const assertClaims = (account: AuthAccount) => {
    if (!isDeepStrictEqual(account.claims, plan.nextClaims)) refuse('claims read back do not match the expected claims')
  }

  let claimsVerified = false
  if (claimsWritten) {
    claimsVerified = await ledger.run(STEP_VERIFY, async () => assertClaims(await requireAccount(adapter, uid)))
  }

  let revokedFloor: number | null = null
  const revokeSessions = () => ledger.run(STEP_SESSIONS, async () => {
    const floor = Math.floor(now() / 1000) * 1000
    await adapter.revokeSessions(uid)
    revokedFloor = Math.max(floor, plan.account.tokensValidAfter ?? 0)
  })

  const syncProfile = () => ledger.run(STEP_PROFILE, async () => {
    const profile = await adapter.getProfile(uid)
    if (!profile) refuse('no profile exists and none will be created')
    if (isGrant) {
      if (profile.uid !== uid) refuse('profile uid does not match')
      const promotion = plan.kind === 'promote' || plan.kind === 'promote-recovery'
      const acceptable = [promotion ? 'moderator' : 'user']
      if (plan.kind === 'grant-recovery' || plan.kind === 'promote-recovery') acceptable.push('admin')
      if (typeof profile.role !== 'string' || !acceptable.includes(profile.role)) {
        refuse('profile role changed concurrently')
      }
    } else if (profile.uid !== undefined && profile.uid !== uid) {
      refuse('profile uid does not match')
    }
    // Re-check claims so the role follows what Auth currently holds.
    const current = await requireAccount(adapter, uid)
    assertClaims(current)
    const role = roleFromClaims(current.claims)
    if (profile.role === role) return
    await adapter.setProfileRole(uid, profile.role, role)
  })

  if (isGrant) {
    if (claimsVerified) {
      // A failed profile update must not leave older sessions usable.
      await syncProfile()
      await revokeSessions()
    } else if (claimsWritten) {
      await revokeSessions()
    }
  } else {
    // Sessions are revoked even if claim removal could not be confirmed.
    // If that fails, the stale profile role is left as evidence for a recovery run.
    const sessionsDone = await revokeSessions()
    if (claimsVerified && sessionsDone) await syncProfile()
  }

  let finalAccount: AuthAccount | null = null
  let finalProfile: Profile | null | undefined
  if (isGrant && !claimsVerified) {
    finalAccount = await requireAccount(adapter, uid).catch(() => null)
  } else {
    await ledger.run(STEP_FINAL, async () => {
      const account = await requireAccount(adapter, uid)
      finalAccount = account
      const profile = await adapter.getProfile(uid)
      finalProfile = profile
      assertClaims(account)
      if (revokedFloor === null) refuse('sessions were not revoked')
      if (account.tokensValidAfter === null || account.tokensValidAfter < revokedFloor) {
        refuse('session revocation is not reflected on the account')
      }
      if (!profile || profile.role !== plan.nextRole) refuse('profile role is not in the expected state')
      if (isGrant && account.disabled !== false) refuse('the account was disabled during the grant')
    })
  }

  return { ledger, sessionsRevoked: revokedFloor !== null, finalAccount, finalProfile }
}

// ---------------------------------------------------------------------------
// Command runner
// ---------------------------------------------------------------------------

export type Deps = {
  env: EnvMap
  createAdapter: (env: EnvMap) => Promise<AdminAdapter>
  /** Present only when an interactive terminal is attached. */
  prompt?: (question: string) => Promise<string>
  out: (line: string) => void
  err: (line: string) => void
  now?: () => number
}

function printState(out: Deps['out'], account: AuthAccount, profile: Profile | null | undefined) {
  out(`account:    ${account.disabled === false ? 'enabled' : 'disabled'}`)
  out(`admin:      ${claimStatus(account.claims, 'admin')}`)
  out(`moderator:  ${claimStatus(account.claims, 'moderator')}`)
  out(`profile:    ${profile === undefined ? '(not read)' : roleStatus(profile)}`)
  out(`sessions:   ${sessionStatus(account)}`)
}

function samePlan(a: Plan, b: Plan): boolean {
  return a.kind === b.kind
    && a.account.disabled === b.account.disabled
    && isDeepStrictEqual(a.account.claims, b.account.claims)
    && (a.profile === undefined || isDeepStrictEqual(a.profile, b.profile))
}

export async function runManageAdmin(argv: string[], deps: Deps): Promise<number> {
  if (argv.length === 1 && argv[0] === '--help') {
    deps.out(USAGE)
    return EXIT_OK
  }

  let adapter: AdminAdapter | undefined
  try {
    const args = parseManageAdminArgs(argv)
    const projectId = assertStagingAdminEnv(deps.env)
    if (args.apply && !args.yes && !deps.prompt) {
      refuse('--apply requires --yes when no interactive terminal is available.')
    }

    isolateCredentialEnv(deps.env)
    try {
      adapter = await deps.createAdapter(deps.env)
    } catch (err) {
      if (err instanceof ManageAdminError) throw err
      refuse(`Firebase Admin initialization failed (${errorCode(err)}). No fallback was attempted.`)
    }
    if (adapter.projectId !== STAGING_PROJECT) refuse('The Firebase adapter is not bound to writtenboard-staging.')
    const reader = readOnly(adapter)

    const mode = args.action === 'inspect' ? 'read-only' : args.apply ? 'APPLY' : 'DRY-RUN'
    deps.out(`project:    ${projectId}`)
    deps.out(`action:     ${args.action}${args.promoteModerator ? ' (moderator promotion)' : ''}${args.recover ? ' (recovery)' : ''}`)
    deps.out(`mode:       ${mode}`)
    deps.out(`uid:        ${maskUid(args.uid)}`)

    if (args.action === 'inspect') {
      const account = await requireAccount(reader, args.uid)
      const profile = await reader.getProfile(args.uid)
      printState(deps.out, account, profile)
      deps.out(`state:      ${consistency(account, profile)}`)
      return EXIT_OK
    }

    // A live revoke does not wait on Firestore before removing the claim and revoking sessions.
    const readProfile = !(args.action === 'revoke' && args.apply)
    const plan = await planOperation(reader, args, readProfile)
    printState(deps.out, plan.account, plan.profile)
    deps.out(`planned:    admin=${claimStatus(plan.nextClaims, 'admin')}, moderator=${claimStatus(plan.nextClaims, 'moderator')}, profile=${plan.nextRole}, revoke sessions`)

    if (!args.apply) {
      deps.out('Dry run complete. No changes were made.')
      return EXIT_OK
    }

    if (!args.yes) {
      const answer = await deps.prompt!(`Type YES to ${plan.kind} for ${maskUid(args.uid)} on ${projectId}: `)
      if (answer !== 'YES') refuse('Aborted: confirmation was not YES. No changes were made.')
    }

    // Narrow the race window: act only on the state that was just reviewed.
    const fresh = await planOperation(reader, args, readProfile)
    if (!samePlan(plan, fresh)) refuse('Aborted: account state changed before applying. No changes were made.')

    const result = await execute(adapter, fresh, deps.now ?? Date.now)
    for (const step of result.ledger.steps) {
      deps.out(`  [${step.status}] ${step.name}${step.detail ? `: ${step.detail}` : ''}`)
    }
    deps.out(`session revocation: ${result.sessionsRevoked ? 'revoked' : 'NOT revoked'}`)
    if (result.finalAccount) printState(deps.out, result.finalAccount, result.finalProfile)

    if (!result.ledger.complete) {
      deps.err(`INCOMPLETE: ${plan.kind} did not finish. Completed steps were kept and nothing was rolled back.`)
      deps.err(`Run --action inspect, then retry --action ${args.action} with --apply --confirm-uid <UID> --yes.`)
      const keepFlag = args.promoteModerator ? ' Keep --promote-moderator.' : ''
      deps.err(args.action === 'grant'
        ? `Add --recover if admin is true. Omit --recover if admin is still absent.${keepFlag}`
        : 'Add --recover if admin is absent. Omit --recover if admin is still present.')
      return EXIT_INCOMPLETE
    }

    deps.out(`SUCCESS: ${plan.kind} verified. The account must sign in again.`)
    return EXIT_OK
  } catch (err) {
    deps.err(err instanceof ManageAdminError ? err.message : `Operation failed before any change (${errorCode(err)}).`)
    return EXIT_REFUSED
  } finally {
    if (adapter) await adapter.close().catch(() => undefined)
  }
}

function promptTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((resolve) => {
    rl.once('close', () => resolve(''))
    rl.once('SIGINT', () => rl.close())
    rl.question(question, (answer) => {
      resolve(answer)
      rl.close()
    })
  })
}

if (/^staging-manage-admin\.[cm]?[jt]s$/.test(basename(process.argv[1] || ''))) {
  runManageAdmin(process.argv.slice(2), {
    env: process.env,
    createAdapter: (env) => createFirebaseAdapter(env),
    prompt: process.stdin.isTTY && process.stdout.isTTY ? promptTerminal : undefined,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  }).then(
    (code) => { process.exitCode = code },
    () => {
      console.error('Unexpected failure.')
      process.exitCode = EXIT_REFUSED
    },
  )
}
