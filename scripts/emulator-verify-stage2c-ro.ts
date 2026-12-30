/**
 * READ-ONLY Stage 2C verification against Firebase emulators only.
 */
import { initializeApp, deleteApp, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { assertEmulatorIsolation } from './emulator-seed-broadcast-guard'

const EXPECTED = [
  { id: '33763e88-cec7-4e50-9767-4febe43cbc42', type: 'text', title: 'text-short' },
  { id: 'a58062a7-84d0-4f1d-a4e2-2f82c07d511f', type: 'text', title: 'text-long' },
  { id: '89f13f4b-c6ca-4a82-a600-47d2b71a8bc5', type: 'image', title: 'image-png' },
  { id: '41acee31-c8dc-4484-8208-a154256eb0ec', type: 'video', title: 'video-6s' },
  { id: 'bd204500-b060-43eb-abb1-ff5fa1fdbe9a', type: 'video', title: 'video-20s' },
] as const

async function main() {
  const isolation = assertEmulatorIsolation(process.env)
  for (const app of getApps()) {
    if (app.name.startsWith('ro-verify')) await deleteApp(app).catch(() => undefined)
  }
  const app = initializeApp({ projectId: isolation.projectId }, `ro-verify-2c-${Date.now()}`)
  const db = getFirestore(app)

  const lease = await db.collection('system').doc('broadcast_worker').get()
  const l = lease.exists ? lease.data()! : null
  const leaseExpires = (l?.expiresAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
  const leaseActive = !!(l?.ownerId && leaseExpires > Date.now())

  const rows = []
  for (const exp of EXPECTED) {
    const [qSnap, sSnap] = await Promise.all([
      db.collection('broadcast_queue').doc(exp.id).get(),
      db.collection('submissions').doc(exp.id).get(),
    ])
    const q = qSnap.exists ? qSnap.data()! : null
    const s = sSnap.exists ? sSnap.data()! : null
    const playingAt = (q?.playingAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? null
    const finishedAt = (q?.finishedAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? null
    rows.push({
      title: exp.title,
      expectedType: exp.type,
      id: exp.id,
      queue: q
        ? {
            status: q.status,
            result: q.result,
            claimId: q.claimId ?? null,
            attempts: q.attempts ?? null,
            type: q.type ?? null,
            playingAt: playingAt ? new Date(playingAt).toISOString() : null,
            finishedAt: finishedAt ? new Date(finishedAt).toISOString() : null,
            wallMs: playingAt && finishedAt ? finishedAt - playingAt : null,
            lastError: q.lastError ?? null,
          }
        : null,
      submission: s
        ? {
            status: s.status,
            lastBroadcastResult: s.lastBroadcastResult ?? null,
            type: s.type ?? null,
            durationSeconds: s.durationSeconds ?? null,
          }
        : null,
      checks: {
        queuePlayed: q?.status === 'played',
        queuePlayedObs: q?.result === 'played_obs',
        claimNull: q?.claimId == null,
        attemptsOne: Number(q?.attempts) === 1,
        subApproved: s?.status === 'approved',
        subPlayedObs: s?.lastBroadcastResult === 'played_obs',
        subNotBroadcast: s?.status !== 'broadcast',
        typeMatch: (s?.type || q?.type) === exp.type,
      },
    })
  }

  const queuedLeft = await db.collection('broadcast_queue').where('status', '==', 'queued').get()
  const playingLeft = await db.collection('broadcast_queue').where('status', '==', 'playing').get()
  const failed = await db.collection('broadcast_queue').where('status', '==', 'failed').get()

  console.log(JSON.stringify({
    isolation: {
      projectId: isolation.projectId,
      firestoreHost: isolation.firestoreHost,
      storageHost: isolation.storageHost,
    },
    lease: l
      ? {
          ownerId: l.ownerId ?? null,
          mode: l.mode ?? null,
          expiresAt: leaseExpires ? new Date(leaseExpires).toISOString() : null,
          active: leaseActive,
        }
      : { missing: true, active: false },
    rows,
    extras: {
      stillQueued: queuedLeft.size,
      stillPlaying: playingLeft.size,
      failedCount: failed.size,
      failedIds: failed.docs.map((d) => d.id),
    },
  }, null, 2))

  await deleteApp(app)

  const allOk = rows.every((r) => Object.values(r.checks).every(Boolean)) && !leaseActive
  process.exit(allOk ? 0 : 1)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
