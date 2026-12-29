import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { randomUUID } from 'node:crypto'
import { db, getBucket } from '@/lib/firebase/admin'
import { isAdmin, requireUser } from '@/lib/firebase/server-auth'
import { guardUserRequest } from '@/lib/firebase/request-guards'
import {
  EMULATOR_UPLOAD_TRANSPORT,
  GCS_V4_TRANSPORT,
  demoLoopbackEmulatorGate,
  loopbackRequestOrigin,
} from '@/lib/firebase/emulator-gate'
import { isSafeActorUid } from '@/lib/reports/ids'
import {
  pendingObjectPath,
  signedUploadRequest,
  UPLOAD_URL_TTL_MS,
  assertUploadRequest,
} from '@/lib/media/upload-policy'

export const runtime = 'nodejs'

const DAY = 24 * 60 * 60 * 1000

async function releaseUploadReservation(uid: string, now: number) {
  const limitRef = db.collection('rate_limits').doc(uid)
  await db.runTransaction(async (tx) => {
    const rateSnap = await tx.get(limitRef)
    const last = rateSnap.data()?.windowStart?.toMillis?.() || 0
    const uploadCount = last > now - DAY ? Number(rateSnap.data()?.uploadPrepareCount || 0) : 0
    tx.set(limitRef, {
      uploadPrepareCount: Math.max(0, uploadCount - 1),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
  })
}

export async function POST(req: Request) {
  let uploadReserved = false
  let reservedUid: string | null = null
  let reservedAt = 0
  try {
    await guardUserRequest(req)
    const user = await requireUser(req)
    if (!isSafeActorUid(user.uid)) {
      return NextResponse.json({ error: 'Invalid upload type' }, { status: 400 })
    }
    const body = await req.json()
    const upload = assertUploadRequest(body?.type, body?.contentType, body?.size)
    const max = upload.maxBytes

    const profile = await db.collection('profiles').doc(user.uid).get()
    if (!profile.data()?.displayName) {
      return NextResponse.json({ error: 'Choose a nickname before uploading.' }, { status: 400 })
    }

    const now = Date.now()
    const limitRef = db.collection('rate_limits').doc(user.uid)
    const quotaExempt = isAdmin(user)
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
      const uploadCount = last > now - DAY ? Number(rateSnap.data()?.uploadPrepareCount || 0) : 0
      if (uploadCount >= 10) throw Object.assign(new Error('Too many upload attempts today'), { status: 429 })
      tx.set(limitRef, {
        windowStart: last > now - DAY ? rateSnap.data()?.windowStart : FieldValue.serverTimestamp(),
        count,
        uploadPrepareCount: uploadCount + 1,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    })
    // The slot is held only while signing runs, so concurrent requests still see it.
    // A signing failure releases it; a URL that was actually returned keeps it.
    // Administrators never reserve a preparation slot.
    if (!quotaExempt) {
      uploadReserved = true
      reservedUid = user.uid
      reservedAt = now
    }

    const objectPath = pendingObjectPath(user.uid, randomUUID(), upload.extension)
    const expires = Date.now() + UPLOAD_URL_TTL_MS
    const signed = signedUploadRequest(upload.contentType, upload.size, expires)
    // V4 signing stays the production path. The emulator transport is a separate
    // loopback receiver and is never a stand-in for a GCS signed URL.
    const gate = demoLoopbackEmulatorGate(process.env)
    let uploadUrl: string
    let transport: typeof GCS_V4_TRANSPORT | typeof EMULATOR_UPLOAD_TRANSPORT
    if (gate.ok) {
      const origin = loopbackRequestOrigin(req)
      if (!origin) throw new Error('Could not prepare upload')
      const grantId = randomUUID()
      await db.collection('emulator_upload_grants').doc(grantId).set({
        uid: user.uid,
        storagePath: objectPath,
        contentType: upload.contentType,
        size: upload.size,
        kind: upload.kind,
        expiresAtMs: expires,
      })
      uploadUrl = `${origin}/api/uploads/emulator-put?grant=${grantId}`
      transport = EMULATOR_UPLOAD_TRANSPORT
    } else {
      const [signedUrl] = await getBucket().file(objectPath).getSignedUrl(signed.options)
      uploadUrl = signedUrl
      transport = GCS_V4_TRANSPORT
    }

    uploadReserved = false
    return NextResponse.json({
      ok: true,
      transport,
      storagePath: objectPath,
      uploadUrl,
      headers: signed.headers,
      maxBytes: max,
      expiresAt: new Date(expires).toISOString(),
    })
  } catch (e: any) {
    if (uploadReserved && reservedUid) {
      try { await releaseUploadReservation(reservedUid, reservedAt) } catch { /* best effort */ }
    }
    return NextResponse.json({ error: e.status ? e.message : 'Could not prepare upload' }, { status: e.status || 500 })
  }
}
