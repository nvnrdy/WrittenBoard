import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { randomUUID } from 'node:crypto'
import { db, getBucket } from '@/lib/firebase/admin'
import { isAdmin, requireUser } from '@/lib/firebase/server-auth'
import { textSubmissionSchema } from '@/lib/validation'
import { moderateText } from '@/lib/moderation/provider'
import { guardUserRequest } from '@/lib/firebase/request-guards'
import { assertFinalizedUpload } from '@/lib/media/finalize'
import { assertOwnedPendingPath, canonicalSubmissionMediaPath, normalizeMime } from '@/lib/media/upload-policy'
import { assertAllowedMedia, parseMp4DurationSeconds } from '@/lib/media/signatures'

export const runtime = 'nodejs'

const DAY = 24 * 60 * 60 * 1000

type StoredObjectMeta = {
  generation?: string | number
  size?: string | number
  contentType?: string
  crc32c?: string
  md5Hash?: string
}

type ValidatedObject = {
  size: number
  crc32c?: string
  md5Hash?: string
}

/** GCS generations are positive int64s. Refuse values that Number() cannot round-trip. */
function requireGeneration(value: unknown): number {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^[1-9]\d*$/.test(value)
      ? Number(value)
      : NaN
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    throw Object.assign(new Error('Upload changed during validation'), { status: 409 })
  }
  if (typeof value === 'string' && String(numeric) !== value) {
    throw Object.assign(new Error('Upload changed during validation'), { status: 409 })
  }
  return numeric
}

function storageCode(err: unknown): number | null {
  const code = (err as { code?: number | string } | null)?.code
  if (code === 404 || code === '404') return 404
  if (code === 412 || code === '412') return 412
  return null
}

function isPreconditionFailure(err: unknown): boolean {
  if (storageCode(err) === 412) return true
  const message = (err as { message?: unknown } | null)?.message
  return typeof message === 'string' && /precondition/i.test(message)
}

/** A lost rewrite response is safe to accept only when the destination is the validated bytes. */
function sameValidatedBytes(actual: StoredObjectMeta, expected: ValidatedObject): boolean {
  if (Number(actual.size) !== expected.size) return false
  if (expected.crc32c && actual.crc32c && actual.crc32c !== expected.crc32c) return false
  if (expected.md5Hash && actual.md5Hash && actual.md5Hash !== expected.md5Hash) return false
  const crcOk = Boolean(expected.crc32c && actual.crc32c === expected.crc32c)
  const md5Ok = Boolean(expected.md5Hash && actual.md5Hash === expected.md5Hash)
  return crcOk || md5Ok
}

/** objects.rewrite returns `{ resource }` rather than the object metadata itself. */
function objectFromCopyResponse(apiResponse: unknown): StoredObjectMeta {
  if (!apiResponse || typeof apiResponse !== 'object') return {}
  const body = apiResponse as { resource?: unknown }
  if (body.resource && typeof body.resource === 'object') return body.resource as StoredObjectMeta
  return apiResponse as StoredObjectMeta
}

function copyResponseAgrees(response: StoredObjectMeta, expected: ValidatedObject): boolean {
  if (response.size != null && response.size !== '' && Number(response.size) !== expected.size) return false
  if (response.crc32c && expected.crc32c && response.crc32c !== expected.crc32c) return false
  if (response.md5Hash && expected.md5Hash && response.md5Hash !== expected.md5Hash) return false
  return true
}

function changedDuringValidation(err: unknown): Error {
  const code = storageCode(err)
  if (code === 404 || code === 412) {
    return Object.assign(new Error('Upload changed during validation'), { status: 409 })
  }
  return err instanceof Error ? err : new Error('Could not submit content')
}

export async function POST(req: Request) {
  let stagedPath: string | null = null
  let copiedPath: string | null = null
  try {
    await guardUserRequest(req)
    const user = await requireUser(req)
    const body = await req.json()
    const type = body?.type
    if (!['text', 'image', 'video'].includes(type)) {
      return NextResponse.json({ error: 'Invalid submission type' }, { status: 400 })
    }

    const profileRef = db.collection('profiles').doc(user.uid)
    const profileSnap = await profileRef.get()
    const profile = profileSnap.data()
    if (!profile?.displayName) {
      return NextResponse.json({ error: 'Choose a nickname before submitting.' }, { status: 400 })
    }

    const id = randomUUID()
    const now = Date.now()
    const limitRef = db.collection('rate_limits').doc(user.uid)
    let contentText: string | null = null
    let storagePath: string | null = null
    let mimeType: string | null = null
    let sizeBytes: number | null = null
    let durationSeconds: number | null = null
    let moderation: { pass: boolean; error?: string | null; provider?: string } = {
      pass: false,
      error: 'Manual review required',
      provider: process.env.MODERATION_PROVIDER || 'manual',
    }

    // Reserve the daily slot BEFORE calling external moderation or touching media.
    // Verified administrators skip quota reservation; pause still applies to everyone.
    const quotaExempt = isAdmin(user)
    let quotaReserved = false
    await db.runTransaction(async (tx) => {
      const settingsSnap = await tx.get(db.collection('system').doc('settings'))
      if (settingsSnap.data()?.ugcPaused === true) {
        throw Object.assign(new Error('Submissions are temporarily paused'), { status: 503 })
      }
      if (quotaExempt) return
      const rateSnap = await tx.get(limitRef)
      const last = rateSnap.data()?.windowStart?.toMillis?.() || 0
      const count = last > now - DAY ? Number(rateSnap.data()?.count || 0) : 0
      if (count >= 3) throw Object.assign(new Error('Daily submission limit reached'), { status: 429 })
      tx.set(limitRef, {
        windowStart: last > now - DAY ? rateSnap.data()?.windowStart : FieldValue.serverTimestamp(),
        count: count + 1,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    })
    quotaReserved = !quotaExempt

    try {
      if (type === 'text') {
        const parsed = textSubmissionSchema.safeParse({ type, content: body.content })
        if (!parsed.success) throw Object.assign(new Error('Text must contain 1–500 characters.'), { status: 400 })
        contentText = parsed.data.content
        const result = await moderateText(contentText)
        moderation = {
          pass: result.pass,
          error: result.error || (result.pass ? null : 'Flagged for manual review'),
          provider: process.env.MODERATION_PROVIDER || 'manual',
        }
      } else {
        const requestedPath = body?.storagePath
        if (typeof requestedPath !== 'string') {
          throw Object.assign(new Error('Invalid upload path'), { status: 400 })
        }
        assertOwnedPendingPath(requestedPath, user.uid)
        stagedPath = requestedPath
        const live = getBucket().file(requestedPath)
        const [exists] = await live.exists()
        if (!exists) throw Object.assign(new Error('Upload not found'), { status: 400 })
        const [liveMeta] = await live.getMetadata()
        // Metadata, bytes, and the canonical rewrite all use this generation.
        // File({ generation }) selects it for download and sets sourceGeneration on copy.
        const generation = requireGeneration(liveMeta.generation)
        const pinned = getBucket().file(requestedPath, { generation })
        let meta: StoredObjectMeta
        try {
          const [pinnedMeta] = await pinned.getMetadata()
          meta = pinnedMeta
        } catch (err) {
          throw changedDuringValidation(err)
        }
        if (requireGeneration(meta.generation) !== generation) {
          throw Object.assign(new Error('Upload changed during validation'), { status: 409 })
        }
        const size = Number(meta.size)
        const declaredMime = normalizeMime(String(meta.contentType || ''))
        // Reject oversized objects before they are pulled into memory.
        assertAllowedMedia(type, declaredMime, size)
        const [buf] = await pinned.download()
        const finalized = assertFinalizedUpload({
          kind: type,
          uid: user.uid,
          path: requestedPath,
          declaredMime,
          byteLength: size,
          bytes: buf,
        })
        if (type === 'video') {
          if (finalized.mime === 'video/mp4') {
            durationSeconds = parseMp4DurationSeconds(buf)
            if (durationSeconds == null) throw Object.assign(new Error('Could not determine video duration'), { status: 400 })
            if (durationSeconds > 15.05) throw Object.assign(new Error('Videos must be 15 seconds or shorter'), { status: 400 })
          } else {
            // WebM duration requires a demuxer; keep pending until a moderator/ffmpeg probe confirms.
            durationSeconds = null
          }
        }
        const validated: ValidatedObject = {
          size: finalized.size,
          ...(meta.crc32c ? { crc32c: meta.crc32c } : {}),
          ...(meta.md5Hash ? { md5Hash: meta.md5Hash } : {}),
        }
        const destPath = canonicalSubmissionMediaPath(id)
        if (!destPath) throw Object.assign(new Error('Invalid upload path'), { status: 400 })
        const dest = getBucket().file(destPath)
        let copiedMeta: StoredObjectMeta
        try {
          // ifGenerationMatch 0 fails if canonical media already exists, so a retry
          // cannot overwrite it with a different object. A 412 after a successful
          // rewrite is accepted only when the destination bytes match this generation.
          const [, apiResponse] = await pinned.copy(dest, {
            preconditionOpts: { ifGenerationMatch: 0 },
          })
          copiedMeta = objectFromCopyResponse(apiResponse)
        } catch (err) {
          if (!isPreconditionFailure(err)) throw changedDuringValidation(err)
          let existing: StoredObjectMeta
          try {
            const [destMeta] = await dest.getMetadata()
            existing = destMeta
          } catch (readErr) {
            throw changedDuringValidation(readErr)
          }
          if (!sameValidatedBytes(existing, validated)) {
            throw Object.assign(new Error('Upload changed during validation'), { status: 409 })
          }
          copiedMeta = existing
        }
        if (!copyResponseAgrees(copiedMeta, validated)) {
          copiedPath = destPath
          throw Object.assign(new Error('Upload changed during validation'), { status: 409 })
        }
        copiedPath = destPath
        const destGeneration = (() => {
          try { return requireGeneration(copiedMeta.generation) } catch { return null }
        })()
        const metaTarget = destGeneration == null ? dest : getBucket().file(destPath, { generation: destGeneration })
        await metaTarget.setMetadata({
          contentType: finalized.mime,
          contentDisposition: 'inline',
          cacheControl: 'private, max-age=0, no-store',
        })
        await pinned.delete({ ignoreNotFound: true })
        stagedPath = null
        storagePath = destPath
        mimeType = finalized.mime
        sizeBytes = finalized.size
      }

      await db.collection('submissions').doc(id).create({
        id,
        userId: user.uid,
        displayName: profile.displayName,
        type,
        contentText,
        storagePath,
        mimeType,
        sizeBytes,
        durationSeconds,
        mediaReviewedAt: null,
        status: 'pending_moderation',
        moderation: {
          state: moderation.pass ? 'auto_pass_pending_human' : 'manual_review',
          provider: moderation.provider,
          providerError: moderation.error || null,
        },
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      })
      copiedPath = null

      return NextResponse.json({ ok: true, id, status: 'pending_moderation' }, { status: 201 })
    } catch (inner: any) {
      // Roll back the reserved daily slot only when this request reserved one.
      if (quotaReserved) {
        try {
          await db.runTransaction(async (tx) => {
            const rateSnap = await tx.get(limitRef)
            const last = rateSnap.data()?.windowStart?.toMillis?.() || 0
            const count = last > now - DAY ? Number(rateSnap.data()?.count || 0) : 0
            tx.set(limitRef, {
              count: Math.max(0, count - 1),
              updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true })
          })
        } catch { /* best effort */ }
      }
      if (stagedPath) {
        try { await getBucket().file(stagedPath).delete({ ignoreNotFound: true }) } catch { /* best effort */ }
      }
      if (copiedPath) {
        try { await getBucket().file(copiedPath).delete({ ignoreNotFound: true }) } catch { /* best effort */ }
      }
      throw inner
    }
  } catch (e: any) {
    return NextResponse.json({ error: e.status ? e.message : 'Could not submit content' }, { status: e.status || 500 })
  }
}

export async function GET(req: Request) {
  try {
    await guardUserRequest(req)
    const user = await requireUser(req)
    const snap = await db.collection('submissions').where('userId', '==', user.uid).orderBy('createdAt', 'desc').limit(50).get()
    return NextResponse.json({
      items: snap.docs.map((d) => {
        const data = d.data()
        return {
          id: d.id,
          type: data.type,
          status: data.status,
          createdAt: data.createdAt?.toDate?.()?.toISOString?.() || null,
        }
      }),
    })
  } catch (e: any) {
    return NextResponse.json({ error: e.status ? e.message : 'Could not load submissions' }, { status: e.status || 500 })
  }
}
