import { assertAllowedMedia, detectMimeFromBuffer } from './signatures'
import {
  assertOwnedPendingPath,
  extensionForMime,
  normalizeMime,
  pendingExtension,
  type UploadKind,
} from './upload-policy'

/**
 * Last check before a pending object is copied into submissions/{id}/original.
 * The signed URL already fixed the declared size; this rejects a body whose
 * bytes, declared type, or file extension disagree.
 */
export function assertFinalizedUpload(input: {
  kind: UploadKind
  uid: string
  path: string
  declaredMime: string
  byteLength: number
  bytes: Buffer
}): { mime: string; size: number } {
  assertOwnedPendingPath(input.path, input.uid)
  const declared = normalizeMime(input.declaredMime)
  assertAllowedMedia(input.kind, declared, input.byteLength)
  if (input.bytes.length !== input.byteLength) {
    throw Object.assign(new Error('Upload size does not match'), { status: 400 })
  }
  const detected = detectMimeFromBuffer(input.bytes)
  if (!detected || detected !== declared) {
    throw Object.assign(new Error('File signature does not match its declared type'), { status: 400 })
  }
  const extension = pendingExtension(input.path)
  if (!extension || extensionForMime(detected) !== extension) {
    throw Object.assign(new Error('File signature does not match its declared type'), { status: 400 })
  }
  return { mime: detected, size: input.byteLength }
}
