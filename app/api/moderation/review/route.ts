import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { db, getBucket } from '@/lib/firebase/admin'
import { requireUser, isModerator } from '@/lib/firebase/server-auth'
import { guardUserRequest } from '@/lib/firebase/request-guards'
import { isCanonicalSubmissionMediaPath } from '@/lib/media/upload-policy'
import { isRevocableStatus, planRevokeQueueUpdate } from '@/lib/moderation/revoke'

export const runtime = 'nodejs'

export async function POST(req: Request) {
  try {
    await guardUserRequest(req)
    const actor = await requireUser(req)
    if (!isModerator(actor)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    const body = await req.json()
    const id = body?.submission_id
    const action = body?.action
    const reason = typeof body?.reason === 'string' ? body.reason.slice(0, 500) : ''
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      return NextResponse.json({ error: 'Invalid moderation request' }, { status: 400 })
    }
    if (!['approve', 'reject', 'revoke', 'mark_media_reviewed'].includes(action)) {
      return NextResponse.json({ error: 'Invalid moderation request' }, { status: 400 })
    }

    const ref = db.collection('submissions').doc(id)
    const queueRef = db.collection('broadcast_queue').doc(id)
    let shouldDeleteMedia = false
    let alreadyRevoked = false
    let finalStatus: string | null = null

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      if (!snap.exists) throw Object.assign(new Error('Submission not found'), { status: 404 })
      const current = snap.data()!

      if (action === 'revoke') {
        // Read the queue entry before any write (Firestore transaction rule).
        const queueSnap = await tx.get(queueRef)
        const queueUpdate = planRevokeQueueUpdate({ exists: queueSnap.exists, status: queueSnap.data()?.status })
        if (current.status === 'revoked') {
          // Idempotent: a repeated revoke succeeds without a new audit entry, but still
          // makes sure no live queue entry remains and retries media cleanup.
          alreadyRevoked = true
          finalStatus = 'revoked'
          shouldDeleteMedia = true
          if (queueUpdate) tx.update(queueRef, { ...queueUpdate, updatedAt: FieldValue.serverTimestamp() })
          return
        }
        if (!isRevocableStatus(current.status)) {
          throw Object.assign(new Error('Only approved, aired or skipped content can be revoked'), { status: 409 })
        }
        finalStatus = 'revoked'
        shouldDeleteMedia = true
        tx.update(ref, {
          status: 'revoked',
          revokedFromStatus: current.status,
          moderatedBy: actor.uid,
          moderatedAt: FieldValue.serverTimestamp(),
          moderationReason: reason,
          updatedAt: FieldValue.serverTimestamp(),
        })
        tx.create(db.collection('audit_logs').doc(), {
          actorUid: actor.uid,
          action: 'submission_revoke',
          submissionId: id,
          previousStatus: current.status,
          queueStatus: queueSnap.data()?.status ?? null,
          reason,
          createdAt: FieldValue.serverTimestamp(),
        })
        // Cancelling a queued/playing entry stops it being claimed and makes a worker
        // currently playing it abort; its later finish() is fenced and writes nothing.
        if (queueUpdate) {
          tx.update(queueRef, {
            ...queueUpdate,
            cancelledAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          })
        }
        return
      }

      if (action === 'mark_media_reviewed') {
        if (current.type === 'text') throw Object.assign(new Error('Text submissions do not need media review'), { status: 400 })
        if (!current.storagePath) throw Object.assign(new Error('Submission has no media'), { status: 400 })
        let durationSeconds = current.durationSeconds
        if (typeof body?.durationSeconds === 'number' && body.durationSeconds > 0 && body.durationSeconds <= 15) {
          durationSeconds = body.durationSeconds
        }
        if (current.type === 'video' && !(typeof durationSeconds === 'number' && durationSeconds <= 15)) {
          throw Object.assign(new Error('Provide a verified durationSeconds (<=15) after previewing the video'), { status: 409 })
        }
        tx.update(ref, {
          mediaReviewedAt: FieldValue.serverTimestamp(),
          mediaReviewedBy: actor.uid,
          ...(durationSeconds != null ? { durationSeconds } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        })
        const audit = db.collection('audit_logs').doc()
        tx.create(audit, {
          actorUid: actor.uid,
          action: 'submission_media_reviewed',
          submissionId: id,
          reason,
          createdAt: FieldValue.serverTimestamp(),
        })
        return
      }

      if (action === 'approve') {
        if (current.status !== 'pending_moderation') throw Object.assign(new Error('Only pending submissions can be approved'), { status: 409 })
        if (current.type !== 'text' && !current.mediaReviewedAt) {
          throw Object.assign(new Error('Preview and mark media as reviewed before approving'), { status: 409 })
        }
        if (current.type === 'video' && !(typeof current.durationSeconds === 'number' && current.durationSeconds <= 15)) {
          throw Object.assign(new Error('Video approval requires verified duration of 15 seconds or less'), { status: 409 })
        }
      }
      if (action === 'reject' && current.status !== 'pending_moderation') {
        throw Object.assign(new Error('Only pending submissions can be rejected'), { status: 409 })
      }

      const status = action === 'approve' ? 'approved' : 'rejected'
      finalStatus = status
      shouldDeleteMedia = action === 'reject'
      tx.update(ref, {
        status,
        moderatedBy: actor.uid,
        moderatedAt: FieldValue.serverTimestamp(),
        moderationReason: reason,
        updatedAt: FieldValue.serverTimestamp(),
      })
      const audit = db.collection('audit_logs').doc()
      tx.create(audit, {
        actorUid: actor.uid,
        action: `submission_${action}`,
        submissionId: id,
        reason,
        createdAt: FieldValue.serverTimestamp(),
      })
      if (action === 'approve') {
        tx.set(queueRef, {
          submissionId: id,
          userId: current.userId,
          type: current.type,
          displayName: current.displayName,
          storagePath: current.storagePath || null,
          contentText: current.contentText || null,
          status: 'queued',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        })
      } else {
        tx.set(queueRef, { submissionId: id, status: 'cancelled', updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      }
    })

    if (shouldDeleteMedia) {
      try {
        const snap = await ref.get()
        const path = snap.data()?.storagePath
        if (isCanonicalSubmissionMediaPath(path, id)) {
          await getBucket().file(path).delete({ ignoreNotFound: true })
          await ref.update({ storagePath: null, mediaPurgedAt: FieldValue.serverTimestamp() })
        }
      } catch { /* best effort cleanup */ }
    }

    return NextResponse.json({ ok: true, ...(finalStatus ? { status: finalStatus } : {}), ...(alreadyRevoked ? { alreadyRevoked: true } : {}) })
  } catch (e: any) {
    return NextResponse.json({ error: e.status ? e.message : 'Moderation action failed' }, { status: e.status || 500 })
  }
}
