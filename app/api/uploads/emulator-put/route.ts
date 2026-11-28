import { NextResponse } from 'next/server'
import { db, getBucket } from '@/lib/firebase/admin'
import { requireUser } from '@/lib/firebase/server-auth'
import { guardUserRequest } from '@/lib/firebase/request-guards'
import {
  EMULATOR_UPLOAD_TRANSPORT,
  demoLoopbackEmulatorGate,
} from '@/lib/firebase/emulator-gate'
import { isSubmissionId } from '@/lib/reports/ids'
import {
  assertOwnedPendingPath,
  assertUploadRequest,
  extensionForMime,
  normalizeMime,
  pendingExtension,
  VIDEO_MAX_BYTES,
} from '@/lib/media/upload-policy'

export const runtime = 'nodejs'

/**
 * Demo-loopback upload receiver. Production and any non-gated process get 404.
 * Bytes are written through the Admin SDK to the Storage emulator.
 * This is not a GCS signed PUT and it does not exercise bucket CORS.
 */
export async function PUT(req: Request) {
  if (!demoLoopbackEmulatorGate(process.env).ok) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  try {
    await guardUserRequest(req)
    const user = await requireUser(req)
    const grantId = new URL(req.url).searchParams.get('grant') || ''
    if (!isSubmissionId(grantId)) {
      return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
    }

    const ref = db.collection('emulator_upload_grants').doc(grantId)
    const snap = await ref.get()
    if (!snap.exists) return NextResponse.json({ error: 'Upload expired' }, { status: 404 })
    const grant = snap.data() || {}
    if (grant.uid !== user.uid) return NextResponse.json({ error: 'Invalid upload' }, { status: 403 })
    if (typeof grant.expiresAtMs !== 'number' || grant.expiresAtMs < Date.now()) {
      return NextResponse.json({ error: 'Upload expired' }, { status: 410 })
    }

    const upload = assertUploadRequest(grant.kind, grant.contentType, grant.size)
    assertOwnedPendingPath(String(grant.storagePath || ''), user.uid)
    if (pendingExtension(String(grant.storagePath)) !== upload.extension) {
      return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
    }
    if (extensionForMime(upload.contentType) !== upload.extension) {
      return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
    }

    const contentType = normalizeMime(req.headers.get('content-type') || '')
    if (contentType !== upload.contentType) {
      return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
    }
    const range = req.headers.get('x-goog-content-length-range') || ''
    if (range !== `${upload.size},${upload.size}`) {
      return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
    }
    const declared = req.headers.get('content-length')
    if (declared !== null && declared !== String(upload.size)) {
      return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
    }

    const bytes = Buffer.from(await req.arrayBuffer())
    if (bytes.length !== upload.size || bytes.length > VIDEO_MAX_BYTES) {
      return NextResponse.json({ error: 'Invalid upload' }, { status: 400 })
    }

    await getBucket().file(String(grant.storagePath)).save(bytes, {
      contentType: upload.contentType,
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
    })
    await ref.delete().catch(() => undefined)
    return NextResponse.json({ ok: true, transport: EMULATOR_UPLOAD_TRANSPORT })
  } catch (e: unknown) {
    const err = e as { status?: number; message?: string }
    const status = typeof err.status === 'number' ? err.status : 500
    return NextResponse.json(
      { error: err.status ? err.message : 'Upload failed' },
      { status },
    )
  }
}
