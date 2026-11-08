/**
 * Permanent revocation (takedown): /api/moderation/review action=revoke against an
 * in-memory Firestore, plus the broadcast worker paths that must respect it
 * (claim, playback cancellation, stale completion, retries, crash recovery).
 * No real Firebase, OBS or YouTube is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Timestamp, type Firestore } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'
import { REVOCABLE_STATUSES, isRevocableStatus, planRevokeQueueUpdate } from '../lib/moderation/revoke'
import { loadConfig, type WorkerConfig } from '../workers/broadcast/config'
import { BroadcastQueue } from '../workers/broadcast/queue'
import { Compositor, NullSink } from '../workers/broadcast/output'
import { EMPTY_FRAME, playItem, type PlayerDeps } from '../workers/broadcast/player'

const h = vi.hoisted(() => ({
  db: null as unknown,
  actor: null as null | Record<string, unknown>,
  deleted: [] as string[],
}))

vi.mock('@/lib/firebase/admin', () => ({
  get db() { return h.db },
  getBucket: () => ({ file: (p: string) => ({ delete: async () => { h.deleted.push(p) } }) }),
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

const ADMIN = { uid: 'admin-1', admin: true }
const silent = () => undefined
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ID = '11111111-1111-4111-8111-111111111111'
const ID2 = '22222222-2222-4222-8222-222222222222'

let fake: FakeFirestore
let db: Firestore
let cfg: WorkerConfig
let compositor: Compositor
let workDir: string

async function seed(id: string, opts: { status?: string; queueStatus?: string | null; storagePath?: string | null; type?: string } = {}) {
  const type = opts.type || 'text'
  await fake.collection('submissions').doc(id).set({
    userId: 'u1',
    displayName: 'CuriousComet482',
    type,
    contentText: type === 'text' ? 'hello' : null,
    storagePath: opts.storagePath ?? null,
    mimeType: type === 'image' ? 'image/png' : null,
    status: opts.status || 'approved',
  })
  if (opts.queueStatus !== null) {
    await fake.collection('broadcast_queue').doc(id).set({
      submissionId: id,
      userId: 'u1',
      type,
      status: opts.queueStatus || 'queued',
      createdAt: Timestamp.fromMillis(Date.now() - 60_000),
    })
  }
}

function revoke(id: string, extra: Record<string, unknown> = {}) {
  return POST(new Request('http://localhost/api/moderation/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ submission_id: id, action: 'revoke', reason: 'takedown', ...extra }),
  }))
}

function audits() {
  return fake.all('audit_logs').map((s) => s.data()!)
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

beforeEach(() => {
  fake = new FakeFirestore()
  db = fake as unknown as Firestore
  h.db = fake
  h.actor = ADMIN
  h.deleted = []
  workDir = mkdtempSync(path.join(tmpdir(), 'wb-revoke-'))
  cfg = loadConfig({ BROADCAST_MODE: 'dry-run', BROADCAST_HOLD_MS: '1000', BROADCAST_FPS: '50', BROADCAST_WORK_DIR: workDir })
  compositor = new Compositor(cfg.fps, new NullSink(), EMPTY_FRAME)
  compositor.start()
})

afterEach(() => {
  compositor.stop()
  rmSync(workDir, { recursive: true, force: true })
})

describe('revocable status rules', () => {
  it('covers approved and every previously aired status', () => {
    expect([...REVOCABLE_STATUSES].sort()).toEqual(['approved', 'broadcast', 'broadcast_dry_run', 'skipped'])
    for (const s of ['pending_moderation', 'rejected', 'revoked', undefined, 42]) expect(isRevocableStatus(s)).toBe(false)
  })

  it('cancels live queue entries and preserves history', () => {
    expect(planRevokeQueueUpdate({ exists: true, status: 'queued' })).toEqual({ status: 'cancelled', result: 'revoked' })
    expect(planRevokeQueueUpdate({ exists: true, status: 'playing' })).toEqual({ status: 'cancelled', result: 'revoked' })
    expect(planRevokeQueueUpdate({ exists: true, status: 'something_new' })).toEqual({ status: 'cancelled', result: 'revoked' })
    for (const s of ['played', 'skipped', 'cancelled', 'failed']) expect(planRevokeQueueUpdate({ exists: true, status: s })).toBeNull()
    expect(planRevokeQueueUpdate({ exists: false })).toBeNull()
  })
})

describe('POST /api/moderation/review action=revoke', () => {
  it('rejects unauthenticated callers', async () => {
    await seed(ID)
    h.actor = null
    const r = await revoke(ID)
    expect(r.status).toBe(401)
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'approved' })
  })

  it('rejects signed-in users without a staff claim', async () => {
    await seed(ID)
    h.actor = { uid: 'user-1' }
    const r = await revoke(ID)
    expect(r.status).toBe(403)
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'approved' })
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'queued' })
    expect(audits()).toHaveLength(0)
  })

  it('rejects malformed ids and unknown submissions', async () => {
    expect((await revoke('not-an-id')).status).toBe(400)
    expect((await revoke(ID)).status).toBe(404)
  })

  it('revokes an approved, queued item: cancels the queue entry, audits and purges media', async () => {
    await seed(ID, { type: 'image', storagePath: `submissions/${ID}/original` })
    const r = await revoke(ID)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true, status: 'revoked' })
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked', revokedFromStatus: 'approved', moderatedBy: 'admin-1', moderationReason: 'takedown', storagePath: null })
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled', result: 'revoked' })
    expect(h.deleted).toEqual([`submissions/${ID}/original`])
    expect(audits()).toEqual([expect.objectContaining({ action: 'submission_revoke', actorUid: 'admin-1', submissionId: ID, previousStatus: 'approved', queueStatus: 'queued' })])
  })

  it('allows moderators (staff) as well as admins', async () => {
    await seed(ID)
    h.actor = { uid: 'mod-1', moderator: true }
    expect((await revoke(ID)).status).toBe(200)
  })

  it.each([
    ['broadcast', 'played'],
    ['broadcast_dry_run', 'played'],
    ['skipped', 'skipped'],
    ['approved', 'played'], // obs / record modes keep the submission approved after airing
    ['approved', 'failed'],
  ])('revokes a previously aired %s submission and preserves queue history (%s)', async (status, queueStatus) => {
    await seed(ID, { status, queueStatus })
    const r = await revoke(ID)
    expect(r.status).toBe(200)
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked', revokedFromStatus: status })
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: queueStatus })
  })

  it('revokes an approved item that has no queue entry without creating one', async () => {
    await seed(ID, { queueStatus: null })
    expect((await revoke(ID)).status).toBe(200)
    expect(fake.peek(`broadcast_queue/${ID}`)).toBeUndefined()
  })

  it.each(['pending_moderation', 'rejected'])('refuses to revoke %s submissions', async (status) => {
    await seed(ID, { status, queueStatus: null })
    const r = await revoke(ID)
    expect(r.status).toBe(409)
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status })
    expect(audits()).toHaveLength(0)
  })

  it('is idempotent for already revoked submissions', async () => {
    await seed(ID)
    expect((await revoke(ID)).status).toBe(200)
    const before = fake.peek(`submissions/${ID}`)
    const r = await revoke(ID)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true, status: 'revoked', alreadyRevoked: true })
    expect(fake.peek(`submissions/${ID}`)).toEqual(before)
    expect(audits()).toHaveLength(1)
  })

  it('a repeated revoke cancels a queue entry that was somehow re-queued', async () => {
    await seed(ID, { status: 'revoked' })
    const r = await revoke(ID)
    expect(r.status).toBe(200)
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled', result: 'revoked' })
  })

  it('a revoked submission can never be approved again', async () => {
    await seed(ID)
    await revoke(ID)
    const r = await POST(new Request('http://localhost/api/moderation/review', {
      method: 'POST',
      body: JSON.stringify({ submission_id: ID, action: 'approve' }),
    }))
    expect(r.status).toBe(409)
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked' })
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled' })
  })
})

describe('revocation vs the broadcast worker', () => {
  it('a revoked queued item is never claimed', async () => {
    await seed(ID)
    await revoke(ID)
    const queue = new BroadcastQueue(db, cfg, silent)
    expect(await queue.claimNext()).toBeNull()
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked' })
  })

  it('revoking the playing item takes it off air and fences the stale completion', async () => {
    await seed(ID)
    const queue = new BroadcastQueue(db, cfg, silent)
    const item = (await queue.claimNext())!
    const started = Date.now()
    const playing = playItem(deps(), item, undefined, new AbortController().signal)
    await sleep(80)
    expect((await revoke(ID)).status).toBe(200)
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled', result: 'revoked' })

    const { outcome } = await playing
    expect(outcome).toBe('cancelled')
    expect(Date.now() - started).toBeLessThan(cfg.holdMs)
    expect(await queue.finish(item, outcome)).toBe(false)
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked' })
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled', result: 'revoked' })
  })

  it.each(['completed', 'skipped', 'failed', 'interrupted'] as const)(
    'a stale %s write after revoke changes nothing',
    async (outcome) => {
      await seed(ID)
      const queue = new BroadcastQueue(db, cfg, silent)
      const item = (await queue.claimNext())!
      await revoke(ID)
      expect(await queue.finish(item, outcome, 'late')).toBe(false)
      expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked' })
      expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled', result: 'revoked' })
      expect(await queue.claimNext()).toBeNull()
    },
  )

  it('completion that commits before the revoke is then overridden by the revoke', async () => {
    await seed(ID)
    const queue = new BroadcastQueue(db, cfg, silent)
    const item = (await queue.claimNext())!
    await queue.finish(item, 'completed')
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'broadcast_dry_run' })
    expect((await revoke(ID)).status).toBe(200)
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked', revokedFromStatus: 'broadcast_dry_run' })
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'played' })
  })

  it('revoke and finish racing in either order always leave the item revoked', async () => {
    for (const order of ['revoke-first', 'finish-first'] as const) {
      fake = new FakeFirestore(); db = fake as unknown as Firestore; h.db = fake
      await seed(ID)
      const queue = new BroadcastQueue(db, cfg, silent)
      const item = (await queue.claimNext())!
      const ops = order === 'revoke-first'
        ? [revoke(ID), queue.finish(item, 'completed')]
        : [queue.finish(item, 'completed'), revoke(ID)]
      await Promise.all(ops)
      expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked' })
      expect(await queue.claimNext()).toBeNull()
    }
  })

  it('crash recovery and retries cannot resurrect a revoked item', async () => {
    await seed(ID)
    await seed(ID2)
    const queue = new BroadcastQueue(db, cfg, silent)
    const a = (await queue.claimNext())!
    const b = (await queue.claimNext())!
    expect(new Set([a.id, b.id])).toEqual(new Set([ID, ID2]))
    // Worker dies with ID still `playing` but ID2 revoked mid-play is already cancelled.
    await revoke(ID2)
    // Simulate a stale requeue of ID2 (e.g. old retry write) and an orphaned ID.
    await fake.collection('broadcast_queue').doc(ID2).set({ status: 'queued', notBefore: null }, { merge: true })
    await queue.recoverOrphans()
    await revoke(ID)
    // Recovered ID is now queued again by recovery, but the revoke cancelled it.
    expect(fake.peek(`broadcast_queue/${ID}`)).toMatchObject({ status: 'cancelled' })
    expect(await queue.claimNext()).toBeNull()
    expect(fake.peek(`broadcast_queue/${ID2}`)).toMatchObject({ status: 'cancelled', result: 'not_approved_at_claim' })
    expect(fake.peek(`submissions/${ID}`)).toMatchObject({ status: 'revoked' })
    expect(fake.peek(`submissions/${ID2}`)).toMatchObject({ status: 'revoked' })
  })
})

describe('admin revoke UI', () => {
  const client = readFileSync(path.join(__dirname, '../app/admin/client.tsx'), 'utf8')
  const page = readFileSync(path.join(__dirname, '../app/admin/page.tsx'), 'utf8')

  it('exposes a Revoke action wired to the moderation API with confirmation', () => {
    expect(client).toMatch(/openAct\(s\.id, 'revoke', s\)/)
    expect(client).toContain('Revoke by submission ID')
    expect(client).toContain('This cannot be undone.')
    expect(client).toContain("'Revoking…'")
    expect(client).toContain('confirmError')
  })

  it('loads approved and aired submissions for revocation', () => {
    expect(page).toContain('REVOCABLE_STATUSES')
    expect(page).toContain('revocableError')
  })

  it('sends the notes typed at confirm time, not a stale value', () => {
    expect(client).toContain('confirm.onConfirm({ reason, duration })')
    expect(client).toContain('onConfirm: async ({ reason, duration })')
  })
})
