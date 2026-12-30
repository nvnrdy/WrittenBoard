import { NextResponse } from 'next/server'
import {
  CLEANUP_PENDING_LIMIT,
  CLEANUP_SUBMISSION_LIMIT,
  REJECTED_MEDIA_RETENTION_MS,
  cleanupActor,
  cleanupSecretMatches,
  executeMediaCleanup,
  parseCleanupDryRun,
  planMediaCleanup,
} from './cleanup'
import { assertCleanupHandler, cleanupRequestIsDryRun, type Env } from './safeguards'

function updatedAtMs(value: unknown): number {
  if (value && typeof value === 'object' && 'toMillis' in value && typeof value.toMillis === 'function') {
    return value.toMillis()
  }
  return Number.NaN
}

/**
 * Deletes rejected/revoked canonical media older than 30 days and abandoned
 * pending uploads older than 24 hours. Unsafe configuration returns 503 before
 * Firebase Admin is imported.
 */
export async function handleCleanup(req: Request, env: Env) {
  try {
    assertCleanupHandler(env)
    const url = new URL(req.url)
    const requestedDryRun = parseCleanupDryRun(await req.text(), url.search)
    const dryRun = cleanupRequestIsDryRun(env, requestedDryRun)
    const { FieldValue, Timestamp } = await import('firebase-admin/firestore')
    const { db, getBucket } = await import('../firebase/admin')
    const { requireUser, isModerator } = await import('../firebase/server-auth')
    const { guardUserRequest } = await import('../firebase/request-guards')

    let actorUid = 'cleanup-job'
    if (!cleanupSecretMatches(env.CLEANUP_JOB_SECRET, req.headers.get('x-cleanup-secret'))) {
      await guardUserRequest(req)
      const actor = await requireUser(req)
      if (!cleanupActor({ secretOk: false, moderator: isModerator(actor) })) {
        throw Object.assign(new Error('Forbidden'), { status: 403 })
      }
      actorUid = actor.uid
    }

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
          actorUid,
          action: 'media_cleanup',
          meta,
          createdAt: FieldValue.serverTimestamp(),
        })
      },
    }, { dryRun })

    return NextResponse.json(result)
  } catch (e: any) {
    return NextResponse.json({ error: e.status ? e.message : 'Cleanup failed' }, { status: e.status || 500 })
  }
}
