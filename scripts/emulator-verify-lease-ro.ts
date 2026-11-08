/**
 * READ-ONLY lease inspection against Firestore emulator only.
 */
import { initializeApp, deleteApp, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { assertEmulatorIsolation } from './emulator-seed-broadcast-guard'

async function main() {
  const isolation = assertEmulatorIsolation(process.env)
  for (const app of getApps()) {
    if (app.name.startsWith('ro-lease')) await deleteApp(app).catch(() => undefined)
  }
  const app = initializeApp({ projectId: isolation.projectId }, `ro-lease-${Date.now()}`)
  const db = getFirestore(app)
  const snap = await db.collection('system').doc('broadcast_worker').get()
  const now = Date.now()

  if (!snap.exists) {
    console.log(JSON.stringify({
      projectId: isolation.projectId,
      firestoreHost: isolation.firestoreHost,
      exists: false,
      state: 'missing',
      active: false,
      renewing: false,
      now: new Date(now).toISOString(),
    }, null, 2))
    await deleteApp(app)
    process.exit(0)
  }

  const d = snap.data() || {}
  const expiresAt = (d.expiresAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
  const renewedAt = (d.renewedAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
  const active = !!(d.ownerId && expiresAt > now)
  const state = !d.ownerId ? 'released' : expiresAt <= now ? 'expired' : 'active'

  // Sample twice ~2s apart to detect renewal (expiresAt advancing).
  await new Promise((r) => setTimeout(r, 2200))
  const snap2 = await db.collection('system').doc('broadcast_worker').get()
  const d2 = snap2.exists ? snap2.data() || {} : {}
  const expiresAt2 = (d2.expiresAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
  const renewing = expiresAt2 > expiresAt + 500

  console.log(JSON.stringify({
    projectId: isolation.projectId,
    firestoreHost: isolation.firestoreHost,
    exists: true,
    state,
    active: !!(d2.ownerId && expiresAt2 > Date.now()),
    renewing,
    ownerId: d.ownerId ?? null,
    mode: d.mode ?? null,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    expiresAtAfterWait: expiresAt2 ? new Date(expiresAt2).toISOString() : null,
    renewedAt: renewedAt ? new Date(renewedAt).toISOString() : null,
    now: new Date(now).toISOString(),
    msPastExpiry: expiresAt ? now - expiresAt : null,
  }, null, 2))

  await deleteApp(app)
  process.exit(active || renewing ? 1 : 0)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
