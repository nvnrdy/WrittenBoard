import { isSafeActorUid, isSubmissionId } from '@/lib/reports/ids'

/**
 * Upload limits shared by the signer, finalization, and the browser form.
 * Admin-signed URLs bypass Storage security rules, so these checks are what
 * actually bound size, type, path, and ownership.
 */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const VIDEO_MAX_BYTES = 25 * 1024 * 1024
export const UPLOAD_URL_TTL_MS = 15 * 60 * 1000

export const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const
export const VIDEO_MIME_TYPES = ['video/mp4', 'video/webm'] as const

const MIME_EXTENSION: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
}

const UID = '[A-Za-z0-9_-]{1,128}'
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const EXT = 'jpg|png|webp|mp4|webm'

/** Server-issued pending object names only. No extra segments, dots, or encodings. */
export const PENDING_UPLOAD_RE = new RegExp(`^pending-uploads/(${UID})/(${UUID})\\.(${EXT})$`, 'i')

export type UploadKind = 'image' | 'video'

export function normalizeMime(value: string): string {
  return value.split(';')[0]?.trim().toLowerCase() || ''
}

export function extensionForMime(mime: string): string | null {
  return MIME_EXTENSION[normalizeMime(mime)] || null
}

export function maxBytesForKind(kind: UploadKind): number {
  return kind === 'image' ? IMAGE_MAX_BYTES : VIDEO_MAX_BYTES
}

export function isSignedReadMime(mime: string): boolean {
  const normalized = normalizeMime(mime)
  return (IMAGE_MIME_TYPES as readonly string[]).includes(normalized)
    || (VIDEO_MIME_TYPES as readonly string[]).includes(normalized)
}

export type CheckedUpload = {
  kind: UploadKind
  contentType: string
  size: number
  extension: string
  maxBytes: number
}

/** Rejects non-integers so the signed content-length range cannot be widened. */
export function assertUploadRequest(type: unknown, contentType: unknown, size: unknown): CheckedUpload {
  if (type !== 'image' && type !== 'video') {
    throw Object.assign(new Error('Invalid upload type'), { status: 400 })
  }
  const mime = typeof contentType === 'string' ? normalizeMime(contentType) : ''
  const allowed: readonly string[] = type === 'image' ? IMAGE_MIME_TYPES : VIDEO_MIME_TYPES
  if (!allowed.includes(mime)) {
    throw Object.assign(new Error('Unsupported content type'), { status: 400 })
  }
  if (typeof size !== 'number' || !Number.isInteger(size)) {
    throw Object.assign(new Error('Invalid file size'), { status: 400 })
  }
  const maxBytes = maxBytesForKind(type)
  if (size <= 0 || size > maxBytes) {
    throw Object.assign(new Error('Invalid file size'), { status: 400 })
  }
  const extension = extensionForMime(mime)
  if (!extension) throw Object.assign(new Error('Unsupported content type'), { status: 400 })
  return { kind: type, contentType: mime, size, extension, maxBytes }
}

/**
 * V4 signed PUT options. Storage rules never see this request.
 * `x-goog-content-length-range` is part of the signature, so GCS rejects any
 * body whose size is not exactly the size the server already checked.
 */
export function signedUploadRequest(contentType: string, size: number, expires: number) {
  if (!isSignedReadMime(contentType) || !Number.isInteger(size) || size <= 0) {
    throw Object.assign(new Error('Invalid upload type'), { status: 400 })
  }
  const range = `${size},${size}`
  return {
    options: {
      version: 'v4' as const,
      action: 'write' as const,
      expires,
      contentType,
      extensionHeaders: {
        'x-goog-content-length-range': range,
      },
    },
    headers: {
      'Content-Type': contentType,
      'x-goog-content-length-range': range,
    },
  }
}

export function pendingObjectPath(uid: string, fileId: string, extension: string): string {
  const path = `pending-uploads/${uid}/${fileId}.${extension}`
  assertOwnedPendingPath(path, uid)
  return path
}

export function assertOwnedPendingPath(path: string, uid: string): void {
  if (typeof path !== 'string' || !isSafeActorUid(uid)) {
    throw Object.assign(new Error('Invalid upload path'), { status: 400 })
  }
  const match = PENDING_UPLOAD_RE.exec(path)
  if (!match || match[1] !== uid || !isSafeActorUid(match[1])) {
    throw Object.assign(new Error('Invalid upload path'), { status: 400 })
  }
}

export function pendingExtension(path: string): string | null {
  const match = PENDING_UPLOAD_RE.exec(path)
  return match ? match[3].toLowerCase() : null
}

export function isPendingUploadObjectName(name: string): boolean {
  if (typeof name !== 'string') return false
  const match = PENDING_UPLOAD_RE.exec(name)
  return !!match && isSafeActorUid(match[1])
}

export function canonicalSubmissionMediaPath(submissionId: string): string | null {
  if (!isSubmissionId(submissionId)) return null
  return `submissions/${submissionId}/original`
}

export function isCanonicalSubmissionMediaPath(path: unknown, submissionId: string): path is string {
  const expected = canonicalSubmissionMediaPath(submissionId)
  return typeof path === 'string' && expected !== null && path === expected
}
