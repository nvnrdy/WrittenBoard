/**
 * READ-ONLY Stage 2B verification against Firebase emulators only.
 * Does not mutate data. Does not load .env.local.
 */
import { initializeApp, deleteApp, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { assertEmulatorIsolation } from './emulator-seed-broadcast-guard'

const TARGET_ID = process.env.WB_VERIFY_QUEUE_ID || 'baca0aa5-4c4a-4c83-acdf-5fec4b47562a'

async function main() {
  const isolation = assertEmulatorIsolation(process.env)
  for (const app of getApps()) {
    if (app.name.startsWith('ro-verify')) await deleteApp(app).catch(() => undefined)
  }
  const app = initializeApp({ projectId: isolation.projectId }, `ro-verify-${Date.now()}`)
  const db = getFirestore(app)

  const [queue, sub, lease] = await Promise.all([
    db.collection('broadcast_queue').doc(TARGET_ID).get(),
    db.collection('submissions').doc(TARGET_ID).get(),
    db.collection('system').doc('broadcast_worker').get(),
  ])

  const q = queue.exists ? queue.data()! : null
  const s = sub.exists ? sub.data()! : null
  const l = lease.exists ? lease.data()! : null
  const now = Date.now()
  const leaseExpires = (l?.expiresAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
  const leaseActive = !!(l?.ownerId && leaseExpires > now)

  const checks = {
    queueStatusPlayed: q?.status === 'played',
    queueResultPlayedObs: q?.result === 'played_obs',
    submissionApproved: s?.status === 'approved',
    submissionNotBroadcast: s?.status !== 'broadcast',
    leaseReleasedOrExpired: !leaseActive,
  }

  console.log(JSON.stringify({
    isolation: {
      projectId: isolation.projectId,
      firestoreHost: isolation.firestoreHost,
      storageHost: isolation.storageHost,
    },
    id: TARGET_ID,
    queue: q
      ? {
          status: q.status,
          result: q.result,
          claimId: q.claimId ?? null,
          attempts: q.attempts ?? null,
          lastError: q.lastError ?? null,
        }
      : null,
    submission: s
      ? {
          status: s.status,
          lastBroadcastResult: s.lastBroadcastResult ?? null,
          type: s.type ?? null,
        }
      : null,
    lease: l
      ? {
          ownerId: l.ownerId ?? null,
          mode: l.mode ?? null,
          expiresAt: leaseExpires ? new Date(leaseExpires).toISOString() : null,
          active: leaseActive,
        }
      : { missing: true, active: false },
    checks,
  }, null, 2))

  await deleteApp(app)

  const allPass = Object.values(checks).every(Boolean)
  process.exit(allPass ? 0 : 1)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
