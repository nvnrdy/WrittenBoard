import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { randomUUID } from 'node:crypto'
import { db, getBucket } from '@/lib/firebase/admin'
import { requireUser } from '@/lib/firebase/server-auth'
import { guardUserRequest } from '@/lib/firebase/request-guards'
import { isSafeActorUid } from '@/lib/reports/ids'
import {
  pendingObjectPath,
  signedUploadRequest,
  UPLOAD_URL_TTL_MS,
  assertUploadRequest,
} from '@/lib/media/upload-policy'

export const runtime = 'nodejs'

const DAY = 24 * 60 * 60 * 1000

export async function POST(req: Request) {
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
    await db.runTransaction(async (tx) => {
      const [rateSnap, settingsSnap] = await Promise.all([
        tx.get(limitRef),
        tx.get(db.collection('system').doc('settings')),
      ])
      if (settingsSnap.data()?.ugcPaused === true) {
        throw Object.assign(new Error('Submissions are temporarily paused'), { status: 503 })
      }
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

    const objectPath = pendingObjectPath(user.uid, randomUUID(), upload.extension)
    const expires = Date.now() + UPLOAD_URL_TTL_MS
    const signed = signedUploadRequest(upload.contentType, upload.size, expires)
    const [uploadUrl] = await getBucket().file(objectPath).getSignedUrl(signed.options)

    return NextResponse.json({
      ok: true,
      storagePath: objectPath,
      uploadUrl,
      headers: signed.headers,
      maxBytes: max,
      expiresAt: new Date(expires).toISOString(),
    })
  } catch (e: any) {
    return NextResponse.json({ error: e.status ? e.message : 'Could not prepare upload' }, { status: e.status || 500 })
  }
}
