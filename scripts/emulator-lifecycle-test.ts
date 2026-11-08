/**
 * Automated lifecycle control tests against Firebase emulators only (dry-run, no ffmpeg).
 *
 * Isolation: must NOT import lib/firebase/admin and must NOT load .env.local.
 * Invoke only via scripts/emulator-lifecycle-test.ps1.
 *
 * Covers skip / pause / resume / revoke / lease / crash recovery against real Firestore
 * emulator semantics without racing short videos or writing recordings.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Timestamp } from 'firebase-admin/firestore'
import { assertLifecycleEmulatorLaunch, LIFECYCLE_ID_PREFIX } from './emulator-lifecycle-guard'

const isolation = assertLifecycleEmulatorLaunch(process.env)

type Check = { name: string; ok: boolean; detail?: string }
const results: Check[] = []

function check(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail })
  const mark = ok ? 'PASS' : 'FAIL'
  console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function main() {
  const { initializeApp, getApps, deleteApp } = await import('firebase-admin/app')
  const { getFirestore, FieldValue } = await import('firebase-admin/firestore')

  for (const app of getApps()) {
    if (app.name === '[DEFAULT]' || app.name.startsWith('emulator-life')) {
      await deleteApp(app).catch(() => undefined)
    }
  }

  const app = initializeApp(
    { projectId: isolation.projectId },
    `emulator-life-${randomUUID().slice(0, 8)}`,
  )
  const db = getFirestore(app)

  const { loadConfig } = await import('../workers/broadcast/config')
  const { BroadcastQueue } = await import('../workers/broadcast/queue')
  const { WorkerLease } = await import('../workers/broadcast/lease')
  const { Compositor, NullSink } = await import('../workers/broadcast/output')
  const { EMPTY_FRAME, playItem } = await import('../workers/broadcast/player')

  const workDir = mkdtempSync(path.join(tmpdir(), 'wb-emu-life-'))
  const cfg = loadConfig({
    BROADCAST_MODE: 'dry-run',
    BROADCAST_HOLD_MS: '2000',
    BROADCAST_FPS: '50',
    BROADCAST_WORK_DIR: workDir,
    BROADCAST_LEASE_TTL_MS: '10000',
  })
  const log = (m: string) => console.log(`[life] ${m}`)
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  const ids: string[] = []
  const parkedForeign: string[] = []

  async function seedText(label: string, userId = 'emu-life-user') {
    const id = `${LIFECYCLE_ID_PREFIX}${label}-${randomUUID().slice(0, 8)}`
    ids.push(id)
    await db.collection('submissions').doc(id).set({
      id,
      userId,
      displayName: 'EmulatorLife',
      type: 'text',
      contentText: `lifecycle ${label}`,
      storagePath: null,
      mimeType: null,
      status: 'approved',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    })
    await db.collection('broadcast_queue').doc(id).set({
      submissionId: id,
      userId,
      type: 'text',
      displayName: 'EmulatorLife',
      contentText: `lifecycle ${label}`,
      storagePath: null,
      status: 'queued',
      // Older than leftover seed rows so fairness still prefers our docs when unparked.
      createdAt: Timestamp.fromMillis(Date.now() - 120_000),
      updatedAt: FieldValue.serverTimestamp(),
    })
    return id
  }

  /** Park non-harness queued rows so leftover emulator seed data cannot steal claims. */
  async function parkForeignQueueItems() {
    const snap = await db.collection('broadcast_queue').where('status', '==', 'queued').limit(50).get()
    for (const doc of snap.docs) {
      if (doc.id.startsWith(LIFECYCLE_ID_PREFIX)) continue
      parkedForeign.push(doc.id)
      await doc.ref.set({
        notBefore: Timestamp.fromMillis(Date.now() + 86_400_000),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    }
  }

  async function claimOurs() {
    for (let i = 0; i < 20; i++) {
      const item = await queue.claimNext()
      if (!item) return null
      if (item.id.startsWith(LIFECYCLE_ID_PREFIX)) return item
      // Should be rare after parking; defer and continue.
      await db.collection('broadcast_queue').doc(item.id).set({
        status: 'queued',
        claimId: null,
        claimedBy: null,
        notBefore: Timestamp.fromMillis(Date.now() + 86_400_000),
        result: 'parked_by_lifecycle_harness',
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
      parkedForeign.push(item.id)
    }
    return null
  }

  async function cleanup() {
    for (const id of ids) {
      await db.collection('broadcast_queue').doc(id).delete().catch(() => undefined)
      await db.collection('submissions').doc(id).delete().catch(() => undefined)
    }
    // Restore parked seed items so the operator's prior emulator seed remains usable.
    for (const id of [...new Set(parkedForeign)]) {
      if (id.startsWith(LIFECYCLE_ID_PREFIX)) continue
      await db.collection('broadcast_queue').doc(id).set({
        notBefore: Timestamp.fromMillis(0),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true }).catch(() => undefined)
    }
    await db.collection('system').doc('broadcast_worker').delete().catch(() => undefined)
    rmSync(workDir, { recursive: true, force: true })
    await deleteApp(app).catch(() => undefined)
  }

  const compositor = new Compositor(cfg.fps, new NullSink(), EMPTY_FRAME)
  compositor.start()
  const queue = new BroadcastQueue(db, cfg, log)
  const deps = {
    cfg,
    db,
    bucket: () => ({ file: () => ({ createReadStream: () => { throw new Error('no storage in lifecycle dry-run') } }) }),
    compositor,
    log,
    onAir: async () => undefined,
  }

  try {
    await db.collection('system').doc('settings').set({
      ugcPaused: false,
      skipToken: 'life-baseline',
      currentSubmissionId: null,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    // Remove leftover harness docs from prior runs (prefix emu-life-).
    for (const col of ['broadcast_queue', 'submissions'] as const) {
      const snap = await db.collection(col).limit(100).get()
      for (const doc of snap.docs) {
        if (doc.id.startsWith(LIFECYCLE_ID_PREFIX)) {
          await doc.ref.delete().catch(() => undefined)
        }
      }
    }
    await parkForeignQueueItems()
    // Clear any leftover worker lease from a prior emulator record run.
    await db.collection('system').doc('broadcast_worker').delete().catch(() => undefined)

    // 1) Normal text completes
    {
      const id = await seedText('text-ok')
      const item = await claimOurs()
      check('emulator: claim text', item?.id === id, item?.id)
      const { outcome } = await playItem(deps, item!, 'life-baseline', new AbortController().signal)
      check('emulator: text completed', outcome === 'completed')
      await queue.finish(item!, outcome)
      const q = (await db.collection('broadcast_queue').doc(id).get()).data()
      const s = (await db.collection('submissions').doc(id).get()).data()
      check('emulator: text queue played_dry_run', q?.status === 'played' && q?.result === 'played_dry_run')
      check('emulator: text submission broadcast_dry_run', s?.status === 'broadcast_dry_run')
    }

    // 2) Skip during playback + next item
    {
      const a = await seedText('skip-a', 'emu-life-a')
      const b = await seedText('skip-b', 'emu-life-b')
      await db.collection('system').doc('settings').set({ skipToken: 'life-skip-0' }, { merge: true })
      const item = (await claimOurs())!
      const playing = playItem(deps, item, 'life-skip-0', new AbortController().signal)
      await sleep(120)
      await db.collection('system').doc('settings').set({ skipToken: 'life-skip-1' }, { merge: true })
      const { outcome } = await playing
      check('emulator: skip outcome', outcome === 'skipped')
      await queue.finish(item, outcome)
      const qa = (await db.collection('broadcast_queue').doc(item.id).get()).data()
      const sa = (await db.collection('submissions').doc(item.id).get()).data()
      check('emulator: skip queue status', qa?.status === 'skipped' && qa?.result === 'skipped')
      check('emulator: skip submission not broadcast', sa?.status === 'skipped')
      const next = await claimOurs()
      const expectedNext = item.id === a ? b : a
      check('emulator: skip advances to next', next?.id === expectedNext, next?.id)
      if (next) {
        const done = await playItem(deps, next, 'life-skip-1', new AbortController().signal)
        await queue.finish(next, done.outcome)
        check('emulator: next item after skip completed', done.outcome === 'completed')
      }
    }

    // 3) Pause / resume
    {
      const id = await seedText('pause')
      const item = (await claimOurs())!
      const playing = playItem(deps, item, 'life-skip-1', new AbortController().signal)
      await sleep(120)
      await db.collection('system').doc('settings').set({ ugcPaused: true }, { merge: true })
      const { outcome } = await playing
      check('emulator: pause interrupted', outcome === 'interrupted')
      await queue.finish(item, outcome)
      const q = (await db.collection('broadcast_queue').doc(id).get()).data()
      const s = (await db.collection('submissions').doc(id).get()).data()
      check('emulator: pause requeues', q?.status === 'queued' && q?.result === 'interrupted')
      check('emulator: pause keeps approved', s?.status === 'approved')

      await db.collection('system').doc('settings').set({ ugcPaused: false }, { merge: true })
      const again = await claimOurs()
      check('emulator: resume reclaims item', again?.id === id)
      if (again) {
        const { outcome: o2 } = await playItem(deps, again, 'life-skip-1', new AbortController().signal)
        await queue.finish(again, o2)
        check('emulator: resume completes', o2 === 'completed')
      }
    }

    // 4) Revoke during playback
    {
      const id = await seedText('revoke')
      const item = (await claimOurs())!
      check('emulator: revoke claimed expected id', item.id === id, item.id)
      const playing = playItem(deps, item, 'life-skip-1', new AbortController().signal)
      await sleep(200)
      await db.collection('submissions').doc(id).update({ status: 'revoked' })
      await db.collection('broadcast_queue').doc(id).set({
        status: 'cancelled',
        claimId: null,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
      const { outcome } = await playing
      check('emulator: revoke cancelled', outcome === 'cancelled', outcome)
      const aired = await queue.finish(item, outcome)
      // If the API already cancelled the queue row, finish is a fenced no-op (aired=false).
      check('emulator: revoke finish not aired', aired === false, String(aired))
      const s = (await db.collection('submissions').doc(id).get()).data()
      const q = (await db.collection('broadcast_queue').doc(id).get()).data()
      check('emulator: revoke stays revoked', s?.status === 'revoked')
      check('emulator: revoke queue cancelled', q?.status === 'cancelled')
      check('emulator: revoke not played/broadcast', q?.status !== 'played' && s?.status !== 'broadcast' && s?.status !== 'broadcast_dry_run')
    }

    // 5) Graceful abort (Ctrl+C analogue)
    {
      const id = await seedText('sigint')
      const item = (await claimOurs())!
      const ac = new AbortController()
      const playing = playItem(deps, item, 'life-skip-1', ac.signal)
      await sleep(100)
      ac.abort()
      const { outcome } = await playing
      check('emulator: sigint interrupted', outcome === 'interrupted')
      await queue.finish(item, outcome)
      const q = (await db.collection('broadcast_queue').doc(id).get()).data()
      check('emulator: sigint requeued', q?.status === 'queued' && q?.result === 'interrupted')
      // Remove so later scenarios (dual-claim) do not pick this interrupted row.
      await db.collection('broadcast_queue').doc(id).delete()
      await db.collection('submissions').doc(id).delete()
    }

    // 6) Lease: only one holder; release; recover after expiry.
    // The lease doc is shared with any concurrent emulator record worker. Clearing only
    // at harness start is not enough — a worker can reclaim during earlier scenarios.
    {
      const leaseRef = db.collection('system').doc('broadcast_worker')
      let leaseIsolated = false
      const pre = await leaseRef.get()
      if (!pre.exists) {
        leaseIsolated = true
        check('emulator: lease precondition clear', true, 'absent')
      } else {
        const owner = String(pre.data()?.ownerId || '')
        const exp = (pre.data()?.expiresAt as Timestamp | undefined)?.toMillis?.() ?? 0
        const externalLive = owner !== '' && !owner.startsWith('life-') && exp > Date.now()
        if (externalLive) {
          // Do not delete — that would steal a live record worker's lease.
          check(
            'emulator: lease precondition clear',
            false,
            `external owner=${owner} holds an unexpired lease; stop other emulator workers before lifecycle lease checks`,
          )
        } else {
          await leaseRef.delete()
          leaseIsolated = !(await leaseRef.get()).exists
          check(
            'emulator: lease precondition clear',
            leaseIsolated,
            leaseIsolated ? `cleared owner=${owner || '(none)'}` : 'delete did not remove lease doc',
          )
        }
      }

      if (leaseIsolated) {
        const a = new WorkerLease(db, { ...cfg, workerId: 'life-A' }, log)
        const b = new WorkerLease(db, { ...cfg, workerId: 'life-B' }, log)
        const gotA = await a.acquire()
        check(
          'emulator: lease A acquires',
          gotA.acquired === true,
          gotA.acquired ? undefined : `blocked by holder=${gotA.holder || '(unknown)'}`,
        )

        if (gotA.acquired) {
          const gotB = await b.acquire()
          check(
            'emulator: lease B blocked',
            gotB.acquired === false && gotB.holder === 'life-A',
            `acquired=${gotB.acquired} holder=${gotB.holder || '(none)'}`,
          )
          await a.release()
          const afterRelease = await leaseRef.get()
          check(
            'emulator: lease A released',
            !afterRelease.exists,
            afterRelease.exists ? `still owned by ${afterRelease.data()?.ownerId}` : undefined,
          )
          const gotB2 = await b.acquire()
          check(
            'emulator: lease B after release',
            gotB2.acquired === true,
            gotB2.acquired ? undefined : `blocked by holder=${gotB2.holder || '(unknown)'}`,
          )
          await b.release()
        }

        await leaseRef.delete().catch(() => undefined)
        const holder = new WorkerLease(db, { ...cfg, workerId: 'life-crash' }, log)
        const held = await holder.acquire()
        check('emulator: lease crash-holder acquires', held.acquired === true, held.acquired ? undefined : `holder=${held.holder}`)
        if (held.acquired) {
          // Simulate abrupt death: leave lease doc, expire it, do not release.
          await leaseRef.update({
            expiresAt: Timestamp.fromMillis(Date.now() - 1),
          })
          const takeover = new WorkerLease(db, { ...cfg, workerId: 'life-recovery' }, log)
          const recovered = await takeover.acquire()
          check(
            'emulator: lease recovered after expiry',
            recovered.acquired === true,
            recovered.acquired ? undefined : `holder=${recovered.holder || '(unknown)'}`,
          )
          await takeover.release()
        }
      }
    }

    // 7) Orphan playing recovery (crash mid-item)
    {
      const id = await seedText('orphan')
      await db.collection('broadcast_queue').doc(id).set({
        status: 'playing',
        claimId: 'dead-claim',
        attempts: 1,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
      await db.collection('system').doc('settings').set({ currentSubmissionId: id }, { merge: true })
      const recovered = await queue.recoverOrphans()
      check('emulator: orphan recovered', recovered >= 1)
      const q = (await db.collection('broadcast_queue').doc(id).get()).data()
      const settings = (await db.collection('system').doc('settings').get()).data()
      check('emulator: orphan requeued not completed', q?.status === 'queued' && q?.claimId == null)
      check('emulator: orphan cleared currentSubmissionId', settings?.currentSubmissionId == null)
      await db.collection('broadcast_queue').doc(id).delete()
      await db.collection('submissions').doc(id).delete()
    }

    // 8) Dual claim race on one item
    {
      const id = await seedText('dual')
      // Ensure only this harness row is claimable.
      const queued = await db.collection('broadcast_queue').where('status', '==', 'queued').limit(50).get()
      for (const doc of queued.docs) {
        if (doc.id === id) continue
        if (doc.id.startsWith(LIFECYCLE_ID_PREFIX)) {
          await doc.ref.delete()
        }
      }
      const q1 = new BroadcastQueue(db, { ...cfg, workerId: 'life-w1' }, log)
      const q2 = new BroadcastQueue(db, { ...cfg, workerId: 'life-w2' }, log)
      const [x, y] = await Promise.all([q1.claimNext(), q2.claimNext()])
      const ours = [x, y].filter((it): it is NonNullable<typeof it> => !!it && it.id.startsWith(LIFECYCLE_ID_PREFIX))
      check(
        'emulator: dual claim single winner',
        ours.length === 1 && ours[0]!.id === id && [x, y].filter(Boolean).length === 1,
        `ours=${ours.map((o) => o.id).join(',') || '(none)'} expected=${id} raw=${[x?.id, y?.id].join(',')}`,
      )
      if (ours[0]) await queue.finish(ours[0], 'interrupted')
    }
  } finally {
    compositor.stop()
    await cleanup()
  }

  const failed = results.filter((r) => !r.ok)
  console.log('')
  console.log(`emulator lifecycle: ${results.length - failed.length}/${results.length} passed`)
  if (failed.length) {
    console.error('Failures:')
    for (const f of failed) console.error(` - ${f.name}${f.detail ? `: ${f.detail}` : ''}`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
