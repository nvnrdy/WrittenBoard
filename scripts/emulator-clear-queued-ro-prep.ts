/**
 * Emulator-only prep: confirm lease free and cancel leftover queued items
 * so the next seed creates exactly five claimable rows.
 * Does not load .env.local. Does not start the worker.
 */
import { randomUUID } from 'node:crypto'
import { assertEmulatorIsolation } from './emulator-seed-broadcast-guard'

const isolation = assertEmulatorIsolation(process.env)

async function main() {
  const { initializeApp, getApps, deleteApp } = await import('firebase-admin/app')
  const { getFirestore, FieldValue } = await import('firebase-admin/firestore')

  for (const app of getApps()) {
    if (app.name === '[DEFAULT]' || app.name.startsWith('emulator-')) {
      await deleteApp(app).catch(() => undefined)
    }
  }

  const app = initializeApp({ projectId: isolation.projectId }, `emulator-clear-${randomUUID().slice(0, 8)}`)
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
    console.log(`LEASE_FREE previousOwner=${data.ownerId || '(none)'}`)
  } else {
    console.log('LEASE_FREE doc_missing=true')
  }

  const queued = await db.collection('broadcast_queue').where('status', '==', 'queued').get()
  let cleared = 0
  for (const doc of queued.docs) {
    await doc.ref.update({
      status: 'cancelled',
      result: 'cleared_for_stage2c_five_item',
      updatedAt: FieldValue.serverTimestamp(),
    })
    cleared++
  }
  console.log(`cleared_prior_queued=${cleared}`)

  await db.collection('system').doc('settings').set({
    ugcPaused: false,
    currentSubmissionId: null,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })

  await deleteApp(app)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
