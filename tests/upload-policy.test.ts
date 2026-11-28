import { describe, expect, it } from 'vitest'
import { assertFinalizedUpload } from '../lib/media/finalize'
import {
  assertOwnedPendingPath,
  assertUploadRequest,
  canonicalSubmissionMediaPath,
  isCanonicalSubmissionMediaPath,
  isPendingUploadObjectName,
  pendingObjectPath,
  signedUploadRequest,
} from '../lib/media/upload-policy'

const UID = 'ownerUid'
const OTHER = 'otherUid'
const FILE = '11111111-1111-4111-8111-111111111111'
const SUB = '22222222-2222-4222-8222-222222222222'

describe('signed upload policy', () => {
  it('accepts an integer image within the cap and pins that exact size', () => {
    const upload = assertUploadRequest('image', 'image/jpeg', 128)
    expect(upload).toMatchObject({ contentType: 'image/jpeg', size: 128, extension: 'jpg', maxBytes: 5 * 1024 * 1024 })
    const signed = signedUploadRequest(upload.contentType, upload.size, 1_700_000_000_000)
    expect(signed.options.action).toBe('write')
    expect(signed.options.contentType).toBe('image/jpeg')
    expect(signed.options.extensionHeaders['x-goog-content-length-range']).toBe('128,128')
    expect(signed.headers['x-goog-content-length-range']).toBe('128,128')
    expect(signed.headers['Content-Type']).toBe('image/jpeg')
  })

  it('rejects fractional, empty, oversized, and mismatched types', () => {
    expect(() => assertUploadRequest('image', 'image/jpeg', 1.5)).toThrow(/size/i)
    expect(() => assertUploadRequest('image', 'image/jpeg', 0)).toThrow(/size/i)
    expect(() => assertUploadRequest('image', 'image/jpeg', 5 * 1024 * 1024 + 1)).toThrow(/size/i)
    expect(() => assertUploadRequest('video', 'video/mp4', 25 * 1024 * 1024 + 1)).toThrow(/size/i)
    expect(() => assertUploadRequest('image', 'image/gif', 10)).toThrow(/content type/i)
    expect(() => assertUploadRequest('image', 'video/mp4', 10)).toThrow(/content type/i)
    expect(() => assertUploadRequest('text', 'text/plain', 10)).toThrow(/type/i)
    expect(() => assertUploadRequest('image', 'image/jpeg', '128')).toThrow(/size/i)
  })

  it('only accepts a pending object owned by that uid', () => {
    const path = pendingObjectPath(UID, FILE, 'jpg')
    expect(path).toBe(`pending-uploads/${UID}/${FILE}.jpg`)
    expect(() => assertOwnedPendingPath(path, UID)).not.toThrow()
    expect(() => assertOwnedPendingPath(path, OTHER)).toThrow(/path/i)
    expect(() => assertOwnedPendingPath(`pending-uploads/${UID}/../${OTHER}/${FILE}.jpg`, UID)).toThrow(/path/i)
    expect(() => assertOwnedPendingPath(`pending-uploads/${UID}extra/${FILE}.jpg`, UID)).toThrow(/path/i)
    expect(() => assertOwnedPendingPath(`pending-uploads/${UID}/${FILE}.jpg/extra`, UID)).toThrow(/path/i)
    expect(() => assertOwnedPendingPath(`pending-uploads/${UID}/%2e%2e/${FILE}.jpg`, UID)).toThrow(/path/i)
    expect(isPendingUploadObjectName(path)).toBe(true)
    expect(isPendingUploadObjectName(`pending-uploads/${UID}/not-a-uuid.jpg`)).toBe(false)
  })

  it('only treats submissions/{id}/original as deletable or signable media', () => {
    expect(canonicalSubmissionMediaPath(SUB)).toBe(`submissions/${SUB}/original`)
    expect(isCanonicalSubmissionMediaPath(`submissions/${SUB}/original`, SUB)).toBe(true)
    expect(isCanonicalSubmissionMediaPath(`submissions/${SUB}/original`, FILE)).toBe(false)
    expect(isCanonicalSubmissionMediaPath(`pending-uploads/${UID}/${FILE}.jpg`, SUB)).toBe(false)
    expect(isCanonicalSubmissionMediaPath('../other', SUB)).toBe(false)
    expect(canonicalSubmissionMediaPath('not-a-uuid')).toBeNull()
  })
})

describe('upload finalization', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

  it('accepts bytes that match the declared type, size, and extension', () => {
    const path = pendingObjectPath(UID, FILE, 'jpg')
    expect(assertFinalizedUpload({
      kind: 'image',
      uid: UID,
      path,
      declaredMime: 'image/jpeg',
      byteLength: jpeg.length,
      bytes: jpeg,
    })).toEqual({ mime: 'image/jpeg', size: jpeg.length })
  })

  it('rejects a signature mismatch, the wrong owner, and a short download', () => {
    const path = pendingObjectPath(UID, FILE, 'jpg')
    const html = Buffer.from('<html>not a jpeg</html>')
    expect(() => assertFinalizedUpload({
      kind: 'image',
      uid: UID,
      path,
      declaredMime: 'image/jpeg',
      byteLength: html.length,
      bytes: html,
    })).toThrow(/signature/i)
    expect(() => assertFinalizedUpload({
      kind: 'image',
      uid: OTHER,
      path,
      declaredMime: 'image/jpeg',
      byteLength: jpeg.length,
      bytes: jpeg,
    })).toThrow(/path/i)
    expect(() => assertFinalizedUpload({
      kind: 'image',
      uid: UID,
      path,
      declaredMime: 'image/jpeg',
      byteLength: jpeg.length + 10,
      bytes: jpeg,
    })).toThrow(/size/i)
  })
})
