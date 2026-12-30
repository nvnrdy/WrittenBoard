/**
 * Bounded media cleanup for a later owner-operated job.
 * Validates the environment before importing Firebase Admin. Default is dry-run.
 * Does not load a local env file.
 */
import { assertCleanupScript } from '../lib/ops/safeguards'
import {
  CLEANUP_PENDING_LIMIT,
  CLEANUP_SUBMISSION_LIMIT,
  REJECTED_MEDIA_RETENTION_MS,
  executeMediaCleanup,
  planMediaCleanup,
} from '../lib/ops/cleanup'

function updatedAtMs(value: unknown): number {
  if (value && typeof value === 'object' && 'toMillis' in value && typeof value.toMillis === 'function') {
    return value.toMillis()
  }
  return Number.NaN
}

async function main() {
  const decision = assertCleanupScript(process.env)
  const { FieldValue, Timestamp } = await import('firebase-admin/firestore')
  const { db, getBucket } = await import('../lib/firebase/admin')
  const nowMs = Date.now()
  const bucket = getBucket()
  const rejected = await db.collection('submissions')
    .where('status', 'in', ['rejected', 'revoked'])
    .where('updatedAt', '<=', Timestamp.fromMillis(nowMs - REJECTED_MEDIA_RETENTION_MS))
    .limit(CLEANUP_SUBMISSION_LIMIT)
    .get()
  const [pendingFiles] = await bucket.getFiles({ prefix: 'pending-uploads/', maxResults: CLEANUP_PENDING_LIMIT })
  const pending: { name: string; timeCreatedMs: number }[] = []
  for (const file of pendingFiles) {
    const [meta] = await file.getMetadata()
    pending.push({
      name: file.name,
      timeCreatedMs: new Date(meta.timeCreated || 0).getTime(),
    })
  }
  const plan = planMediaCleanup({
    submissions: rejected.docs.map((doc) => {
      const data = doc.data()
      return {
        id: doc.id,
        status: data.status,
        updatedAtMs: updatedAtMs(data.updatedAt),
        storagePath: data.storagePath,
      }
    }),
    pending,
      nowMs,
    })
  const result = await executeMediaCleanup(plan, {
    deleteObject: async (path) => {
      await bucket.file(path).delete({ ignoreNotFound: true })
    },
    markPurged: async (id) => {
      await db.collection('submissions').doc(id).update({
        storagePath: null,
        mediaPurgedAt: FieldValue.serverTimestamp(),
      })
    },
    writeAudit: async (meta) => {
      await db.collection('audit_logs').add({
        actorUid: 'cleanup-script',
        action: 'media_cleanup',
        meta,
        createdAt: FieldValue.serverTimestamp(),
      })
    },
  }, { dryRun: decision.dryRun })
  console.log(JSON.stringify(result))
}

main().catch((e) => {
  const message = e instanceof Error ? e.message : 'Cleanup failed'
  console.error(message)
  process.exit(1)
})
