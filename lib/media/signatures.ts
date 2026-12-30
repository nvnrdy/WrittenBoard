import { IMAGE_MAX_BYTES, IMAGE_MIME_TYPES, VIDEO_MAX_BYTES, VIDEO_MIME_TYPES } from './upload-policy'

export type MediaKind = 'image' | 'video'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Image and audio brands that must not pass as video/mp4. */
const MP4_REJECT_BRANDS = new Set([
  'heic', 'heix', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis', 'm4a ', 'm4b ', 'm4p ',
])

/** Brands that identify an MP4 (or HEVC-in-MP4) video file. */
const MP4_VIDEO_BRANDS = new Set([
  'isom', 'iso2', 'iso4', 'iso5', 'iso6', 'iso8',
  'mp41', 'mp42', 'mp71',
  'avc1', 'avc3', 'hev1', 'hvc1',
  'dash', 'cmfc', 'mp4v', 'm4v ',
  'msnv', 'ndsc', 'ndsh', 'ndsm', 'nvr1',
])

function mp4Brands(buf: Buffer): string[] | null {
  if (buf.length < 16 || buf.toString('ascii', 4, 8) !== 'ftyp') return null
  let size = buf.readUInt32BE(0)
  if (size < 16) return null
  if (size > buf.length) size = buf.length
  const brands = [buf.toString('latin1', 8, 12)]
  // Byte 12 is the minor version, not a brand. Compatible brands start at 16.
  for (let offset = 16; offset + 4 <= size; offset += 4) {
    brands.push(buf.toString('latin1', offset, offset + 4))
  }
  return brands
}

function readEbmlSize(buf: Buffer, offset: number): { size: number; end: number } | null {
  if (offset >= buf.length) return null
  const first = buf[offset]!
  if (first === 0) return null
  let length = 1
  let mask = 0x80
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1
    length += 1
  }
  if (offset + length > buf.length) return null
  let value = first & (mask - 1)
  for (let i = 1; i < length; i++) value = value * 256 + buf[offset + i]!
  if (!Number.isSafeInteger(value)) return null
  return { size: value, end: offset + length }
}

/** WebM and Matroska share an EBML header. Only DocType `webm` is accepted. */
function webmDocType(buf: Buffer): string | null {
  if (buf.length < 8 || buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) return null
  const limit = Math.min(buf.length, 1024)
  for (let i = 4; i + 4 < limit; i++) {
    if (buf[i] !== 0x42 || buf[i + 1] !== 0x82) continue
    const size = readEbmlSize(buf, i + 2)
    if (!size || size.size < 1 || size.size > 32) continue
    const end = size.end + size.size
    if (end > buf.length) continue
    const docType = buf.toString('ascii', size.end, end)
    if (docType === 'webm' || docType === 'matroska') return docType
  }
  return null
}

export function detectMimeFromBuffer(buf: Buffer): string | null {
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const marker = buf[3]!
    if (marker >= 0xc0 && marker <= 0xfe) return 'image/jpeg'
  }
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE) && buf.toString('ascii', 12, 16) === 'IHDR') {
    return 'image/png'
  }
  if (buf.length >= 16 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16)
    if (chunk === 'VP8 ' || chunk === 'VP8L' || chunk === 'VP8X') return 'image/webp'
  }
  const brands = mp4Brands(buf)
  if (brands) {
    const folded = brands.map((brand) => brand.toLowerCase())
    if (!folded.some((brand) => MP4_REJECT_BRANDS.has(brand)) && folded.some((brand) => MP4_VIDEO_BRANDS.has(brand))) {
      return 'video/mp4'
    }
  }
  if (webmDocType(buf) === 'webm') return 'video/webm'
  return null
}

export function assertAllowedMedia(kind: MediaKind, mime: string, size: number) {
  const max = kind === 'image' ? IMAGE_MAX_BYTES : VIDEO_MAX_BYTES
  const allowed: readonly string[] = kind === 'image' ? IMAGE_MIME_TYPES : VIDEO_MIME_TYPES
  if (!Number.isInteger(size) || size <= 0 || size > max) throw Object.assign(new Error(`File exceeds the ${kind === 'image' ? '5MB' : '25MB'} limit`), { status: 400 })
  if (!allowed.includes(mime)) throw Object.assign(new Error('Unsupported media type'), { status: 400 })
}

/** Best-effort MP4 duration from the movie header box (seconds). Returns null if not found. */
export function parseMp4DurationSeconds(buf: Buffer): number | null {
  let offset = 0
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    if (size === 1 && offset + 16 <= buf.length) size = Number(buf.readBigUInt64BE(offset + 8))
    if (size < 8) break
    if (type === 'moov' || type === 'trak' || type === 'mdia') {
      const nested = parseMp4DurationSeconds(buf.subarray(offset + 8, offset + size))
      if (nested != null) return nested
    }
    if (type === 'mvhd') {
      const version = buf[offset + 8]
      if (version === 0 && offset + 28 <= buf.length) {
        const timescale = buf.readUInt32BE(offset + 20)
        const duration = buf.readUInt32BE(offset + 24)
        if (timescale > 0) return duration / timescale
      }
      if (version === 1 && offset + 44 <= buf.length) {
        const timescale = buf.readUInt32BE(offset + 28)
        const duration = Number(buf.readBigUInt64BE(offset + 32))
        if (timescale > 0) return duration / timescale
      }
    }
    offset += size
  }
  return null
}
