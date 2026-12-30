/**
 * Seed Firestore + Storage emulators with approved submissions + broadcast_queue rows.
 *
 * Isolation: this file must NOT import lib/firebase/admin and must NOT load .env.local.
 * Invoke only via scripts/emulator-seed-broadcast.ps1 which sets emulator env vars first.
 */
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  assertEmulatorIsolation,
  EMULATOR_PROJECT_ID,
  EMULATOR_STORAGE_BUCKET,
} from './emulator-seed-broadcast-guard'

// Env must already be set by the PowerShell wrapper before this module loads.
const isolation = assertEmulatorIsolation(process.env)

async function main() {
  // Dynamic import after isolation assert so firebase-admin sees emulator hosts.
  const { initializeApp, getApps, deleteApp } = await import('firebase-admin/app')
  const { getFirestore, FieldValue, Timestamp } = await import('firebase-admin/firestore')
  const { getStorage } = await import('firebase-admin/storage')

  // Prefer a uniquely named app so we never reuse a production app instance if one exists.
  for (const app of getApps()) {
    if (app.name === '[DEFAULT]' || app.name.startsWith('emulator-seed')) {
      await deleteApp(app).catch(() => undefined)
    }
  }

  const app = initializeApp(
    {
      projectId: isolation.projectId,
      storageBucket: isolation.bucket || EMULATOR_STORAGE_BUCKET,
    },
    `emulator-seed-${randomUUID().slice(0, 8)}`,
  )

  const db = getFirestore(app)
  const bucket = getStorage(app).bucket(isolation.bucket || EMULATOR_STORAGE_BUCKET)

  const mediaDir = process.env.WB_TEST_MEDIA_DIR?.trim()
    || path.join(process.env.USERPROFILE || process.env.HOME || '', 'wb-test', 'media')

  const files = {
    image: path.join(mediaDir, 'test.png'),
    videoOk: path.join(mediaDir, 'clip6s.mp4'),
    videoLong: path.join(mediaDir, 'clip20s.mp4'),
  }
  for (const [label, filePath] of Object.entries(files)) {
    try {
      await fs.access(filePath)
    } catch {
      throw new Error(`Missing test media (${label}): ${filePath}`)
    }
  }

  const userId = 'emulator-tester-uid'
  const displayName = 'EmulatorTester'
  const now = FieldValue.serverTimestamp()

  await db.collection('system').doc('settings').set({
    ugcPaused: false,
    currentSubmissionId: null,
    updatedAt: now,
  }, { merge: true })

  await db.collection('profiles').doc(userId).set({
    uid: userId,
    displayName,
    email: null,
    role: 'user',
    updatedAt: now,
    createdAt: now,
  }, { merge: true })

  type SeedSpec =
    | { kind: 'text'; title: string; content: string }
    | { kind: 'image' | 'video'; title: string; filePath: string; mimeType: string; durationSeconds: number | null }

  const specs: SeedSpec[] = [
    { kind: 'text', title: 'text-short', content: 'Hello from the emulator seed — short greeting for WrittenBoard.' },
    {
      kind: 'text',
      title: 'text-long',
      content: ('WrittenBoard emulator long message. ').repeat(12).slice(0, 500),
    },
    { kind: 'image', title: 'image-png', filePath: files.image, mimeType: 'image/png', durationSeconds: null },
    { kind: 'video', title: 'video-6s', filePath: files.videoOk, mimeType: 'video/mp4', durationSeconds: 6 },
    // Intentionally longer than the 15s product cap — useful for worker handling tests.
    { kind: 'video', title: 'video-20s', filePath: files.videoLong, mimeType: 'video/mp4', durationSeconds: 20 },
  ]

  const created: Array<{ id: string; type: string; title: string; storagePath: string | null }> = []

  for (const spec of specs) {
    const id = randomUUID()
    let storagePath: string | null = null
    let mimeType: string | null = null
    let sizeBytes: number | null = null
    let contentText: string | null = null
    let durationSeconds: number | null = null
    let type: 'text' | 'image' | 'video' = 'text'

    if (spec.kind === 'text') {
      type = 'text'
      contentText = spec.content
    } else {
      type = spec.kind
      mimeType = spec.mimeType
      durationSeconds = spec.durationSeconds
      const buf = await fs.readFile(spec.filePath)
      sizeBytes = buf.length
      storagePath = `submissions/${id}/original`
      // Upload with contentType metadata so getMetadata()-style reads work in emulator.
      const file = bucket.file(storagePath)
      await file.save(buf, {
        resumable: false,
        metadata: { contentType: mimeType },
        validation: false,
      })
      // Touch a cheap checksum log (not a secret) for operator confidence.
      const sha = createHash('sha256').update(buf).digest('hex').slice(0, 12)
      console.log(`uploaded ${spec.title} -> gs://${isolation.bucket}/${storagePath} sha256=${sha}… bytes=${sizeBytes}`)
    }

    await db.collection('submissions').doc(id).create({
      id,
      userId,
      displayName,
      type,
      contentText,
      storagePath,
      mimeType,
      sizeBytes,
      durationSeconds,
      mediaReviewedAt: type === 'text' ? null : Timestamp.now(),
      mediaReviewedBy: type === 'text' ? null : 'emulator-moderator',
      status: 'approved',
      moderatedBy: 'emulator-moderator',
      moderatedAt: Timestamp.now(),
      moderationReason: 'emulator seed',
      moderation: {
        state: 'manual_review',
        provider: 'manual',
        providerError: null,
      },
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    })

    await db.collection('broadcast_queue').doc(id).set({
      submissionId: id,
      userId,
      type,
      displayName,
      storagePath,
      contentText,
      status: 'queued',
      attempts: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    })

    created.push({ id, type, title: spec.title, storagePath })
  }

  console.log('')
  console.log(`Emulator seed OK — project=${EMULATOR_PROJECT_ID}`)
  console.log(`Firestore emulator=${isolation.firestoreHost}`)
  console.log(`Storage emulator=${isolation.storageHost} bucket=${isolation.bucket}`)
  console.log('')
  console.log('Created submissions + queue rows:')
  for (const row of created) {
    console.log(`- ${row.title}  id=${row.id}  type=${row.type}  storage=${row.storagePath || '(text)'}`)
  }

  const queueSnap = await db.collection('broadcast_queue').where('status', '==', 'queued').orderBy('createdAt', 'asc').get()
  console.log('')
  console.log(`broadcast_queue (queued): ${queueSnap.size}`)
  for (const doc of queueSnap.docs) {
    const d = doc.data()
    console.log(`- ${doc.id}  type=${d.type}  user=${d.displayName}  status=${d.status}`)
  }

  await deleteApp(app)
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err)
  console.error(message)
  process.exit(1)
})
