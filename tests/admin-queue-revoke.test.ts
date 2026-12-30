/**
 * F1 regression: whatever is on air must stay listed in the admin console with a
 * confirmation-backed Revoke action, regardless of its submission age or the
 * 50-item Approved & aired list. Uses an in-memory Firestore; no real Firebase,
 * OBS or YouTube is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Timestamp, type Firestore } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'
import { isRevocableStatus, queueStatusLabel } from '../lib/moderation/revoke'
import { ADMIN_QUEUED_LIMIT, loadAdminQueue } from '../lib/moderation/admin-queue'
import { loadConfig, type WorkerConfig } from '../workers/broadcast/config'
import { BroadcastQueue } from '../workers/broadcast/queue'
import { Compositor, NullSink } from '../workers/broadcast/output'
import { EMPTY_FRAME, playItem, type PlayerDeps } from '../workers/broadcast/player'

const h = vi.hoisted(() => ({
  db: null as unknown,
  actor: null as null | Record<string, unknown>,
}))

vi.mock('@/lib/firebase/admin', () => ({
  get db() { return h.db },
  getBucket: () => ({ file: () => ({ delete: async () => undefined }) }),
}))

vi.mock('@/lib/firebase/server-auth', () => ({
  requireUser: async () => {
    if (!h.actor) throw Object.assign(new Error('Authentication required'), { status: 401 })
    return h.actor
  },
  isModerator: (u: Record<string, unknown>) => u.admin === true || u.moderator === true,
  assertCookieAuthenticatedOrigin() {},
  assertSameOrigin() {},
}))

const { POST } = await import('../app/api/moderation/review/route')

const silent = () => undefined
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ID = '11111111-1111-4111-8111-111111111111'
const ID2 = '22222222-2222-4222-8222-222222222222'
const DAY = 86_400_000
const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`

let fake: FakeFirestore
let db: Firestore
let cfg: WorkerConfig
let compositor: Compositor
let workDir: string

async function seed(id: string, opts: { status?: string; queueStatus?: string; ageMs?: number; queueDocId?: string } = {}) {
  const at = Timestamp.fromMillis(Date.now() - (opts.ageMs ?? 60_000))
  await fake.collection('submissions').doc(id).set({
    userId: 'u1', displayName: 'CuriousComet482', type: 'text', contentText: 'hello',
    storagePath: null, status: opts.status || 'approved', updatedAt: at,
  })
  await fake.collection('broadcast_queue').doc(opts.queueDocId || id).set({
    submissionId: id, userId: 'u1', type: 'text', status: opts.queueStatus || 'queued', createdAt: at,
  })
}

function revoke(id: string, actor: Record<string, unknown> | null = { uid: 'admin-1', admin: true }) {
  h.actor = actor
  return POST(new Request('http://localhost/api/moderation/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ submission_id: id, action: 'revoke', reason: 'takedown' }),
  }))
}

function deps(): PlayerDeps {
  return {
    cfg,
    db,
    bucket: () => ({ file: () => ({ createReadStream: () => { throw new Error('no media in test') } }) }) as never,
    compositor,
    log: silent,
    onAir: async () => undefined,
  }
}

/** Mirrors the Approved & aired query: latest 50 revocable submissions by updatedAt desc. */
function approvedAndAiredIds() {
  return fake.all('submissions')
    .filter((d) => isRevocableStatus(d.data()?.status))
    .sort((a, b) => (b.data()!.updatedAt as Timestamp).toMillis() - (a.data()!.updatedAt as Timestamp).toMillis())
    .slice(0, 50)
    .map((d) => d.id)
}

/** An item approved a day ago is on air; 60 newer aired items and >50 queued items exist. */
async function seedOldPlayingBehindNewerItems() {
  await seed(ID, { ageMs: DAY })
  for (let i = 1; i <= 60; i++) {
    await fake.collection('submissions').doc(uuid(i)).set({
      userId: 'u2', displayName: 'Other', type: 'text', contentText: `aired ${i}`,
      status: 'broadcast_dry_run', updatedAt: Timestamp.fromMillis(Date.now() - i * 1000),
    })
  }
  const queue = new BroadcastQueue(db, cfg, silent)
  const item = (await queue.claimNext())!
  expect(item.submissionId).toBe(ID)
  for (let i = 100; i < 100 + ADMIN_QUEUED_LIMIT + 5; i++) await seed(uuid(i), { ageMs: 1000 })
  return { queue, item }
}

beforeEach(() => {
  fake = new FakeFirestore()
  db = fake as unknown as Firestore
  h.db = fake
  h.actor = null
  workDir = mkdtempSync(path.join(tmpdir(), 'wb-admin-queue-'))
  cfg = loadConfig({ BROADCAST_MODE: 'dry-run', BROADCAST_HOLD_MS: '1000', BROADCAST_FPS: '50', BROADCAST_WORK_DIR: workDir })
  compositor = new Compositor(cfg.fps, new NullSink(), EMPTY_FRAME)
  compositor.start()
})

afterEach(() => {
  compositor.stop()
  rmSync(workDir, { recursive: true, force: true })
})

describe('loadAdminQueue', () => {
  it('lists the playing entry even when its submission is older than the 50-item Approved & aired list', async () => {
    const { item } = await seedOldPlayingBehindNewerItems()
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'playing' })
    // Claiming does not touch submission updatedAt, so the list cannot show it.
    expect((fake.peek(`submissions/${ID}`)!.updatedAt as Timestamp).toMillis()).toBeLessThan(Date.now() - DAY + 5_000)
    expect(approvedAndAiredIds()).not.toContain(ID)

    const view = await loadAdminQueue(db)
    expect(view.queueError).toBeNull()
    expect(view.queue[0]).toMatchObject({ id: item.id, submissionId: ID, status: 'playing' })
    expect(view.queue.filter((q) => q.status === 'playing')).toHaveLength(1)
    expect(view.queue.filter((q) => q.status === 'queued')).toHaveLength(ADMIN_QUEUED_LIMIT)
    // JSON-safe for the client component.
    expect(typeof view.queue[0].playingAt).toBe('string')
    expect(typeof view.queue[1].createdAt).toBe('string')
    expect(() => JSON.stringify(view)).not.toThrow()
  })

  it('revoking the listed playing entry cancels playback through the existing backend', async () => {
    const { queue, item } = await seedOldPlayingBehindNewerItems()
    const started = Date.now()
    const playing = playItem(deps(), item, undefined, new AbortController().signal)
    await sleep(50)
    const target = (await loadAdminQueue(db)).queue.find((q) => q.status === 'playing')!
    expect(target.submissionId).toBe(ID)
    expect((await revoke(target.submissionId)).status).toBe(200)
    expect((await playing).outcome).toBe('cancelled')
    expect(Date.now() - started).toBeLessThan(cfg.holdMs)
    expect(await queue.finish(item, 'completed')).toBe(false)
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled', result: 'revoked' })
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked' })
    const after = await loadAdminQueue(db)
    expect(after.queue.some((q) => q.submissionId === ID)).toBe(false)
  })

  it('revoking a listed queued entry cancels it so it is never claimed', async () => {
    await seed(ID2)
    const target = (await loadAdminQueue(db)).queue.find((q) => q.status === 'queued')!
    expect(target.submissionId).toBe(ID2)
    expect((await revoke(target.submissionId)).status).toBe(200)
    expect(fake.peek(`broadcast_queue/${ID2}`)).toMatchObject({ status: 'cancelled', result: 'revoked' })
    expect(await new BroadcastQueue(db, cfg, silent).claimNext()).toBeNull()
    expect((await loadAdminQueue(db)).queue).toEqual([])
  })

  it('listing a playing entry does not bypass staff authorization on revoke', async () => {
    await seed(ID, { queueStatus: 'playing' })
    const target = (await loadAdminQueue(db)).queue[0]
    expect((await revoke(target.submissionId, { uid: 'user-1' })).status).toBe(403)
    expect((await revoke(target.submissionId, null)).status).toBe(401)
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'playing' })
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'approved' })
  })

  it('distinguishes queued from playing, puts playing first and keys revoke by submission id', async () => {
    await seed(ID2, { queueDocId: 'queue-doc-2', ageMs: DAY })
    await seed(ID, { queueStatus: 'playing', ageMs: 1000 })
    // Terminal history is not listed.
    await seed(uuid(7), { queueStatus: 'played' })
    await seed(uuid(8), { queueStatus: 'cancelled' })
    const view = await loadAdminQueue(db)
    expect(view.queue.map((q) => [q.id, q.submissionId, q.status])).toEqual([
      [ID, ID, 'playing'],
      ['queue-doc-2', ID2, 'queued'],
    ])
    expect(queueStatusLabel('playing')).toBe('On air now')
    expect(queueStatusLabel('queued')).toBe('Queued')
  })

  it('degrades gracefully when a queue query fails', async () => {
    await seed(ID, { queueStatus: 'playing' })
    await seed(ID2)
    const failing = (failOn: string[]) => ({
      collection: (name: string) => {
        const col = fake.collection(name)
        return {
          where: (f: string, op: string, v: unknown) => {
            if (failOn.includes(String(v))) {
              const boom = { get: async () => { throw new Error('FAILED_PRECONDITION: index') } }
              return { ...boom, limit: () => boom, orderBy: () => ({ limit: () => boom }) }
            }
            return col.where(f, op, v)
          },
        }
      },
    }) as unknown as Firestore

    const queuedDown = await loadAdminQueue(failing(['queued']))
    expect(queuedDown.queue).toEqual([expect.objectContaining({ submissionId: ID, status: 'playing' })])
    expect(queuedDown.queueError).toMatch(/Revoke by submission ID/)

    const playingDown = await loadAdminQueue(failing(['playing']))
    expect(playingDown.queue).toEqual([expect.objectContaining({ submissionId: ID2, status: 'queued' })])
    expect(playingDown.queueError).toMatch(/currently on air/)

    const allDown = await loadAdminQueue(failing(['playing', 'queued']))
    expect(allDown.queue).toEqual([])
    expect(allDown.queueError).toMatch(/Revoke by submission ID/)
  })
})

describe('admin queue UI', () => {
  const client = readFileSync(path.join(__dirname, '../app/admin/client.tsx'), 'utf8')
  const page = readFileSync(path.join(__dirname, '../app/admin/page.tsx'), 'utf8')
  const queueBlock = client.slice(client.indexOf('Broadcast queue</h2>'), client.indexOf('Queue is empty.'))

  it('page loads playing and queued entries via loadAdminQueue instead of a queued-only query', () => {
    expect(page).toContain('loadAdminQueue(db)')
    expect(page).toContain('queue={queueView.queue}')
    expect(page).toContain('queueError={queueView.queueError}')
    expect(page).not.toContain("where('status', '==', 'queued')")
    // Revoke-by-ID and the Approved & aired fallback are kept.
    expect(page).toContain('revocableError')
    expect(client).toContain('Revoke by submission ID')
  })

  it('every queue row, queued or playing, opens the revoke confirmation keyed by submission id', () => {
    // The Revoke button is not filtered by status; only rows revoked in this session hide it.
    expect(queueBlock).toContain('{!isRevoked && (')
    expect(queueBlock).toContain("openAct(submissionId, 'revoke', { ...q, id: submissionId })")
    expect(queueBlock).toContain("'Revoking…'")
    expect(queueBlock).toContain('queueStatusLabel(q.status)')
    expect(queueBlock).toContain("q.status === 'playing'")
    expect(queueBlock).toContain('{queueError && <p role="alert"')
    // openAct only opens the confirmation; the API is called from onConfirm.
    const openAct = client.slice(client.indexOf('function openAct'), client.indexOf('async function preview'))
    expect(openAct).toContain('setConfirm({')
    expect(openAct).toContain("danger: action === 'reject' || action === 'revoke'")
    expect(openAct.indexOf("call('/api/moderation/review'")).toBeGreaterThan(openAct.indexOf('onConfirm: async'))
  })

  it('client does not import the Firestore-backed loader', () => {
    expect(client).not.toContain('admin-queue')
  })
})
