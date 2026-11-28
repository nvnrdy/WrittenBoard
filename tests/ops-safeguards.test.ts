import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { handleCleanup } from '../lib/ops/cleanup-handler'
import { assessDeploymentTree } from '../lib/ops/deployment'
import { publicHealth } from '../lib/ops/health'
import {
  CLEANUP_SUBMISSION_LIMIT,
  PENDING_UPLOAD_RETENTION_MS,
  REJECTED_MEDIA_RETENTION_MS,
  cleanupActor,
  cleanupSecretMatches,
  executeMediaCleanup,
  parseCleanupDryRun,
  planMediaCleanup,
  type CleanupPlan,
} from '../lib/ops/cleanup'
import { RECOVERY_TOPICS, recoveryDecisions, recoveryTopicIds } from '../lib/ops/recovery'
import {
  DEMO_EMULATOR_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  SafeguardError,
  assessRuntime,
  assertBootstrapMayStart,
  assertCiBuild,
  assertCleanupHandler,
  assertCleanupScript,
  assertWorkerMayStart,
  cleanupRequestIsDryRun,
} from '../lib/ops/safeguards'
import { EMULATOR_PROJECT_ID } from '../scripts/emulator-seed-broadcast-guard'
import { workerHealthHttp } from '../workers/broadcast/health'

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')

const SUBMISSION = '11111111-1111-4111-8111-111111111111'
const NOW = Date.UTC(2026, 10, 8)
const OLD = NOW - REJECTED_MEDIA_RETENTION_MS - 1
const PENDING_OLD = NOW - PENDING_UPLOAD_RETENTION_MS - 1
const PENDING_NAME = 'pending-uploads/ownerUid/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg'

const emulator = {
  FIREBASE_PROJECT_ID: DEMO_EMULATOR_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: DEMO_EMULATOR_PROJECT_ID,
  GCLOUD_PROJECT: DEMO_EMULATOR_PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: DEMO_EMULATOR_PROJECT_ID,
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  FIREBASE_STORAGE_BUCKET: 'demo-writtenboard.appspot.com',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'demo-writtenboard.appspot.com',
}

const production = {
  FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
  FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
}

const staging = {
  FIREBASE_PROJECT_ID: 'writtenboard-staging',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
  FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard-staging.firebasestorage.app',
  WRITTENBOARD_ENV: 'staging',
}

function messageOf(fn: () => void): string {
  try {
    fn()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected a throw')
}

describe('runtime classification', () => {
  it('keeps the demo project id aligned with the emulator guards', () => {
    expect(DEMO_EMULATOR_PROJECT_ID).toBe(EMULATOR_PROJECT_ID)
    expect(PRODUCTION_PROJECT_ID).toBe('writtenboard')
  })

  it('accepts an isolated demo emulator and refuses fall-through shapes', () => {
    expect(assessRuntime(emulator).classification).toBe('emulator')
    const partial = assessRuntime({ ...emulator, FIREBASE_AUTH_EMULATOR_HOST: '' })
    expect(partial.classification).toBe('unsafe')
    expect(partial.problems.join(' ')).toMatch(/partial emulator/)
    const remote = assessRuntime({ ...emulator, FIRESTORE_EMULATOR_HOST: '10.1.2.3:8080' })
    expect(remote.classification).toBe('unsafe')
    expect(JSON.stringify(remote)).not.toContain('10.1.2.3')
    const withKey = assessRuntime({ ...emulator, FIREBASE_PRIVATE_KEY: 'BEGIN-PRIVATE-KEY-TEST' })
    expect(withKey.classification).toBe('unsafe')
    expect(JSON.stringify(withKey)).not.toContain('BEGIN-PRIVATE-KEY-TEST')
    expect(assessRuntime({ FIREBASE_PROJECT_ID: DEMO_EMULATOR_PROJECT_ID }).classification).toBe('unsafe')
    expect(assessRuntime({
      ...production,
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
    }).classification).toBe('unsafe')
  })

  it('fails closed on mixed project ids and implicit ADC', () => {
    expect(assessRuntime(production).classification).toBe('production')
    expect(assessRuntime({}).classification).toBe('unconfigured')
    expect(assessRuntime({
      ...production,
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
    }).classification).toBe('unsafe')
    expect(assessRuntime({ GCLOUD_PROJECT: 'writtenboard' }).classification).toBe('unsafe')
    expect(assessRuntime({
      ...production,
      FIREBASE_CONFIG: JSON.stringify({ projectId: 'other-project' }),
    }).classification).toBe('unsafe')
    expect(assessRuntime({
      ...production,
      FIREBASE_STORAGE_BUCKET: 'other.firebasestorage.app',
    }).classification).toBe('unsafe')
  })
})

describe('operation gates', () => {
  it('refuses cleanup before a client would be created', () => {
    const refused = messageOf(() => assertCleanupScript(production))
    expect(refused).toMatch(/before Firebase init/)
    expect(refused).not.toMatch(/PRIVATE|secret/i)
    expect(assertCleanupScript({ ...production, WRITTENBOARD_CONFIRM_PRODUCTION: 'cleanup' })).toMatchObject({
      dryRun: true,
      classification: 'production',
    })
    expect(assertCleanupScript({
      ...production,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'cleanup',
      CLEANUP_DRY_RUN: '0',
    }).dryRun).toBe(false)
    expect(assertCleanupScript(emulator).dryRun).toBe(true)
    expect(assertCleanupScript({ ...emulator, CLEANUP_DRY_RUN: '0' }).dryRun).toBe(false)
    expect(() => assertCleanupScript(staging)).toThrow(SafeguardError)
    expect(assertCleanupScript({ ...staging, WRITTENBOARD_CONFIRM_PRODUCTION: 'cleanup' }).classification).toBe('staging')
    expect(() => assertCleanupScript({ ...emulator, FIREBASE_PRIVATE_KEY: 'hidden-key' })).toThrow(/credentials/)
  })

  it('refuses the HTTP cleanup handler unless the host is explicit', () => {
    expect(() => assertCleanupHandler(emulator)).not.toThrow()
    expect(() => assertCleanupHandler({ ...production, WRITTENBOARD_RUNTIME: 'app-hosting' })).not.toThrow()
    expect(() => assertCleanupHandler(production)).toThrow(/Cleanup refused/)
    try {
      assertCleanupHandler({ ...production, FIRESTORE_EMULATOR_HOST: '10.0.0.8:8080' })
    } catch (error) {
      expect((error as { status?: number }).status).toBe(503)
    }
    expect(cleanupRequestIsDryRun({ CLEANUP_FORCE_DRY_RUN: '1' }, false)).toBe(true)
    expect(cleanupRequestIsDryRun({}, true)).toBe(true)
    expect(cleanupRequestIsDryRun({}, false)).toBe(false)
  })

  it('returns 503 for an unsafe cleanup request and does not require Firebase', async () => {
    const response = await handleCleanup(new Request('http://127.0.0.1/api/cleanup/media', {
      method: 'POST',
      body: '{"dryRun":false}',
    }), {
      ...production,
      FIRESTORE_EMULATOR_HOST: '10.0.0.8:8080',
      FIREBASE_PRIVATE_KEY: 'hidden-key',
    })
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'Cleanup refused' })
  })

  it('treats a missing or wrong cleanup secret as unauthorized', () => {
    expect(cleanupSecretMatches(undefined, 'secret')).toBe(false)
    expect(cleanupSecretMatches('', 'secret')).toBe(false)
    expect(cleanupSecretMatches('secret', null)).toBe(false)
    expect(cleanupSecretMatches('secret', 'secre')).toBe(false)
    expect(cleanupSecretMatches('secret', 'Secret')).toBe(false)
    expect(cleanupSecretMatches('secret', 'secret')).toBe(true)
    expect(cleanupActor({ secretOk: false, moderator: false })).toBeNull()
    expect(cleanupActor({ secretOk: false, moderator: true })).toBe('staff')
    expect(cleanupActor({ secretOk: true, moderator: false })).toBe('job')
  })

  it('refuses worker and bootstrap startup before Firebase init', () => {
    expect(() => assertWorkerMayStart(emulator, 'dry-run')).not.toThrow()
    expect(() => assertWorkerMayStart(emulator, 'record')).not.toThrow()
    expect(() => assertWorkerMayStart(emulator, 'rtmp')).toThrow(/rtmp/)
    expect(() => assertWorkerMayStart({ ...emulator, YOUTUBE_STREAM_KEY: 'key' }, 'obs')).toThrow(/rtmp|YouTube/)
    expect(() => assertWorkerMayStart(production, 'dry-run')).toThrow(/before Firebase init/)
    expect(() => assertWorkerMayStart({ ...production, WRITTENBOARD_CONFIRM_PRODUCTION: 'worker' }, 'obs')).not.toThrow()
    expect(() => assertWorkerMayStart({ ...production, WRITTENBOARD_CONFIRM_PRODUCTION: 'worker' }, 'rtmp')).toThrow(/worker-rtmp/)
    expect(() => assertWorkerMayStart({ ...production, WRITTENBOARD_CONFIRM_PRODUCTION: 'worker-rtmp' }, 'rtmp')).not.toThrow()
    expect(() => assertWorkerMayStart(staging, 'dry-run')).not.toThrow()
    expect(() => assertWorkerMayStart(staging, 'record')).toThrow(/worker/)
    expect(() => assertWorkerMayStart({ ...staging, WRITTENBOARD_CONFIRM_PRODUCTION: 'worker' }, 'record')).not.toThrow()
    expect(() => assertWorkerMayStart({}, 'dry-run')).toThrow(/not set/)

    expect(() => assertBootstrapMayStart(production)).toThrow(/CONFIRM/)
    expect(() => assertBootstrapMayStart({
      ...production,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'bootstrap',
      WRITTENBOARD_BOOTSTRAP_ADC: '1',
    })).not.toThrow()
    expect(() => assertBootstrapMayStart({
      ...production,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'bootstrap',
    })).toThrow(/credential/i)
    expect(() => assertBootstrapMayStart({
      ...emulator,
      WRITTENBOARD_CONFIRM_PRODUCTION: 'bootstrap',
      WRITTENBOARD_BOOTSTRAP_ADC: '1',
    })).toThrow(/emulator hosts|writtenboard/)
  })

  it('allows a synthetic CI build and refuses credentials', () => {
    const ci = {
      ...production,
      NEXT_PUBLIC_FIREBASE_API_KEY: 'test-api-key',
      CI: 'true',
    }
    expect(() => assertCiBuild(ci)).not.toThrow()
    expect(() => assertCiBuild({ ...ci, FIREBASE_PRIVATE_KEY: 'hidden' })).toThrow(/credentials/)
    expect(() => assertCiBuild({ ...ci, GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\prod.json' })).toThrow(/credentials/)
    expect(() => assertCiBuild({ ...ci, YOUTUBE_STREAM_KEY: 'stream' })).toThrow(/YOUTUBE_STREAM_KEY/)
    expect(() => assertCiBuild({ ...ci, WRITTENBOARD_CONFIRM_PRODUCTION: 'worker' })).toThrow(/WRITTENBOARD_CONFIRM_PRODUCTION/)
    expect(() => assertCiBuild({ ...ci, ...emulator })).toThrow(/unsafe|emulator/)
  })
})

describe('bounded cleanup', () => {
  it('parses a dry-run request and rejects a huge body', () => {
    expect(parseCleanupDryRun('', '?dryRun=1')).toBe(true)
    expect(parseCleanupDryRun('{"dryRun":true}', '')).toBe(true)
    expect(parseCleanupDryRun('{}', '')).toBe(false)
    expect(parseCleanupDryRun('', '')).toBe(false)
    expect(() => parseCleanupDryRun('not-json', '')).toThrow(/Invalid JSON/)
    expect(() => parseCleanupDryRun('x'.repeat(4097), '')).toThrow(/Invalid JSON/)
  })

  it('plans only old canonical rejected or revoked media and old pending uploads', () => {
    const plan = planMediaCleanup({
      nowMs: NOW,
      submissions: [
        { id: SUBMISSION, status: 'revoked', updatedAtMs: OLD, storagePath: `submissions/${SUBMISSION}/original` },
        { id: '22222222-2222-4222-8222-222222222222', status: 'rejected', updatedAtMs: NOW, storagePath: 'submissions/22222222-2222-4222-8222-222222222222/original' },
        { id: '33333333-3333-4333-8333-333333333333', status: 'approved', updatedAtMs: OLD, storagePath: 'submissions/33333333-3333-4333-8333-333333333333/original' },
        { id: '44444444-4444-4444-8444-444444444444', status: 'revoked', updatedAtMs: OLD, storagePath: 'pending-uploads/not/original' },
        { id: '55555555-5555-4555-8555-555555555555', status: 'rejected', updatedAtMs: Number.NaN, storagePath: 'submissions/55555555-5555-4555-8555-555555555555/original' },
      ],
      pending: [
        { name: PENDING_NAME, timeCreatedMs: PENDING_OLD },
        { name: 'pending-uploads/ownerUid/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png', timeCreatedMs: NOW },
        { name: 'pending-uploads/../secret.txt', timeCreatedMs: PENDING_OLD },
        { name: 'pending-uploads/ownerUid/cccccccc-cccc-4ccc-8ccc-cccccccccccc.webm', timeCreatedMs: Number.NaN },
      ],
    })
    expect(plan.deleteSubmissions).toEqual([
      { id: SUBMISSION, path: `submissions/${SUBMISSION}/original` },
    ])
    expect(plan.retainSubmissions.map((row) => row.reason)).toEqual([
      'too_recent',
      'status_not_eligible',
      'non_canonical_path',
      'missing_timestamp',
    ])
    expect(plan.deletePending).toEqual([PENDING_NAME])
    expect(plan.retainPending.map((row) => row.reason)).toEqual(['too_recent', 'invalid_name', 'missing_timestamp'])
  })

  it('caps a batch and does not delete the overflow', () => {
    const submissions = Array.from({ length: CLEANUP_SUBMISSION_LIMIT + 1 }, (_, index) => {
      const id = `11111111-1111-4111-8111-${index.toString(16).padStart(12, '0')}`
      return {
        id,
        status: 'revoked',
        updatedAtMs: OLD,
        storagePath: `submissions/${id}/original`,
      }
    })
    const plan = planMediaCleanup({ submissions, pending: [], nowMs: NOW })
    expect(plan.deleteSubmissions).toHaveLength(CLEANUP_SUBMISSION_LIMIT)
    expect(plan.truncated).toBe(true)
    expect(plan.retainSubmissions.at(-1)?.reason).toBe('over_limit')
    expect(plan.deleteSubmissions.some((row) => row.id.endsWith('000000000064'))).toBe(false)
  })

  it('dry-run writes nothing and a failed delete does not clear the path or audit', async () => {
    const plan: CleanupPlan = {
      deleteSubmissions: [{ id: SUBMISSION, path: `submissions/${SUBMISSION}/original` }],
      retainSubmissions: [{ id: '44444444-4444-4444-8444-444444444444', reason: 'non_canonical_path' }],
      deletePending: [PENDING_NAME],
      retainPending: [],
      truncated: false,
      scannedRejected: 2,
    }
    const calls: string[] = []
    const dry = await executeMediaCleanup(plan, {
      deleteObject: async (path) => { calls.push(`delete:${path}`) },
      markPurged: async (id) => { calls.push(`purge:${id}`) },
      writeAudit: async () => { calls.push('audit') },
    }, { dryRun: true })
    expect(dry).toMatchObject({ dryRun: true, deletedObjects: 0, wouldDelete: 2, retainedNonCanonical: 1 })
    expect(calls).toEqual([])

    await expect(executeMediaCleanup(plan, {
      deleteObject: async () => { throw new Error('storage unavailable') },
      markPurged: async () => { calls.push('purge') },
      writeAudit: async () => { calls.push('audit') },
    }, { dryRun: false })).rejects.toThrow(/storage unavailable/)
    expect(calls).toEqual([])

    let meta: Record<string, unknown> | null = null
    const live = await executeMediaCleanup(plan, {
      deleteObject: async (path) => { calls.push(path) },
      markPurged: async (id) => { calls.push(`purge:${id}`) },
      writeAudit: async (value) => { meta = value },
    }, { dryRun: false })
    expect(live.deletedObjects).toBe(2)
    expect(calls).toEqual([
      `submissions/${SUBMISSION}/original`,
      `purge:${SUBMISSION}`,
      PENDING_NAME,
    ])
    expect(meta).toMatchObject({ action: 'media_cleanup', dryRun: false, deletedObjects: 2 })
    expect(meta).not.toHaveProperty('status')
  })
})

describe('health signals', () => {
  it('reports config class without echoing secrets', () => {
    const health = publicHealth({ ...production, FIREBASE_PRIVATE_KEY: 'hidden-key', APP_CHECK_MODE: 'monitor' })
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({
      ok: true,
      classification: 'production',
      projectId: 'writtenboard',
      credentialsConfigured: true,
      appCheckMode: 'monitor',
    })
    expect(JSON.stringify(health)).not.toContain('hidden-key')
    expect(publicHealth({
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'other',
    }).status).toBe(503)
    expect(publicHealth({}).status).toBe(503)
  })

  it('keeps an encoder reconnect at HTTP 200 and hides stopReason', () => {
    const base = {
      phase: 'encoder-down',
      onAir: null,
      stopReason: null,
      obsConnected: false,
      holdingRestored: null,
      encoderUp: false,
      mode: 'rtmp',
      leaseHeld: true,
    }
    const down = workerHealthHttp(base)
    expect(down.status).toBe(200)
    expect(down.body).toMatchObject({ ok: false, alert: 'encoder-down' })
    const stopping = workerHealthHttp({ ...base, phase: 'playing', stopReason: 'stream-key-should-not-leak' })
    expect(stopping.status).toBe(503)
    expect(stopping.body).not.toHaveProperty('stopReason')
    expect(JSON.stringify(stopping.body)).not.toContain('stream-key-should-not-leak')
    expect(workerHealthHttp({
      ...base,
      phase: 'playing',
      mode: 'obs',
      encoderUp: null,
      obsConnected: false,
    }).body.alert).toBe('obs-disconnected')
    expect(workerHealthHttp({
      ...base,
      phase: 'idle',
      mode: 'dry-run',
      encoderUp: null,
    })).toMatchObject({ status: 200, body: { ok: true, alert: null } })
  })
})

describe('deployment files and recovery procedure', () => {
  const files = {
    packageJson: read('package.json'),
    ciYaml: read('.github/workflows/ci.yml'),
    firebaseJson: read('firebase.json'),
    firebaserc: read('.firebaserc'),
    apphosting: read('apphosting.yaml'),
    schedulerExample: read('config/cleanup-scheduler.example.json'),
  }

  it('accepts the committed deployment files and rejects a production footgun', () => {
    const assessment = assessDeploymentTree(files)
    expect(assessment.ok).toBe(true)
    expect(assessment.problems).toEqual([])
    const key = files.apphosting.match(/AIza\S+/)?.[0]
    if (key) expect(JSON.stringify(assessment)).not.toContain(key)
    expect(assessDeploymentTree({
      ...files,
      packageJson: JSON.stringify({ scripts: { ship: 'firebase deploy --only firestore' } }),
    }).ok).toBe(false)
    expect(assessDeploymentTree({
      ...files,
      firebaserc: JSON.stringify({ projects: { default: 'writtenboard' } }),
    }).problems.join(' ')).toMatch(/default project/)
    expect(assessDeploymentTree({
      ...files,
      schedulerExample: JSON.stringify({ dryRun: false, project: 'writtenboard', uri: 'https://example.test', note: 'Do not apply' }),
    }).ok).toBe(false)
  })

  it('keeps demo default, production alias, and staging alias isolated', () => {
    const rc = JSON.parse(files.firebaserc) as {
      projects: { default: string; demo: string; staging: string; production: string }
    }
    expect(rc.projects.default).toBe('demo-writtenboard')
    expect(rc.projects.demo).toBe('demo-writtenboard')
    expect(rc.projects.staging).toBe('writtenboard-staging')
    expect(rc.projects.production).toBe('writtenboard')

    const stagingEnv = read('.env.staging.example')
    expect(stagingEnv).toMatch(/^NEXT_PUBLIC_FIREBASE_PROJECT_ID=writtenboard-staging$/m)
    expect(stagingEnv).toMatch(/^FIREBASE_PROJECT_ID=writtenboard-staging$/m)
    expect(stagingEnv).toMatch(/^NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=writtenboard-staging\.firebaseapp\.com$/m)
    expect(stagingEnv).toMatch(/^NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=writtenboard-staging\.firebasestorage\.app$/m)
    expect(stagingEnv).toMatch(/^FIREBASE_STORAGE_BUCKET=writtenboard-staging\.firebasestorage\.app$/m)
    expect(stagingEnv).toMatch(/^NEXT_PUBLIC_FIREBASE_APP_ID=1:676552544584:web:1921658e639d260efca37d$/m)
    expect(stagingEnv).toMatch(/^WRITTENBOARD_ENV=staging$/m)
    expect(stagingEnv).toMatch(/^NEXT_PUBLIC_FIREBASE_API_KEY=\s*$/m)
    expect(stagingEnv).toMatch(/^FIREBASE_PRIVATE_KEY=\s*$/m)
    expect(stagingEnv).toMatch(/^FIREBASE_CLIENT_EMAIL=\s*$/m)
    expect(stagingEnv).toMatch(/^APP_CHECK_MODE=off$/m)
    expect(stagingEnv).toMatch(/\.env\.staging/)
    expect(stagingEnv).toMatch(/dev:staging|with-staging-env/)
    expect(stagingEnv.toLowerCase()).toContain('never copy over or edit `.env.local`')
    expect(stagingEnv).not.toMatch(/Copy to \.env\.local/i)
    expect(stagingEnv).not.toContain('writtenboard.firebaseapp.com')
    expect(stagingEnv).not.toContain('writtenboard.firebasestorage.app')
    expect(stagingEnv).not.toContain('1:865548014840')
    expect(stagingEnv).not.toMatch(/^NEXT_PUBLIC_FIREBASE_PROJECT_ID=writtenboard$/m)
    expect(stagingEnv).not.toMatch(/^FIREBASE_PROJECT_ID=writtenboard$/m)

    const stagingHost = read('apphosting.staging.example.yaml')
    expect(stagingHost).toContain('writtenboard-staging')
    expect(stagingHost).toContain('writtenboard-staging.firebaseapp.com')
    expect(stagingHost).toContain('writtenboard-staging.firebasestorage.app')
    expect(stagingHost).toContain('1:676552544584:web:1921658e639d260efca37d')
    expect(stagingHost).toContain('WRITTENBOARD_ENV')
    expect(stagingHost).toContain('REPLACE_WITH_STAGING_WEB_API_KEY')
    expect(stagingHost).not.toMatch(/variable:\s*FIREBASE_PRIVATE_KEY|variable:\s*FIREBASE_CLIENT_EMAIL|variable:\s*WRITTENBOARD_CONFIRM_PRODUCTION/)
    expect(stagingHost).not.toContain('writtenboard.firebaseapp.com')
    expect(stagingHost).not.toContain('writtenboard.firebasestorage.app')
    expect(stagingHost).not.toContain('1:865548014840')

    expect(read('apphosting.yaml')).toContain('writtenboard.firebasestorage.app')
    expect(read('apphosting.yaml')).not.toContain('writtenboard-staging')
    const stagingDoc = read('docs/staging.md')
    expect(stagingDoc).toContain('writtenboard-staging')
    expect(stagingDoc).toContain('.env.staging')
    expect(stagingDoc).toContain('dev:staging')
    expect(stagingDoc).toContain('Do not copy staging values into `.env.local`')
    expect(stagingDoc).not.toMatch(/Copy to `\.env\.local`/i)

    const ignore = read('.gitignore')
    expect(ignore).toContain('!.env.staging.example')
    expect(ignore).toMatch(/^\.env\.staging$/m)

    const loader = read('scripts/with-staging-env.ts')
    expect(loader).toContain('writtenboard-staging')
    expect(loader).toContain('.env.staging')
    expect(loader.toLowerCase()).toContain('never reads, writes, prints, or deletes')
    expect(loader).toContain('__NEXT_PROCESSED_ENV')
    expect(read('package.json')).toContain('dev:staging')
    expect(read('package.json')).toContain('build:staging')
  })

  it('staging env parser accepts staging ids and rejects production', async () => {
    const {
      parseEnvFile,
      assertStagingEnv,
      prepareStagingProcessEnv,
      STAGING_APP_ID,
      STAGING_BUCKET,
    } = await import('../scripts/with-staging-env')
    const ok = parseEnvFile(read('.env.staging.example'))
    ok.NEXT_PUBLIC_FIREBASE_API_KEY = 'test-public-key'
    expect(() => assertStagingEnv(ok)).not.toThrow()

    expect(() => assertStagingEnv({ ...ok, NEXT_PUBLIC_FIREBASE_API_KEY: '' })).toThrow(/API_KEY/)
    expect(() => assertStagingEnv({ ...ok, WRITTENBOARD_ENV: '' })).toThrow(/WRITTENBOARD_ENV/)
    expect(() => assertStagingEnv({
      ...ok,
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
    })).toThrow(/must not be production/)
    expect(() => assertStagingEnv({
      ...ok,
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'writtenboard.firebaseapp.com',
    })).toThrow(/AUTH_DOMAIN/)
    expect(() => assertStagingEnv({
      ...ok,
      NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
      FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
    })).toThrow(/must not be production/)
    expect(() => assertStagingEnv({
      ...ok,
      FIREBASE_CLIENT_EMAIL: 'admin@writtenboard.iam.gserviceaccount.com',
    })).toThrow(/FIREBASE_CLIENT_EMAIL/)
    expect(() => assertStagingEnv({
      ...ok,
      NEXT_PUBLIC_FIREBASE_APP_ID: '1:865548014840:web:b517fe47bdbfa347dad70d',
    })).toThrow(/APP_ID/)

    // NODE_ENV is required by Next's ProcessEnv augmentation; 'test' matches Vitest.
    const isolated = prepareStagingProcessEnv({
      NODE_ENV: 'test',
      PATH: '/usr/bin',
      FIREBASE_PRIVATE_KEY: 'PARENT_PROD_KEY_SHOULD_NOT_LEAK',
      FIREBASE_CLIENT_EMAIL: 'admin@writtenboard.iam.gserviceaccount.com',
      GOOGLE_APPLICATION_CREDENTIALS: 'C:/secrets/writtenboard-prod.json',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'writtenboard.firebasestorage.app',
      SOME_UNRELATED: 'keep-me',
      __NEXT_PROCESSED_ENV: undefined,
    }, ok)
    expect(isolated.SOME_UNRELATED).toBe('keep-me')
    expect(isolated.__NEXT_PROCESSED_ENV).toBe('1')
    expect(isolated.FIREBASE_PRIVATE_KEY).toBe('')
    expect(isolated.FIREBASE_CLIENT_EMAIL).toBe('')
    expect(isolated.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    expect(isolated.NEXT_PUBLIC_FIREBASE_PROJECT_ID).toBe('writtenboard-staging')
    expect(isolated.FIREBASE_PROJECT_ID).toBe('writtenboard-staging')
    expect(isolated.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET).toBe(STAGING_BUCKET)
    expect(isolated.NEXT_PUBLIC_FIREBASE_APP_ID).toBe(STAGING_APP_ID)
    expect(isolated.NEXT_PUBLIC_FIREBASE_API_KEY).toBe('test-public-key')
    expect(Object.values(isolated).join('\n')).not.toContain('PARENT_PROD_KEY_SHOULD_NOT_LEAK')
    expect(Object.values(isolated).join('\n')).not.toContain('writtenboard-prod.json')
  })

  it('staging loader source blocks .env.local merge and never opens that file', () => {
    const loader = read('scripts/with-staging-env.ts')
    expect(loader).toContain("__NEXT_PROCESSED_ENV")
    expect(loader).toContain('STAGING_ENV_CLEAR_KEYS')
    expect(loader).toContain('prepareStagingProcessEnv')
    expect(loader).toContain('REQUIRED_STAGING_KEYS')
    expect(loader).not.toMatch(/readFileSync\([^)]*\.env\.local/)
    expect(loader).not.toMatch(/['"]\.env\.local['"]/)
  })

  it('documents every recovery topic and keeps the entrypoints ordered', () => {
    expect(recoveryTopicIds()).toEqual([...RECOVERY_TOPICS])
    for (const decision of recoveryDecisions()) {
      expect(decision.preserve.length).toBeGreaterThan(0)
      expect(decision.avoid.length).toBeGreaterThan(0)
      expect(decision.operator.length).toBeGreaterThan(20)
    }
    const doc = read('docs/broadcast-ops.md').toLowerCase()
    for (const phrase of [
      'database and media consistency',
      'revocation and audit preservation',
      'leases',
      'retained staged media',
      'rollback compatibility',
      'writtenboard_confirm_production',
      'demo-writtenboard',
      '/api/health',
      'audit_logs',
      'system/broadcast_worker',
      'played_obs',
      'do not deploy',
    ]) {
      expect(doc).toContain(phrase)
    }
    const handler = read('lib/ops/cleanup-handler.ts')
    expect(handler.indexOf('assertCleanupHandler')).toBeLessThan(handler.indexOf("import('../firebase/admin')"))
    expect(handler).toContain('storagePath: null')
    expect(handler).not.toMatch(/status:\s*['"]revoked['"]/)
    const route = read('app/api/cleanup/media/route.ts')
    expect(route).toContain('handleCleanup')
    expect(route).not.toContain('firebase-admin')
    const script = read('scripts/cleanup-media.ts')
    expect(script.indexOf('assertCleanupScript')).toBeLessThan(script.indexOf("import('../lib/firebase/admin')"))
    expect(script).not.toContain('loadEnvConfig')
    const worker = read('workers/broadcast-worker.ts')
    expect(worker.indexOf('assertWorkerMayStart(process.env, cfg.mode)')).toBeLessThan(
      worker.indexOf("await import('../lib/firebase/admin')"),
    )
    expect(read('app/api/health/route.ts')).not.toContain('firebase-admin')
    expect(read('scripts/ops-preflight.ts')).not.toContain('loadEnvConfig')
    expect(read('.env.example')).toMatch(/^WRITTENBOARD_CONFIRM_PRODUCTION=\s*$/m)
    expect(read('.env.example')).toMatch(/^CLEANUP_JOB_SECRET=\s*$/m)
    expect(read('README.md')).toContain('GET /api/health')
  })
})
