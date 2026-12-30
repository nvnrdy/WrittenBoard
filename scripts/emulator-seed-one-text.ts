/**
 * Seed exactly ONE approved text submission into Firebase emulators.
 * Isolation: do not import lib/firebase/admin; do not load .env.local.
 * Invoke only after emulator env vars are forced by the caller.
 */
import { randomUUID } from 'node:crypto'
import { assertEmulatorIsolation, EMULATOR_PROJECT_ID } from './emulator-seed-broadcast-guard'

const isolation = assertEmulatorIsolation(process.env)

async function main() {
  const { initializeApp, getApps, deleteApp } = await import('firebase-admin/app')
  const { getFirestore, FieldValue, Timestamp } = await import('firebase-admin/firestore')

  for (const app of getApps()) {
    if (app.name === '[DEFAULT]' || app.name.startsWith('emulator-seed')) {
      await deleteApp(app).catch(() => undefined)
    }
  }

  const app = initializeApp(
    { projectId: isolation.projectId },
    `emulator-seed-one-text-${randomUUID().slice(0, 8)}`,
  )
  const db = getFirestore(app)

  const lease = await db.collection('system').doc('broadcast_worker').get()
  if (lease.exists) {
    const data = lease.data() || {}
    const expiresAt = (data.expiresAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
    if (data.ownerId && expiresAt > Date.now()) {
      console.error(`ACTIVE_LEASE ownerId=${data.ownerId} mode=${data.mode || '?'} expiresAt=${new Date(expiresAt).toISOString()}`)
      await deleteApp(app)
      process.exit(2)
    }
    console.log(`LEASE_FREE previousOwner=${data.ownerId || '(none)'} expired_or_empty=true`)
  } else {
    console.log('LEASE_FREE doc_missing=true')
  }

  // Cancel any leftover queued items so this test has exactly one claimable text.
  const queued = await db.collection('broadcast_queue').where('status', '==', 'queued').get()
  for (const doc of queued.docs) {
    await doc.ref.update({
      status: 'cancelled',
      result: 'cleared_for_stage2b_one_text',
      updatedAt: FieldValue.serverTimestamp(),
    })
  }
  if (queued.size) console.log(`cleared_prior_queued=${queued.size}`)

  const id = randomUUID()
  const userId = 'emulator-tester-uid'
  const displayName = 'EmulatorTester'
  const contentText = 'Stage 2B OBS preview — one approved text submission.'

  await db.collection('system').doc('settings').set({
    ugcPaused: false,
    currentSubmissionId: null,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })

  await db.collection('profiles').doc(userId).set({
    uid: userId,
    displayName,
    email: null,
    role: 'user',
    updatedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
  }, { merge: true })

  await db.collection('submissions').doc(id).create({
    id,
    userId,
    displayName,
    type: 'text',
    contentText,
    storagePath: null,
    mimeType: null,
    sizeBytes: null,
    durationSeconds: null,
    mediaReviewedAt: null,
    mediaReviewedBy: null,
    status: 'approved',
    moderatedBy: 'emulator-moderator',
    moderatedAt: Timestamp.now(),
    moderationReason: 'stage2b one-text seed',
    moderation: { state: 'manual_review', provider: 'manual', providerError: null },
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  })

  await db.collection('broadcast_queue').doc(id).set({
    submissionId: id,
    userId,
    type: 'text',
    displayName,
    storagePath: null,
    contentText,
    status: 'queued',
    attempts: 0,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  })

  const stillQueued = await db.collection('broadcast_queue').where('status', '==', 'queued').get()
  console.log(`SEED_OK project=${EMULATOR_PROJECT_ID}`)
  console.log(`submission_id=${id}`)
  console.log(`queue_id=${id}`)
  console.log(`type=text status=approved/queued`)
  console.log(`queued_count=${stillQueued.size}`)

  await deleteApp(app)
  if (stillQueued.size !== 1) {
    console.error(`expected exactly 1 queued item, found ${stillQueued.size}`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
