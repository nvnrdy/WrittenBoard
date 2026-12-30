import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assertStagingAdc,
  assertStagingAdminEnv,
  createFirebaseAdapter,
  EXIT_INCOMPLETE,
  EXIT_OK,
  EXIT_REFUSED,
  maskUid,
  parseManageAdminArgs,
  runManageAdmin,
  STAGING_ADMIN_APP_NAME,
  type AdminAdapter,
  type AdminSdk,
  type AuthAccount,
  type Claims,
  type Deps,
  type EnvMap,
  type Profile,
} from '../scripts/staging-manage-admin'
import { parseEnvFile, prepareStagingProcessEnv } from '../scripts/with-staging-env'
import { assertBootstrapMayStart } from '../lib/ops/safeguards'

// Any accidental import of the real SDK fails the suite.
vi.mock('firebase-admin/app', () => { throw new Error('live firebase-admin is forbidden in tests') })
vi.mock('firebase-admin/auth', () => { throw new Error('live firebase-admin is forbidden in tests') })
vi.mock('firebase-admin/firestore', () => { throw new Error('live firebase-admin is forbidden in tests') })

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')
const UID = 'AbCdEfGh12345678IjKlMnOpQrSt'
const OTHER = 'ZyXwVuTs87654321NmLkJiHgFeDc'
const NOW = 1_800_000_000_500
const SECRET = 'person@example.com ya29.SECRET-TOKEN'
const SA = 'firebase-adminsdk-test@writtenboard-staging.iam.gserviceaccount.com'
const PROD_SA = 'firebase-adminsdk-test@writtenboard.iam.gserviceaccount.com'

function stagingEnv(overrides: EnvMap = {}): EnvMap {
  const vars = parseEnvFile(read('.env.staging.example'))
  vars.NEXT_PUBLIC_FIREBASE_API_KEY = 'fake-public-key'
  return { ...prepareStagingProcessEnv({ NODE_ENV: 'test' }, vars), ...overrides }
}

const cmd = (action: string, ...extra: string[]) => ['--action', action, '--uid', UID, ...extra]
const live = (action: string, ...extra: string[]) => cmd(action, ...extra, '--apply', '--confirm-uid', UID, '--yes')

type Op = 'getAccount' | 'getProfile' | 'setClaims' | 'revokeSessions' | 'setProfileRole'

function harness(init: { claims?: Claims; role?: unknown; disabled?: boolean; noProfile?: boolean; noAccount?: boolean } = {}) {
  const state = {
    account: init.noAccount ? null : {
      uid: UID,
      disabled: init.disabled ?? false,
      claims: structuredClone(init.claims ?? {}),
      tokensValidAfter: null,
    } as AuthAccount | null,
    profile: init.noProfile ? null : { uid: UID, role: 'role' in init ? init.role : 'user' } as Profile | null,
  }
  const calls: Op[] = []
  const failing = new Set<Op>()
  const enter = (op: Op) => {
    calls.push(op)
    if (failing.has(op)) throw Object.assign(new Error(SECRET), { code: 'auth/internal-error' })
  }
  const adapter: AdminAdapter = {
    projectId: 'writtenboard-staging',
    async getAccount() { enter('getAccount'); return structuredClone(state.account) },
    async getProfile() { enter('getProfile'); return structuredClone(state.profile) },
    async setClaims(_uid, claims) { enter('setClaims'); state.account!.claims = structuredClone(claims) },
    async revokeSessions() { enter('revokeSessions'); state.account!.tokensValidAfter = Math.floor(NOW / 1000) * 1000 },
    async setProfileRole(_uid, expected, role) {
      enter('setProfileRole')
      if (state.profile!.role !== expected) throw new Error('changed')
      state.profile!.role = role
    },
    close: vi.fn(async () => undefined),
  }
  const createAdapter = vi.fn(async () => adapter)
  const lines: string[] = []
  const run = (argv: string[], extra: Partial<Deps> = {}) => runManageAdmin(argv, {
    env: stagingEnv(),
    createAdapter,
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    now: () => NOW,
    ...extra,
  })
  const writes = () => calls.filter((c) => !c.startsWith('get'))
  return { state, calls, failing, adapter, createAdapter, run, writes, output: () => lines.join('\n') }
}

const adminState = { claims: { admin: true }, role: 'admin' }
const modState = { claims: { moderator: true }, role: 'moderator' }

describe('project isolation', () => {
  it('accepts the environment produced by the staging loader', () => {
    expect(assertStagingAdminEnv(stagingEnv())).toBe('writtenboard-staging')
    expect(assertStagingAdminEnv(stagingEnv({ GCLOUD_PROJECT: 'writtenboard-staging' }))).toBe('writtenboard-staging')
  })

  const rejected: Array<[string, EnvMap, RegExp]> = [
    ['production', { FIREBASE_PROJECT_ID: 'writtenboard', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard' }, /production/],
    ['production casing', { FIREBASE_PROJECT_ID: 'WrittenBoard' }, /production/],
    ['demo', { FIREBASE_PROJECT_ID: 'demo-writtenboard', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard' }, /demo/],
    ['other demo', { FIREBASE_PROJECT_ID: 'demo-other' }, /demo/],
    ['other project', { FIREBASE_PROJECT_ID: 'some-project' }, /exactly writtenboard-staging/],
    ['whitespace', { FIREBASE_PROJECT_ID: ' writtenboard-staging' }, /exactly/],
    ['missing admin project', { FIREBASE_PROJECT_ID: undefined }, /FIREBASE_PROJECT_ID is missing/],
    ['conflicting public project', { NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard' }, /NEXT_PUBLIC_FIREBASE_PROJECT_ID/],
    ['GCLOUD_PROJECT', { GCLOUD_PROJECT: 'writtenboard' }, /GCLOUD_PROJECT/],
    ['GOOGLE_CLOUD_PROJECT', { GCLOUD_PROJECT: 'writtenboard-staging', GOOGLE_CLOUD_PROJECT: 'writtenboard' }, /GOOGLE_CLOUD_PROJECT/],
    ['quota project', { GOOGLE_CLOUD_QUOTA_PROJECT: 'writtenboard' }, /GOOGLE_CLOUD_QUOTA_PROJECT/],
    ['gcloud project', { CLOUDSDK_CORE_PROJECT: 'writtenboard' }, /CLOUDSDK_CORE_PROJECT/],
    ['lowercase alias', { gcloud_project: 'writtenboard' }, /uppercase/],
    ['FIREBASE_CONFIG project', { FIREBASE_CONFIG: '{"projectId":"writtenboard"}' }, /production/],
    ['FIREBASE_CONFIG path', { FIREBASE_CONFIG: '/tmp/config.json' }, /FIREBASE_CONFIG/],
    ['FIREBASE_CONFIG extra', { FIREBASE_CONFIG: '{"projectId":"writtenboard-staging","databaseURL":"x"}' }, /FIREBASE_CONFIG/],
    ['missing marker', { WRITTENBOARD_ENV: undefined }, /WRITTENBOARD_ENV/],
    ['wrong marker', { WRITTENBOARD_ENV: 'Staging' }, /WRITTENBOARD_ENV/],
    ['production bucket', { FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app' }, /FIREBASE_STORAGE_BUCKET/],
    ['public bucket', { NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.appspot.com' }, /STORAGE_BUCKET/],
    ['missing bucket', { FIREBASE_STORAGE_BUCKET: '' }, /FIREBASE_STORAGE_BUCKET/],
    ['auth domain', { NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'writtenboard.firebaseapp.com' }, /AUTH_DOMAIN/],
    ['app id', { NEXT_PUBLIC_FIREBASE_APP_ID: '1:1:web:x' }, /APP_ID/],
    ['sender id', { NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: '123' }, /MESSAGING_SENDER_ID/],
    ['unknown firebase key', { FIREBASE_DATABASE_URL: 'https://x' }, /unrecognized/],
    ['firestore emulator', { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, /emulator/],
    ['auth emulator', { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }, /emulator/],
    ['storage emulator', { STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199' }, /emulator/],
    ['public emulator', { NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR: 'demo-loopback' }, /emulator/],
    ['production confirm', { WRITTENBOARD_CONFIRM_PRODUCTION: 'bootstrap' }, /WRITTENBOARD_CONFIRM_PRODUCTION/],
    ['bootstrap uid', { FIREBASE_BOOTSTRAP_ADMIN_UID: UID }, /FIREBASE_BOOTSTRAP_ADMIN_UID/],
    ['hosted runtime', { WRITTENBOARD_RUNTIME: 'app-hosting' }, /WRITTENBOARD_RUNTIME/],
    ['production inline creds', { FIREBASE_CLIENT_EMAIL: PROD_SA, FIREBASE_PRIVATE_KEY: 'k' }, /FIREBASE_CLIENT_EMAIL/],
    ['orphan inline key', { FIREBASE_PRIVATE_KEY: 'k' }, /FIREBASE_PRIVATE_KEY/],
    ['production adc path', { GOOGLE_APPLICATION_CREDENTIALS: '/keys/writtenboard-adminsdk.json' }, /GOOGLE_APPLICATION_CREDENTIALS/],
    ['gcloud override', { CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: '/k.json' }, /CLOUDSDK_AUTH/],
    ['metadata override', { GCE_METADATA_HOST: 'evil' }, /GCE_METADATA_HOST/],
    ['loader checks', { NEXT_PUBLIC_FIREBASE_API_KEY: '' }, /loader checks/],
    ['outside loader', { __NEXT_PROCESSED_ENV: undefined }, /staging:manage-admin/],
  ]

  it.each(rejected)('rejects %s before Admin initialization', async (_name, overrides, message) => {
    const h = harness()
    expect(await h.run(live('grant'), { env: stagingEnv(overrides) })).toBe(EXIT_REFUSED)
    expect(h.output()).toMatch(message)
    expect(h.createAdapter).not.toHaveBeenCalled()

    const loadSdk = vi.fn()
    await expect(createFirebaseAdapter(stagingEnv(overrides), loadSdk)).rejects.toThrow(message)
    expect(loadSdk).not.toHaveBeenCalled()
  })

  describe('CLOUDSDK_CONFIG', () => {
    const vars = () => ({ ...parseEnvFile(read('.env.staging.example')), NEXT_PUBLIC_FIREBASE_API_KEY: 'fake-public-key' })
    const secretPath = '/home/operator/private-gcloud-config'

    it.each([
      ['inherited from the parent', () => prepareStagingProcessEnv({ NODE_ENV: 'test', CLOUDSDK_CONFIG: secretPath }, vars())],
      ['set in the staging file', () => prepareStagingProcessEnv({ NODE_ENV: 'test' }, { ...vars(), CLOUDSDK_CONFIG: secretPath })],
      ['whitespace only', () => stagingEnv({ CLOUDSDK_CONFIG: ' ' })],
      ['lowercase name', () => stagingEnv({ cloudsdk_config: secretPath })],
    ])('is rejected before SDK or credential access when %s', async (_label, makeEnv) => {
      const env: EnvMap = { ...makeEnv() }
      const before = { ...env }
      const f = fakeSdk()
      const loadSdk = vi.fn(f.load)
      const h = harness()

      expect(await h.run(live('grant'), { env })).toBe(EXIT_REFUSED)
      expect(h.createAdapter).not.toHaveBeenCalled()
      expect(await h.run(cmd('inspect'), { env, createAdapter: (e) => createFirebaseAdapter(e, loadSdk) })).toBe(EXIT_REFUSED)
      await expect(createFirebaseAdapter(env, loadSdk)).rejects.toThrow(/CLOUDSDK_CONFIG must be unset/)

      expect(loadSdk).not.toHaveBeenCalled()
      expect(f.sdk.applicationDefault).not.toHaveBeenCalled()
      expect(f.credential.googleAuth.getClient).not.toHaveBeenCalled()
      expect(f.credential.getAccessToken).not.toHaveBeenCalled()
      expect(f.sdk.initializeApp).not.toHaveBeenCalled()
      expect(h.output()).toMatch(/CLOUDSDK_CONFIG must be unset/)
      expect(h.output()).not.toContain('private-gcloud-config')
      expect(env).toEqual(before)
    })

    it('accepts the default configuration and an empty value', async () => {
      for (const extra of [{}, { CLOUDSDK_CONFIG: '' }] as EnvMap[]) {
        const env: EnvMap = { ...prepareStagingProcessEnv({ NODE_ENV: 'test', ...extra }, vars()) }
        const f = fakeSdk()
        const adapter = await createFirebaseAdapter(env, f.load)
        expect(adapter.projectId).toBe('writtenboard-staging')
        expect(f.sdk.initializeApp).toHaveBeenCalledTimes(1)
      }
    })
  })
})

function fakeSdk(doc: unknown = { type: 'authorized_user', quota_project_id: 'writtenboard-staging' }) {
  const store: { doc: Record<string, unknown> | null } = { doc: { uid: UID, role: 'user', email: 'x@example.com' } }
  const snap = () => ({ exists: store.doc !== null, data: () => store.doc ?? undefined })
  const credential = {
    getAccessToken: vi.fn(async () => ({ access_token: 'fake', expires_in: 3600 })),
    googleAuth: { getClient: vi.fn(async () => ({})), jsonContent: doc },
  }
  const auth = {
    getUser: vi.fn(async (uid: string) => ({ uid, disabled: false, customClaims: { admin: true }, tokensValidAfterTime: new Date(NOW).toUTCString() })),
    setCustomUserClaims: vi.fn(async () => undefined),
    revokeRefreshTokens: vi.fn(async () => undefined),
  }
  const update = vi.fn()
  const sdk = {
    getApps: vi.fn(() => [] as unknown[]),
    applicationDefault: vi.fn(() => credential),
    initializeApp: vi.fn((options: Parameters<AdminSdk['initializeApp']>[0], name: string) => ({ name, options })),
    deleteApp: vi.fn(async () => undefined),
    getAuth: vi.fn(() => auth),
    getFirestore: vi.fn(() => ({
      collection: () => ({ doc: () => ({ get: async () => snap() }) }),
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ get: async () => snap(), update }),
    })),
    serverTimestamp: () => 'ts',
  }
  return { sdk, load: async () => sdk as unknown as AdminSdk, credential, auth, store, update }
}

describe('credential isolation', () => {
  it('drops inline credentials and creates a dedicated ADC app pinned to staging', async () => {
    const f = fakeSdk()
    const env = stagingEnv({ FIREBASE_CLIENT_EMAIL: SA, FIREBASE_PRIVATE_KEY: 'fake-key' })
    const adapter = await createFirebaseAdapter(env, f.load)
    expect(env.FIREBASE_PRIVATE_KEY).toBeUndefined()
    expect(env.FIREBASE_CLIENT_EMAIL).toBeUndefined()
    expect(env.GOOGLE_CLOUD_QUOTA_PROJECT).toBe('writtenboard-staging')
    expect(env.GOOGLE_CLOUD_PROJECT).toBe('writtenboard-staging')
    expect(f.sdk.initializeApp).toHaveBeenCalledWith(
      { projectId: 'writtenboard-staging', storageBucket: 'writtenboard-staging.firebasestorage.app', credential: f.credential },
      STAGING_ADMIN_APP_NAME,
    )
    expect(await adapter.getAccount(UID)).toEqual({ uid: UID, disabled: false, claims: { admin: true }, tokensValidAfter: 1_800_000_000_000 })
    expect(await adapter.getProfile(UID)).toEqual({ uid: UID, role: 'user' })
    await adapter.setProfileRole(UID, 'user', 'admin')
    expect(f.update).toHaveBeenCalledWith(expect.anything(), { role: 'admin', updatedAt: 'ts' })
    await expect(adapter.setProfileRole(UID, 'admin', 'user')).rejects.toThrow(/concurrently/)
    f.store.doc = null
    expect(await adapter.getProfile(UID)).toBeNull()
    await expect(adapter.setProfileRole(UID, 'user', 'admin')).rejects.toThrow(/no longer exists/)
    f.auth.getUser.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'auth/user-not-found' }))
    expect(await adapter.getAccount(UID)).toBeNull()
    await adapter.close()
    expect(f.sdk.deleteApp).toHaveBeenCalled()
  })

  it('fails closed on ADC and initialization errors without leaking details', async () => {
    const breakers: Array<(f: ReturnType<typeof fakeSdk>) => void> = [
      (f) => f.credential.googleAuth.getClient.mockRejectedValue(new Error(SECRET)),
      (f) => f.credential.getAccessToken.mockRejectedValue(new Error(SECRET)),
      (f) => f.credential.getAccessToken.mockResolvedValue({ access_token: '', expires_in: 0 }),
      (f) => f.sdk.applicationDefault.mockImplementation(() => { throw new Error(SECRET) }),
      (f) => f.sdk.initializeApp.mockImplementation(() => { throw new Error(SECRET) }),
      (f) => f.sdk.getApps.mockReturnValue([{}]),
    ]
    for (const brk of breakers) {
      const f = fakeSdk()
      brk(f)
      const h = harness()
      expect(await h.run(live('grant'), { createAdapter: (env) => createFirebaseAdapter(env, f.load) })).toBe(EXIT_REFUSED)
      expect(h.output()).not.toContain('SECRET')
      expect(f.sdk.getAuth).not.toHaveBeenCalled()
      expect(f.sdk.initializeApp.mock.calls.length).toBeLessThanOrEqual(1)
    }
  })

  it('cleans up when the created app is wrong or a service fails', async () => {
    const f = fakeSdk()
    f.sdk.initializeApp.mockImplementation((options, name) => ({ name, options: { ...options, projectId: 'writtenboard' } }))
    await expect(createFirebaseAdapter(stagingEnv(), f.load)).rejects.toThrow(/does not match/)
    expect(f.sdk.deleteApp).toHaveBeenCalled()
  })

  it('rejects production ADC before requesting a token', async () => {
    const f = fakeSdk({ type: 'service_account', project_id: 'writtenboard', client_email: PROD_SA })
    await expect(createFirebaseAdapter(stagingEnv(), f.load)).rejects.toThrow(/service account/)
    expect(f.credential.getAccessToken).not.toHaveBeenCalled()
    expect(f.sdk.initializeApp).not.toHaveBeenCalled()
  })

  it('accepts only staging-compatible ADC identities', () => {
    const imp = (sa: string, source: unknown = { type: 'authorized_user' }) => ({
      type: 'impersonated_service_account',
      source_credentials: source,
      service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${sa}:generateAccessToken`,
    })
    expect(() => assertStagingAdc({ type: 'authorized_user' })).not.toThrow()
    expect(() => assertStagingAdc({ type: 'service_account', project_id: 'writtenboard-staging', client_email: SA })).not.toThrow()
    expect(() => assertStagingAdc(imp(SA))).not.toThrow()
    for (const doc of [
      undefined,
      { type: 'authorized_user', quota_project_id: 'writtenboard' },
      { type: 'service_account', project_id: 'writtenboard-staging', client_email: PROD_SA },
      { type: 'external_account' },
      imp(PROD_SA),
      imp(SA, { type: 'service_account', project_id: 'writtenboard', client_email: PROD_SA }),
    ]) expect(() => assertStagingAdc(doc)).toThrow(/Application Default Credentials/)
  })

  it('refuses an adapter bound to another project', async () => {
    const h = harness()
    const code = await h.run(live('grant'), { createAdapter: async () => ({ ...h.adapter, projectId: 'writtenboard' }) })
    expect(code).toBe(EXIT_REFUSED)
    expect(h.calls).toEqual([])
  })
})

describe('arguments', () => {
  it('parses the documented forms', () => {
    expect(parseManageAdminArgs(cmd('inspect'))).toMatchObject({ action: 'inspect', uid: UID, apply: false })
    expect(parseManageAdminArgs([`--action=grant`, `--uid=${UID}`, '--dry-run']).apply).toBe(false)
    expect(parseManageAdminArgs(live('revoke', '--recover'))).toMatchObject({ apply: true, yes: true, recover: true, confirmUid: UID })
  })

  const bad: string[][] = [
    [],
    ['--uid', UID],
    ['--action', 'grant'],
    ['--action', 'grant', '--uid'],
    ['--action', 'grant', '--uid', '--apply'],
    cmd('delete'),
    cmd('GRANT'),
    cmd('grant', '--force'),
    cmd('grant', '-y'),
    cmd('grant', '--uid', OTHER),
    cmd('grant', `--uid=${UID}`),
    cmd('grant', '--action', 'revoke'),
    live('grant', '--yes'),
    cmd('grant', '--apply', '--dry-run', '--confirm-uid', UID),
    cmd('grant', '--apply=true'),
    cmd('grant', '--yes'),
    cmd('grant', '--confirm-uid', UID),
    cmd('grant', '--apply', '--yes'),
    cmd('grant', '--apply', '--confirm-uid', OTHER, '--yes'),
    cmd('grant', '--apply', '--confirm-uid', UID.toLowerCase(), '--yes'),
    live('inspect'),
    cmd('inspect', '--recover'),
    cmd('grant', OTHER),
    cmd('grant', '--email', 'a@example.com'),
    cmd('grant', '--uids', `${UID},${OTHER}`),
    cmd('grant', '--all'),
    cmd('grant', '--create'),
    ...['short', 'a@example.com', `${UID},${OTHER}`, `${UID} ${OTHER}`, '*', 'everyone', 'abc/def123', ' abc12345', 'abc123&calc', 'a'.repeat(129)]
      .map((uid) => ['--action', 'grant', '--uid', uid]),
  ]

  it.each(bad.map((argv) => [argv.join(' ') || '(empty)', argv] as const))('rejects %s', async (_label, argv) => {
    const h = harness()
    expect(await h.run(argv)).toBe(EXIT_REFUSED)
    expect(h.createAdapter).not.toHaveBeenCalled()
    expect(h.output()).not.toContain(UID)
    expect(h.output()).not.toContain('example.com')
  })
})

describe('write protection', () => {
  it('inspect and dry runs never write', async () => {
    for (const [init, argv] of [
      [{}, cmd('inspect')],
      [{}, cmd('grant')],
      [{}, cmd('grant', '--dry-run')],
      [adminState, cmd('revoke')],
      [adminState, cmd('grant', '--recover')],
      [{}, cmd('revoke', '--recover')],
    ] as Array<[Parameters<typeof harness>[0], string[]]>) {
      const h = harness(init)
      expect(await h.run(argv)).toBe(EXIT_OK)
      expect(h.writes()).toEqual([])
      expect(h.adapter.close).toHaveBeenCalled()
    }
  })

  it('ignores environment variables that try to authorize writes', async () => {
    const env = () => stagingEnv({
      WRITTENBOARD_CONFIRM_STAGING_ADMIN: 'YES',
      WRITTENBOARD_CONFIRM_STAGING_MODERATOR: 'YES',
      WRITTENBOARD_APPLY: '1',
      CI: 'true',
      npm_config_yes: 'true',
      npm_config_apply: 'true',
    })
    const h = harness()
    expect(await h.run(cmd('grant'), { env: env() })).toBe(EXIT_OK)
    expect(await h.run(cmd('grant', '--apply'), { env: env() })).toBe(EXIT_REFUSED)
    expect(await h.run(cmd('grant', '--apply', '--confirm-uid', UID), { env: env() })).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it('requires an exact interactive YES when --yes is omitted', async () => {
    const argv = cmd('grant', '--apply', '--confirm-uid', UID)
    for (const answer of ['', 'yes', 'y', 'NO']) {
      const h = harness()
      expect(await h.run(argv, { prompt: async () => answer })).toBe(EXIT_REFUSED)
      expect(h.writes()).toEqual([])
    }
    const h = harness()
    expect(await h.run(argv, { prompt: async () => 'YES' })).toBe(EXIT_OK)
    expect(h.state.account!.claims.admin).toBe(true)
  })

  it('aborts if claims change while waiting for confirmation', async () => {
    const h = harness()
    const prompt = async () => { h.state.account!.claims.beta = true; return 'YES' }
    expect(await h.run(cmd('grant', '--apply', '--confirm-uid', UID), { prompt })).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })
})

describe('grant', () => {
  it('grants admin only, preserves other claims, syncs the profile, and revokes sessions', async () => {
    const h = harness({ claims: { beta: true, tier: { n: 2 } } })
    expect(await h.run(live('grant'))).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({ beta: true, tier: { n: 2 }, admin: true })
    expect(h.state.profile!.role).toBe('admin')
    expect(h.writes()).toEqual(['setClaims', 'setProfileRole', 'revokeSessions'])
    expect(h.calls[h.calls.indexOf('setClaims') + 1]).toBe('getAccount')
    expect(h.output()).toMatch(/SUCCESS.*sign in again/)
  })

  it.each([
    ['missing account', { noAccount: true }],
    ['missing profile', { noProfile: true }],
    ['disabled account', { disabled: true }],
    ['moderator-only', modState],
    ['moderator claim with user role', { claims: { moderator: true } }],
    ['moderator role without claim', { role: 'moderator' }],
    ['stale admin role', { role: 'admin' }],
    ['unset role', { role: undefined }],
    ['already admin', adminState],
    ['string admin claim', { claims: { admin: 'true' } }],
    ['odd moderator claim', { claims: { moderator: 1 } }],
    ['other staff claim', { claims: { superAdmin: true } }],
    ['role claim', { claims: { role: 'editor' } }],
  ] as Array<[string, Parameters<typeof harness>[0]]>)('refuses %s', async (_n, init) => {
    const h = harness(init)
    expect(await h.run(live('grant'))).toBe(EXIT_REFUSED)
    expect(await h.run(cmd('grant'))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it('refuses a profile that belongs to another uid', async () => {
    const h = harness()
    h.state.profile!.uid = OTHER
    expect(await h.run(live('grant'))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it('stops when the claim write fails or cannot be verified', async () => {
    const a = harness()
    a.failing.add('setClaims')
    expect(await a.run(live('grant'))).toBe(EXIT_INCOMPLETE)
    expect(a.writes()).toEqual(['setClaims'])

    const b = harness()
    b.adapter.setClaims = async () => { b.calls.push('setClaims') }
    expect(await b.run(live('grant'))).toBe(EXIT_INCOMPLETE)
    expect(b.writes()).toEqual(['setClaims', 'revokeSessions'])
    expect(b.output()).not.toContain('SUCCESS')
  })

  it.each(['setProfileRole', 'revokeSessions'] as const)('recovers after %s fails', async (op) => {
    const h = harness({ claims: { beta: 1 } })
    h.failing.add(op)
    expect(await h.run(live('grant'))).toBe(EXIT_INCOMPLETE)
    expect(h.state.account!.claims).toEqual({ beta: 1, admin: true })
    expect(h.writes()).toContain('revokeSessions')
    expect(h.output()).toContain('[ok] write claims')
    expect(h.output()).toMatch(/\[failed\]/)
    expect(h.output()).not.toContain('SUCCESS')

    h.failing.clear()
    h.calls.length = 0
    expect(await h.run(live('grant'))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
    expect(await h.run(live('grant', '--recover'))).toBe(EXIT_OK)
    expect(h.writes()).not.toContain('setClaims')
    expect(h.writes()).toContain('revokeSessions')
    expect(h.state.profile!.role).toBe('admin')
  })

  it('limits grant recovery to an interrupted grant', async () => {
    for (const init of [{}, modState, { ...adminState, disabled: true }, { claims: { admin: true, moderator: true }, role: 'admin' }]) {
      const h = harness(init)
      expect(await h.run(live('grant', '--recover'))).toBe(EXIT_REFUSED)
      expect(h.writes()).toEqual([])
    }
  })
})

describe('revoke', () => {
  it('removes only admin, revokes sessions, then syncs the profile', async () => {
    const h = harness({ claims: { admin: true, beta: 'x' }, role: 'admin' })
    expect(await h.run(live('revoke'))).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({ beta: 'x' })
    expect(h.state.profile!.role).toBe('user')
    expect(h.calls.slice(0, 5)).toEqual(['getAccount', 'getAccount', 'setClaims', 'getAccount', 'revokeSessions'])
    expect(h.writes()).toEqual(['setClaims', 'revokeSessions', 'setProfileRole'])
  })

  it('keeps moderator and derives the moderator role from it', async () => {
    const h = harness({ claims: { admin: true, moderator: true }, role: 'admin' })
    expect(await h.run(live('revoke'))).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({ moderator: true })
    expect(h.state.profile!.role).toBe('moderator')
  })

  it('works on disabled accounts', async () => {
    const h = harness({ ...adminState, disabled: true })
    expect(await h.run(live('revoke'))).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({})
  })

  it.each(['getProfile', 'setProfileRole'] as const)('revokes sessions even when %s fails', async (op) => {
    const h = harness(adminState)
    h.failing.add(op)
    expect(await h.run(live('revoke'))).toBe(EXIT_INCOMPLETE)
    expect(h.state.account!.tokensValidAfter).not.toBeNull()
    expect(h.state.account!.claims).toEqual({})
    expect(h.output()).toContain('[ok] revoke sessions')
    expect(h.output()).toContain('[failed] sync profile role')
    expect(h.output()).not.toContain('SUCCESS')
  })

  it('still removes access when the profile is missing, without creating one', async () => {
    const h = harness({ claims: { admin: true }, noProfile: true })
    expect(await h.run(live('revoke'))).toBe(EXIT_INCOMPLETE)
    expect(h.writes()).toEqual(['setClaims', 'revokeSessions'])
    expect(h.state.profile).toBeNull()
  })

  it('attempts session revocation when claim removal fails', async () => {
    const h = harness(adminState)
    h.failing.add('setClaims')
    expect(await h.run(live('revoke'))).toBe(EXIT_INCOMPLETE)
    expect(h.writes()).toEqual(['setClaims', 'revokeSessions'])
  })

  it.each([
    [{ admin: true }, 'user'],
    [{ admin: true, moderator: true }, 'moderator'],
  ])('retries session revocation after the claim is gone (%o)', async (claims, role) => {
    const h = harness({ claims, role: 'admin' })
    h.failing.add('revokeSessions')
    expect(await h.run(live('revoke'))).toBe(EXIT_INCOMPLETE)
    expect(h.output()).toContain('session revocation: NOT revoked')
    expect(h.state.account!.claims.admin).toBeUndefined()

    h.failing.clear()
    h.calls.length = 0
    expect(await h.run(live('revoke'))).toBe(EXIT_REFUSED)
    expect(await h.run(cmd('revoke', '--recover', '--apply'))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
    expect(await h.run(live('revoke', '--recover'))).toBe(EXIT_OK)
    expect(h.writes()).toEqual(['revokeSessions', 'setProfileRole'])
    expect(h.state.profile!.role).toBe(role)
  })

  it('revokes sessions again on a retry even when everything looks finished', async () => {
    const h = harness({ disabled: true })
    expect(await h.run(live('revoke', '--recover'))).toBe(EXIT_OK)
    expect(h.writes()).toEqual(['revokeSessions'])
  })

  it('never touches a moderator-only account', async () => {
    for (const init of [modState, { claims: { moderator: true } }, { claims: { moderator: true }, noProfile: true }, { claims: { moderator: true, admin: false }, role: 'moderator' }]) {
      for (const argv of [live('grant'), live('grant', '--recover'), live('revoke'), live('revoke', '--recover')]) {
        const h = harness(init)
        expect(await h.run(argv)).toBe(EXIT_REFUSED)
        expect(h.writes()).toEqual([])
      }
    }
    const h = harness(modState)
    h.failing.add('getProfile')
    expect(await h.run(live('revoke', '--recover'))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it.each([cmd('grant'), cmd('revoke')])('does not report success if final verification fails (%s %s)', async (_a, action) => {
    const h = harness(action === 'grant' ? {} : adminState)
    h.adapter.revokeSessions = async () => undefined
    expect(await h.run(live(action))).toBe(EXIT_INCOMPLETE)
    expect(h.output()).toContain('[failed] verify final state')
    expect(h.output()).not.toContain('SUCCESS')
  })
})

describe('safe output', () => {
  it('masks the uid and hides claims, odd roles, and SDK error text', async () => {
    const h = harness({ claims: { admin: 'SECRET-CLAIM', note: 'person@example.com' }, role: 'SECRET-ROLE' })
    expect(await h.run(cmd('inspect'))).toBe(EXIT_OK)
    h.failing.add('setProfileRole')
    await h.run(live('revoke'))
    h.failing.add('getAccount')
    expect(await h.run(cmd('inspect'))).toBe(EXIT_REFUSED)
    expect(await h.run(cmd('inspect'), { createAdapter: async () => { throw new Error(SECRET) } })).toBe(EXIT_REFUSED)
    const out = h.output()
    expect(out).toContain(maskUid(UID))
    expect(out).toContain('unexpected staff claims')
    for (const leak of [UID, 'SECRET', 'example.com', 'note']) expect(out).not.toContain(leak)
    expect(maskUid('abcdef')).toBe('a***')
  })
})

describe('moderator promotion', () => {
  const promote = (...extra: string[]) => cmd('grant', '--promote-moderator', ...extra)
  const promoteLive = (...extra: string[]) => live('grant', '--promote-moderator', ...extra)
  const dual = { claims: { admin: true, moderator: true }, role: 'admin' }

  it('dry run and missing confirmation never write', async () => {
    const h = harness(modState)
    expect(await h.run(promote())).toBe(EXIT_OK)
    expect(h.output()).toContain('moderator promotion')
    expect(h.output()).toContain('planned:    admin=true, moderator=true, profile=admin')
    expect(await h.run(promote('--apply'))).toBe(EXIT_REFUSED)
    expect(await h.run(promote('--apply', '--confirm-uid', OTHER, '--yes'))).toBe(EXIT_REFUSED)
    expect(await h.run(promote('--apply', '--confirm-uid', UID))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it('ignores environment variables that try to authorize promotion', async () => {
    const h = harness(modState)
    const env = stagingEnv({ WRITTENBOARD_CONFIRM_STAGING_ADMIN: 'YES', npm_config_promote_moderator: 'true', CI: 'true' })
    expect(await h.run(promote(), { env })).toBe(EXIT_OK)
    expect(await h.run(promote('--apply', '--confirm-uid', UID), { env })).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it('promotes a moderator, keeps moderator and other claims, and verifies the final state', async () => {
    const h = harness({ claims: { moderator: true, beta: 'x' }, role: 'moderator' })
    expect(await h.run(promoteLive())).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({ moderator: true, beta: 'x', admin: true })
    expect(h.state.profile!.role).toBe('admin')
    expect(h.state.account!.tokensValidAfter).not.toBeNull()
    expect(h.writes()).toEqual(['setClaims', 'setProfileRole', 'revokeSessions'])
    expect(h.output()).toContain('[ok] verify final state')
    expect(h.output()).toMatch(/SUCCESS.*sign in again/)
  })

  it('does not report success when final verification fails', async () => {
    const h = harness(modState)
    h.adapter.revokeSessions = async () => undefined
    expect(await h.run(promoteLive())).toBe(EXIT_INCOMPLETE)
    expect(h.output()).not.toContain('SUCCESS')
  })

  it('keeps the normal grant protection for moderator accounts', async () => {
    for (const argv of [cmd('grant'), live('grant'), live('grant', '--recover')]) {
      const h = harness(modState)
      expect(await h.run(argv)).toBe(EXIT_REFUSED)
      expect(h.writes()).toEqual([])
    }
  })

  it.each([
    ['visitor', {}],
    ['visitor with moderator role', { role: 'moderator' }],
    ['moderator claim false', { claims: { moderator: false }, role: 'moderator' }],
    ['disabled moderator', { ...modState, disabled: true }],
    ['missing profile', { claims: { moderator: true }, noProfile: true }],
    ['moderator claim with user role', { claims: { moderator: true } }],
    ['moderator role without claim', { role: 'moderator' }],
    ['stale admin role', { claims: { moderator: true }, role: 'admin' }],
    ['unexpected staff claim', { claims: { moderator: true, staff: true }, role: 'moderator' }],
    ['odd admin claim', { claims: { moderator: true, admin: 'yes' }, role: 'moderator' }],
    ['already promoted', dual],
  ] as Array<[string, Parameters<typeof harness>[0]]>)('refuses %s', async (_label, init) => {
    const h = harness(init)
    expect(await h.run(promoteLive())).toBe(EXIT_REFUSED)
    expect(await h.run(promote())).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it('refuses a profile owned by another uid', async () => {
    const h = harness(modState)
    h.state.profile!.uid = OTHER
    expect(await h.run(promoteLive())).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it.each([cmd('inspect', '--promote-moderator'), cmd('revoke', '--promote-moderator'), live('revoke', '--promote-moderator')])(
    'rejects the flag outside grant: %s %s %s',
    async (...argv) => {
      const h = harness(dual)
      expect(await h.run(argv)).toBe(EXIT_REFUSED)
      expect(h.createAdapter).not.toHaveBeenCalled()
    },
  )

  it('detects account changes between inspection and mutation', async () => {
    const h = harness(modState)
    const prompt = async () => { h.state.profile!.role = 'user'; return 'YES' }
    expect(await h.run(promote('--apply', '--confirm-uid', UID), { prompt })).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it.each([
    [modState, promoteLive],
    [{ claims: { admin: true, moderator: true }, role: 'moderator' }, () => promoteLive('--recover')],
    [{}, () => live('grant')],
    [{ claims: { admin: true }, role: 'user' }, () => live('grant', '--recover')],
  ] as Array<[Parameters<typeof harness>[0], () => string[]]>)(
    'attempts session revocation when profile synchronization fails (%#)',
    async (init, argv) => {
      const h = harness(init)
      h.failing.add('setProfileRole')
      expect(await h.run(argv())).toBe(EXIT_INCOMPLETE)
      expect(h.writes()).toContain('revokeSessions')
      expect(h.state.account!.tokensValidAfter).not.toBeNull()
      expect(h.state.account!.claims.admin).toBe(true)
      expect(h.output()).toContain('[failed] sync profile role')
      expect(h.output()).toContain('session revocation: revoked')
      expect(h.output()).not.toContain('SUCCESS')
    },
  )

  it('revokes sessions when a grant claim write cannot be verified', async () => {
    const h = harness(modState)
    h.adapter.setClaims = async () => { h.calls.push('setClaims') }
    expect(await h.run(promoteLive())).toBe(EXIT_INCOMPLETE)
    expect(h.writes()).toEqual(['setClaims', 'revokeSessions'])
    expect(h.output()).toContain('[not attempted] sync profile role')
  })

  it.each(['setProfileRole', 'revokeSessions'] as const)('recovers an interrupted promotion after %s fails', async (op) => {
    const h = harness({ claims: { moderator: true, beta: 1 }, role: 'moderator' })
    h.failing.add(op)
    expect(await h.run(promoteLive())).toBe(EXIT_INCOMPLETE)
    expect(h.state.account!.claims).toEqual({ moderator: true, beta: 1, admin: true })
    expect(h.output()).toMatch(/\[failed\]/)
    expect(h.output()).not.toContain('SUCCESS')

    h.failing.clear()
    h.calls.length = 0
    expect(await h.run(promoteLive())).toBe(EXIT_REFUSED)
    expect(await h.run(live('grant', '--recover'))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])

    expect(await h.run(promoteLive('--recover'))).toBe(EXIT_OK)
    expect(h.writes()).not.toContain('setClaims')
    expect(h.writes()).toContain('revokeSessions')
    expect(h.state.account!.claims).toEqual({ moderator: true, beta: 1, admin: true })
    expect(h.state.profile!.role).toBe('admin')
  })

  it('lets the confirmed promotion be retried when the claim write did not happen', async () => {
    const h = harness(modState)
    h.failing.add('setClaims')
    expect(await h.run(promoteLive())).toBe(EXIT_INCOMPLETE)
    h.failing.clear()
    expect(await h.run(promoteLive('--recover'))).toBe(EXIT_REFUSED)
    expect(await h.run(promoteLive())).toBe(EXIT_OK)
    expect(h.state.profile!.role).toBe('admin')
  })

  it('never grants claims during recovery', async () => {
    for (const init of [modState, {}, { claims: { admin: true }, role: 'admin' }]) {
      const h = harness(init)
      expect(await h.run(promoteLive('--recover'))).toBe(EXIT_REFUSED)
      expect(h.writes()).toEqual([])
    }
    const h = harness({ claims: { admin: true, moderator: true }, role: 'user' })
    expect(await h.run(promoteLive('--recover'))).toBe(EXIT_REFUSED)
    expect(h.writes()).toEqual([])
  })

  it('revokes only admin from a dual-role account and restores the moderator role', async () => {
    const h = harness({ claims: { admin: true, moderator: true, beta: 'x' }, role: 'admin' })
    expect(await h.run(cmd('revoke'))).toBe(EXIT_OK)
    expect(await h.run(live('revoke'))).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({ moderator: true, beta: 'x' })
    expect(h.state.profile!.role).toBe('moderator')
    expect(h.writes()).toEqual(['setClaims', 'revokeSessions', 'setProfileRole'])
  })

  it.each(['yes', false, 1, null])('revokes admin and sessions when moderator is %j, without altering it', async (value) => {
    const h = harness({ claims: { admin: true, moderator: value, beta: 'x' }, role: 'admin' })
    expect(await h.run(live('revoke'))).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({ moderator: value, beta: 'x' })
    expect(h.state.profile!.role).toBe('user')
    expect(h.writes()).toEqual(['setClaims', 'revokeSessions', 'setProfileRole'])
  })

  it('still revokes sessions when claim removal fails alongside a malformed moderator claim', async () => {
    const h = harness({ claims: { admin: true, moderator: 'yes' }, role: 'admin' })
    h.failing.add('setClaims')
    expect(await h.run(live('revoke'))).toBe(EXIT_INCOMPLETE)
    expect(h.writes()).toEqual(['setClaims', 'revokeSessions'])
    expect(h.state.account!.claims.moderator).toBe('yes')
  })

  it('still protects a moderator-only account from revocation', async () => {
    for (const argv of [live('revoke'), live('revoke', '--recover')]) {
      const h = harness(modState)
      expect(await h.run(argv)).toBe(EXIT_REFUSED)
      expect(h.writes()).toEqual([])
    }
  })

  it('leaves visitor grant and recovery unchanged', async () => {
    const h = harness()
    h.failing.add('setProfileRole')
    expect(await h.run(live('grant'))).toBe(EXIT_INCOMPLETE)
    h.failing.clear()
    expect(await h.run(live('grant', '--recover'))).toBe(EXIT_OK)
    expect(h.state.account!.claims).toEqual({ admin: true })
    expect(h.state.profile!.role).toBe('admin')
  })
})

describe('wiring', () => {
  it('adds the guarded command and leaves existing staff commands unchanged', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    expect(scripts['staging:manage-admin']).toBe('tsx scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts')
    expect(scripts['staging:grant-moderator']).toBe('tsx scripts/with-staging-env.ts tsx scripts/staging-grant-moderator.ts')
    expect(scripts['admin:bootstrap']).toBe('tsx scripts/bootstrap-admin.ts')
    expect(read('scripts/bootstrap-admin.ts')).toContain('assertBootstrapMayStart(process.env)')
    expect(() => assertBootstrapMayStart({ ...stagingEnv(), WRITTENBOARD_CONFIRM_PRODUCTION: 'bootstrap', WRITTENBOARD_BOOTSTRAP_ADC: '1' })).toThrow()
  })

  it('does not use bootstrap helpers, the shared Admin module, or env files', () => {
    const src = read('scripts/staging-manage-admin.ts')
    expect(src).not.toMatch(/bootstrap-admin|assertBootstrapMayStart|firebase\/admin|server-auth|node:fs|child_process|loadEnvConfig|createUser/)
    expect(src).not.toMatch(/^import .*firebase-admin/m)
    expect(src.indexOf('assertStagingAdminEnv(env)')).toBeLessThan(src.indexOf('await loadSdk()'))
  })
})
