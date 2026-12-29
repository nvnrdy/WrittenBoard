/**
 * Public reporting and moderator review. In-memory Firestore only.
 * No real Firebase, OBS, or YouTube is touched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Timestamp } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'
import { getPublicQueueStatus } from '../lib/broadcast/queue-status'
import {
  isReportDocId,
  isSafeActorUid,
  rateLimitDocId,
  reportDocId,
  sanitizeSubmissionTarget,
} from '../lib/reports/ids'
import { publicReportHref } from '../lib/reports/links'
import { REPORT_RECEIVED_MESSAGE, REPORTS_PER_DAY } from '../lib/reports/policy'

const h = vi.hoisted(() => ({
  db: null as unknown,
  actor: null as null | { uid: string; admin?: boolean; moderator?: boolean },
}))

vi.mock('@/lib/firebase/admin', () => ({
  get db() { return h.db },
}))

vi.mock('@/lib/firebase/server-auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/firebase/server-auth')>('@/lib/firebase/server-auth')
  return {
    ...actual,
    requireUser: async () => {
      if (!h.actor) throw Object.assign(new Error('Authentication required'), { status: 401 })
      return h.actor
    },
    isModerator: (u: { admin?: boolean; moderator?: boolean }) => u.admin === true || u.moderator === true,
  }
})

const { POST, GET } = await import('../app/api/reports/route')
const { POST: resolvePost } = await import('../app/api/reports/[id]/route')

const UID = 'reporterA'
const MOD = { uid: 'mod-1', moderator: true }
const REPORTER = { uid: UID }
const ID = '11111111-1111-4111-8111-111111111111'
const ID2 = '22222222-2222-4222-8222-222222222222'
const DAY = 24 * 60 * 60 * 1000
const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

let fake: FakeFirestore

beforeEach(() => {
  fake = new FakeFirestore()
  h.db = fake
  h.actor = REPORTER
})

function reportPath(uid: string, submissionId: string) {
  return `reports/${reportDocId(uid, submissionId)}`
}

function limitPath(uid: string) {
  return `rate_limits/${rateLimitDocId(uid)}`
}

async function seedSubmission(id: string, extra: Record<string, unknown> = {}) {
  await fake.collection('submissions').doc(id).set({
    userId: 'owner-secret-uid',
    displayName: 'Ada',
    type: 'text',
    contentText: 'hello-from-ada',
    storagePath: 'submissions/secret/original',
    status: 'approved',
    ...extra,
  })
}

function post(
  body: unknown,
  init: { bearer?: boolean; origin?: string | null; actor?: { uid: string; admin?: boolean; moderator?: boolean } | null } = {},
) {
  if (init.actor !== undefined) h.actor = init.actor
  const headers = new Headers({ 'content-type': 'application/json' })
  if (init.bearer !== false) headers.set('authorization', 'Bearer test-token')
  if (init.origin) headers.set('origin', init.origin)
  return POST(new Request('http://127.0.0.1:8080/api/reports', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

function closeReport(id: string, body: unknown, actor: { uid: string; admin?: boolean; moderator?: boolean } | null = MOD) {
  h.actor = actor
  const headers = new Headers({
    'content-type': 'application/json',
    authorization: 'Bearer test-token',
  })
  return resolvePost(new Request(`http://127.0.0.1:8080/api/reports/${id}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) })
}

function audits() {
  return fake.all('audit_logs').map((s) => s.data()!)
}

describe('report document ids', () => {
  it('rejects path-like and reserved ids before they can be document paths', () => {
    expect(reportDocId('bad/uid', ID)).toBeNull()
    expect(reportDocId('..', ID)).toBeNull()
    expect(reportDocId('__proto__', ID)).toBeNull()
    expect(reportDocId('a'.repeat(129), ID)).toBeNull()
    expect(reportDocId(UID, `${ID}/admin`)).toBeNull()
    expect(reportDocId(UID, '../etc')).toBeNull()
    expect(isReportDocId('../audit_logs/x')).toBe(false)
    expect(isReportDocId(`${UID}_not-a-uuid`)).toBe(false)
    expect(isReportDocId(reportDocId(UID, ID)!)).toBe(true)
    expect(isSafeActorUid('a'.repeat(128))).toBe(true)
    expect(sanitizeSubmissionTarget(` ${ID} `)).toBe(ID)
    expect(sanitizeSubmissionTarget('../x')).toBe('')
    expect(sanitizeSubmissionTarget(['nope'])).toBe('')
  })

  it('builds a report link without leaking an id to signed-out visitors', () => {
    expect(publicReportHref(false, ID)).toBe('/auth')
    expect(publicReportHref(true, '../x')).toBe('/report')
    expect(publicReportHref(true, null)).toBe('/report')
    expect(publicReportHref(true, ID)).toBe(`/report?submission=${ID}`)
  })
})

describe('POST /api/reports', () => {
  it('rejects cookie calls with a missing or foreign Origin before writing', async () => {
    await seedSubmission(ID)
    const missing = await post({ submission_id: ID, reason: 'spam' }, { bearer: false, actor: REPORTER })
    expect(missing.status).toBe(403)
    const foreign = await post(
      { submission_id: ID, reason: 'spam' },
      { bearer: false, origin: 'https://evil.example', actor: REPORTER },
    )
    expect(foreign.status).toBe(403)
    expect(fake.all('reports')).toHaveLength(0)
    expect(fake.all('rate_limits')).toHaveLength(0)
  })

  it('allows a cookie call from an allowlisted origin and a bearer call without Origin', async () => {
    await seedSubmission(ID)
    const cookie = await post(
      { submission_id: ID, reason: 'spam' },
      { bearer: false, origin: 'https://writtenboard.com' },
    )
    expect(cookie.status).toBe(200)
    const again = await post({ submission_id: ID2, reason: 'hate' }, { bearer: true })
    expect(again.status).toBe(200)
  })

  it('requires authentication', async () => {
    const res = await post({ submission_id: ID, reason: 'spam' }, { actor: null })
    expect(res.status).toBe(401)
    expect(fake.all('reports')).toHaveLength(0)
  })

  it('rejects invalid targets, reasons, details, and unsafe uids without writing', async () => {
    await seedSubmission(ID)
    expect((await post({ submission_id: '../../rate_limits/x', reason: 'spam' })).status).toBe(400)
    expect((await post({ submission_id: ID, reason: 'Spam' })).status).toBe(400)
    expect((await post({ submission_id: ID, reason: 'spam', details: 'x'.repeat(1001) })).status).toBe(400)
    expect((await post('not-json')).status).toBe(400)
    expect((await post({ submission_id: ID, reason: 'spam' }, { actor: { uid: 'bad/uid' } })).status).toBe(400)
    expect((await post({ submission_id: ID, reason: 'spam' }, { actor: { uid: 'a'.repeat(129) } })).status).toBe(400)
    expect(fake.all('reports')).toHaveLength(0)
    expect(fake.all('rate_limits')).toHaveLength(0)
    expect(fake.peek(`submissions/${ID}`)?.contentText).toBe('hello-from-ada')
  })

  it('stores one open report and does not touch the submission rate-limit document', async () => {
    await seedSubmission(ID)
    const res = await post({ submission_id: ` ${ID} `, reason: 'copyright', details: '  owned by me  ' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, message: REPORT_RECEIVED_MESSAGE })
    expect(fake.peek(reportPath(UID, ID))).toMatchObject({
      reporterUid: UID,
      submissionId: ID,
      reason: 'copyright',
      details: 'owned by me',
      status: 'open',
    })
    expect(fake.peek(reportPath(UID, ID))).not.toHaveProperty('email')
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: 1 })
    expect(fake.peek(limitPath(UID))).not.toHaveProperty('details')
    expect(fake.peek(`rate_limits/${UID}`)).toBeUndefined()
  })

  it('returns the same confirmation for a missing submission, a real one, and a retry', async () => {
    await seedSubmission(ID)
    const missing = await post({ submission_id: uuid(9), reason: 'hate', details: 'private-detail' })
    const present = await post({ submission_id: ID, reason: 'spam', details: 'private-detail' })
    const retry = await post({ submission_id: ID, reason: 'violence', details: 'overwrite' })
    const missingBody = await missing.json()
    const presentBody = await present.json()
    const retryBody = await retry.json()
    expect(missing.status).toBe(200)
    expect(present.status).toBe(200)
    expect(retry.status).toBe(200)
    expect(missingBody).toEqual(presentBody)
    expect(retryBody).toEqual({ ok: true, message: REPORT_RECEIVED_MESSAGE })
    for (const body of [missingBody, presentBody, retryBody]) {
      const encoded = JSON.stringify(body)
      expect(encoded).not.toContain('hello-from-ada')
      expect(encoded).not.toContain('private-detail')
      expect(encoded).not.toContain(UID)
      expect(encoded).not.toContain('secret')
      expect(body).not.toHaveProperty('id')
    }
    expect(fake.all('reports')).toHaveLength(1)
    expect(fake.peek(reportPath(UID, ID))).toMatchObject({ reason: 'spam', details: 'private-detail' })
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: 2 })
  })

  it('charges the daily cap for unknown ids, keeps retries free, and stops at 20', async () => {
    await seedSubmission(ID)
    expect((await post({ submission_id: ID, reason: 'spam', details: 'first' })).status).toBe(200)
    expect((await post({ submission_id: ID, reason: 'hate', details: 'second' })).status).toBe(200)
    expect(fake.peek(reportPath(UID, ID))).toMatchObject({ reason: 'spam', details: 'first' })
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: 1 })

    for (let n = 1; n <= REPORTS_PER_DAY - 1; n++) {
      const res = await post({ submission_id: uuid(n), reason: 'spam' })
      expect(res.status).toBe(200)
    }
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: REPORTS_PER_DAY })
    expect(fake.all('reports')).toHaveLength(1)

    const atCap = await post({ submission_id: ID, reason: 'other', details: 'still first' })
    expect(atCap.status).toBe(200)
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: REPORTS_PER_DAY })
    expect(fake.peek(reportPath(UID, ID))).toMatchObject({ reason: 'spam', details: 'first' })

    const blocked = await post({ submission_id: uuid(REPORTS_PER_DAY + 5), reason: 'spam' })
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toMatchObject({ error: 'Report limit reached for today' })
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: REPORTS_PER_DAY })
    expect(fake.all('reports')).toHaveLength(1)

    h.actor = { uid: UID, admin: true }
    const adminBlocked = await post({ submission_id: uuid(REPORTS_PER_DAY + 6), reason: 'spam' })
    expect(adminBlocked.status).toBe(429)
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: REPORTS_PER_DAY })
  })

  it('resets the window after 24 hours', async () => {
    await fake.collection('rate_limits').doc(rateLimitDocId(UID)!).set({
      windowStart: Timestamp.fromMillis(Date.now() - 2 * DAY),
      count: REPORTS_PER_DAY,
    })
    await seedSubmission(ID)
    const res = await post({ submission_id: ID, reason: 'spam' })
    expect(res.status).toBe(200)
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: 1 })
    expect(fake.all('reports')).toHaveLength(1)
  })

  it('treats two overlapping creates as one report and one daily charge', async () => {
    await seedSubmission(ID)
    const [a, b] = await Promise.all([
      post({ submission_id: ID, reason: 'spam', details: 'a' }),
      post({ submission_id: ID, reason: 'hate', details: 'b' }),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(fake.all('reports')).toHaveLength(1)
    expect(fake.peek(limitPath(UID))).toMatchObject({ count: 1 })
    const stored = fake.peek(reportPath(UID, ID))
    expect(['spam', 'hate']).toContain(stored?.reason)
  })
})

describe('moderator review', () => {
  it('lists open reports with submission context and without private fields', async () => {
    await seedSubmission(ID)
    await fake.collection('reports').doc(reportDocId(UID, ID)!).set({
      reporterUid: UID,
      submissionId: ID,
      reason: 'spam',
      details: 'please look',
      status: 'open',
      createdAt: Timestamp.fromMillis(10),
    })
    await fake.collection('reports').doc(reportDocId(UID, ID2)!).set({
      reporterUid: UID,
      submissionId: ID2,
      reason: 'hate',
      details: '',
      status: 'open',
      createdAt: Timestamp.fromMillis(20),
    })
    await fake.collection('reports').doc(reportDocId('otherUser', ID)!).set({
      reporterUid: 'otherUser',
      submissionId: ID,
      reason: 'other',
      details: 'closed',
      status: 'resolved',
      createdAt: Timestamp.fromMillis(1),
    })

    h.actor = { uid: 'viewer' }
    expect((await GET(new Request('http://127.0.0.1:8080/api/reports', {
      headers: { authorization: 'Bearer test-token' },
    }))).status).toBe(403)

    h.actor = null
    expect((await GET(new Request('http://127.0.0.1:8080/api/reports'))).status).toBe(403)

    h.actor = MOD
    const res = await GET(new Request('http://127.0.0.1:8080/api/reports', {
      headers: { authorization: 'Bearer test-token' },
    }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.map((item: { submissionId: string }) => item.submissionId)).toEqual([ID, ID2])
    expect(body.items[0].submission).toMatchObject({
      found: true,
      type: 'text',
      status: 'approved',
      displayName: 'Ada',
      contentText: 'hello-from-ada',
    })
    expect(body.items[0].submission).not.toHaveProperty('storagePath')
    expect(body.items[0].submission).not.toHaveProperty('userId')
    expect(body.items[1].submission).toMatchObject({ found: false })
    const encoded = JSON.stringify(body)
    expect(encoded).not.toContain('submissions/secret/original')
    expect(encoded).not.toContain('owner-secret-uid')
    expect(encoded).not.toContain('@')
  })

  it('shows the on-air submission id only as a validated report target', async () => {
    await fake.collection('broadcast_queue').doc('playing-1').set({
      status: 'playing',
      submissionId: ID,
      type: 'text',
      displayName: 'Ada',
      storagePath: 'submissions/secret/original',
      createdAt: Timestamp.fromMillis(1),
    })
    const view = await getPublicQueueStatus()
    expect(view.nowShowing).toBe('text from @Ada')
    expect(view.nowShowing).not.toContain(ID)
    expect(view.onAirSubmissionId).toBe(ID)
    expect(JSON.stringify(view)).not.toContain('secret')

    await fake.collection('broadcast_queue').doc('playing-1').set({
      status: 'playing',
      submissionId: 'not-a-uuid',
      type: 'text',
      displayName: 'Ada',
      createdAt: Timestamp.fromMillis(1),
    })
    expect((await getPublicQueueStatus()).onAirSubmissionId).toBeNull()

    h.db = { collection() { throw new Error('down') } }
    expect(await getPublicQueueStatus()).toEqual({
      nowShowing: 'Nothing on air yet',
      upNext: 'The queue is open',
      onAirSubmissionId: null,
    })
  })

  it('resolves and dismisses in one transaction, and retries do not rewrite history', async () => {
    await seedSubmission(ID)
    await seedSubmission(ID2)
    expect((await post({ submission_id: ID, reason: 'spam', details: 'one' })).status).toBe(200)
    expect((await post({ submission_id: ID2, reason: 'hate', details: 'two' })).status).toBe(200)
    const first = reportDocId(UID, ID)!
    const second = reportDocId(UID, ID2)!

    const resolved = await closeReport(first, { status: 'resolved', notes: `  ${'n'.repeat(1000)}  ` })
    expect(resolved.status).toBe(200)
    expect(await resolved.json()).toEqual({ ok: true, alreadyClosed: false })
    expect(fake.peek(reportPath(UID, ID))).toMatchObject({
      status: 'resolved',
      notes: 'n'.repeat(1000),
      resolvedBy: 'mod-1',
    })
    expect(audits()).toEqual([expect.objectContaining({
      action: 'report_resolved',
      actorUid: 'mod-1',
      targetId: first,
      submissionId: ID,
      notes: 'n'.repeat(1000),
      previousStatus: 'open',
    })])

    const retry = await closeReport(first, { status: 'resolved', notes: 'second note' })
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({ ok: true, alreadyClosed: true })
    expect(fake.peek(reportPath(UID, ID))?.notes).toBe('n'.repeat(1000))
    expect(audits()).toHaveLength(1)

    const switched = await closeReport(first, { status: 'dismissed', notes: 'nope' })
    expect(switched.status).toBe(409)
    expect(fake.peek(reportPath(UID, ID))?.status).toBe('resolved')
    expect(audits()).toHaveLength(1)

    const dismissed = await closeReport(second, { status: 'dismissed', notes: 'not a violation' })
    expect(dismissed.status).toBe(200)
    expect(fake.peek(reportPath(UID, ID2))).toMatchObject({ status: 'dismissed', notes: 'not a violation' })
    expect(audits()).toHaveLength(2)
    expect(audits().map((a) => a.action).sort()).toEqual(['report_dismissed', 'report_resolved'])
  })

  it('rejects bad ids, long notes, missing reports, and non-staff without an audit entry', async () => {
    await seedSubmission(ID)
    expect((await post({ submission_id: ID, reason: 'spam' })).status).toBe(200)
    const id = reportDocId(UID, ID)!

    expect((await closeReport('../audit_logs/x', { status: 'resolved' })).status).toBe(400)
    expect((await closeReport(`${UID}_not-a-uuid`, { status: 'resolved' })).status).toBe(400)
    expect((await closeReport(id, { status: 'resolved', notes: 'n'.repeat(1001) })).status).toBe(400)
    expect((await closeReport(id, { status: 'closed' })).status).toBe(400)
    expect((await closeReport(id, { status: 'resolved' }, { uid: 'reporterA' })).status).toBe(403)
    expect((await closeReport(id, { status: 'resolved' }, null)).status).toBe(401)
    expect((await closeReport(reportDocId(UID, ID2)!, { status: 'dismissed' })).status).toBe(404)

    expect(fake.peek(reportPath(UID, ID))).toMatchObject({ status: 'open' })
    expect(fake.peek(reportPath(UID, ID))?.notes).toBeUndefined()
    expect(audits()).toHaveLength(0)
  })

  it('lets a moderator claim resolve a report', async () => {
    await seedSubmission(ID)
    await post({ submission_id: ID, reason: 'other' })
    const res = await closeReport(reportDocId(UID, ID)!, { status: 'dismissed' }, { uid: 'mod-2', moderator: true })
    expect(res.status).toBe(200)
    expect(fake.peek(reportPath(UID, ID))).toMatchObject({ status: 'dismissed', resolvedBy: 'mod-2' })
  })
})

describe('reporting UI, indexes, and docs', () => {
  it('keeps the report form accessible and the confirmation privacy-preserving', () => {
    const page = read('app/report/page.tsx')
    const client = read('app/report/client.tsx')
    expect(page).toContain('sanitizeSubmissionTarget')
    expect(page).toContain("redirect('/auth')")
    expect(client).toContain('htmlFor="submission-id"')
    expect(client).toContain('htmlFor="report-reason"')
    expect(client).toContain('htmlFor="report-details"')
    expect(client).toContain('Sending report…')
    expect(client).toContain('role="alert"')
    expect(client).toContain('role="status"')
    expect(client).toContain('aria-busy')
    expect(client).toContain('REPORT_RECEIVED_MESSAGE')
    expect(client).toContain('We do not confirm whether that submission exists')
    expect(client).toContain("if (phase === 'pending') return")
    expect(client).toContain('clientApiHeaders')
    expect(read('lib/firebase/api-headers.ts')).toContain('Authorization')
    expect(client).not.toContain('storagePath')
  })

  it('gives moderators context, bounded notes, and resolve or dismiss', () => {
    const admin = read('app/admin/client.tsx')
    const page = read('app/admin/page.tsx')
    expect(admin).toContain('htmlFor="report-notes"')
    expect(admin).toContain('Resolve report')
    expect(admin).toContain('Dismiss report')
    expect(admin).toContain('does not remove the submission from the air')
    expect(admin).toContain('Submission is not available.')
    expect(admin).toContain('REPORT_NOTES_MAX')
    expect(admin).toContain('isReportDocId')
    expect(page).toContain('loadOpenReports(db, 50)')
    expect(page).toContain('reportsError')
    expect(page).toContain('Could not load open reports')
    expect(read('app/api/reports/route.ts')).toContain('loadOpenReports(db, 100)')
  })

  it('checks ids and origin before document paths', () => {
    const post = read('app/api/reports/route.ts')
    expect(post.indexOf('assertReportOrigin(req)')).toBeLessThan(post.indexOf('await requireUser(req)'))
    expect(post.indexOf('reportDocId(')).toBeLessThan(post.indexOf(".collection('reports')"))
    expect(post.indexOf('rateLimitDocId(')).toBeLessThan(post.indexOf(".collection('rate_limits')"))
    expect(post.indexOf('isSubmissionId(')).toBeLessThan(post.indexOf(".collection('submissions')"))
    expect(post).toContain('tx.create')
    expect(post).not.toContain('.add(')

    const resolveSrc = read('app/api/reports/[id]/route.ts')
    expect(resolveSrc.indexOf('assertReportOrigin(req)')).toBeLessThan(resolveSrc.indexOf('await requireUser(req)'))
    expect(resolveSrc.indexOf('isReportDocId(id)')).toBeLessThan(resolveSrc.indexOf(".collection('reports')"))
    const tx = resolveSrc.indexOf('runTransaction')
    expect(resolveSrc.indexOf('audit_logs')).toBeGreaterThan(tx)
    expect(resolveSrc.indexOf('tx.update')).toBeGreaterThan(tx)
    expect(resolveSrc.indexOf('tx.create')).toBeGreaterThan(tx)
    expect(resolveSrc).not.toContain('.add(')
  })

  it('publishes the report entry points and the required index', () => {
    expect(read('components/nav/SiteNav.tsx')).toContain('href="/report"')
    expect(read('components/landing/LandingPage.tsx')).toContain('publicReportHref')
    expect(read('components/landing/LandingPage.tsx')).not.toContain('{onAirSubmissionId}')
    expect(read('app/(legal)/guidelines/page.tsx')).toContain('href="/report"')
    expect(read('app/(legal)/copyright/page.tsx')).toContain('href="/report"')
    expect(read('app/(legal)/contact/page.tsx')).toContain('href="/report"')
    expect(read('app/how-it-works/page.tsx')).toContain('href="/report"')
    expect(read('README.md')).toContain('Report received for review')
    expect(read('README.md')).toContain('reports (status ASC, createdAt ASC)')
    expect(read('docs/broadcast-ops.md')).toContain('Resolving or dismissing a report')

    const indexes = JSON.parse(read('firestore.indexes.json')) as {
      indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string; order: string }> }>
    }
    expect(indexes.indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        collectionGroup: 'reports',
        fields: [
          { fieldPath: 'status', order: 'ASCENDING' },
          { fieldPath: 'createdAt', order: 'ASCENDING' },
        ],
      }),
    ]))
    expect(read('firestore.rules')).toMatch(/match \/reports\/\{id\}[\s\S]*allow write: if false/)
  })

  it('leaves example secrets empty', () => {
    const env = read('.env.example')
    expect(env).toMatch(/^FIREBASE_PRIVATE_KEY=\s*$/m)
    expect(env).toMatch(/^OPENAI_API_KEY=\s*$/m)
    expect(env).toMatch(/^YOUTUBE_STREAM_KEY=\s*$/m)
    expect(env).toMatch(/^OBS_WEBSOCKET_PASSWORD=\s*$/m)
    expect(env).toMatch(/^CLEANUP_JOB_SECRET=\s*$/m)
    expect(env).not.toMatch(/BEGIN PRIVATE KEY/)
  })
})
