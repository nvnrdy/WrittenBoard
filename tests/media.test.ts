import { describe, it, expect } from 'vitest'
import { detectMimeFromBuffer, parseMp4DurationSeconds, assertAllowedMedia } from '../lib/media/signatures'

describe('media signatures', () => {
  it('detects jpeg/png headers and rejects truncated or non-image prefixes', () => {
    expect(detectMimeFromBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe('image/jpeg')
    const png = Buffer.alloc(24)
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    png.write('IHDR', 12)
    expect(detectMimeFromBuffer(png)).toBe('image/png')
    expect(detectMimeFromBuffer(Buffer.from([0xff, 0xd8, 0xff, 0x3c]))).toBeNull()
    expect(detectMimeFromBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull()
  })

  it('rejects oversized images', () => {
    expect(() => assertAllowedMedia('image', 'image/jpeg', 6 * 1024 * 1024)).toThrow(/5MB/)
  })

  it('reads version-0 mvhd timescale/duration', () => {
    const mvhdBody = Buffer.alloc(20)
    mvhdBody[0] = 0
    mvhdBody.writeUInt32BE(1000, 12)
    mvhdBody.writeUInt32BE(15000, 16)
    const box = Buffer.alloc(8 + mvhdBody.length)
    box.writeUInt32BE(box.length, 0)
    box.write('mvhd', 4)
    mvhdBody.copy(box, 8)
    expect(parseMp4DurationSeconds(box)).toBe(15)
  })

  it('accepts MP4 and WebM signatures and rejects lookalikes', () => {
    expect(detectMimeFromBuffer(ftyp('mp42', ['isom']))).toBe('video/mp4')
    expect(detectMimeFromBuffer(ftyp('heic'))).toBeNull()
    expect(detectMimeFromBuffer(ftyp('isom', ['M4A ']))).toBeNull()
    expect(detectMimeFromBuffer(ftyp('qt  '))).toBeNull()
    expect(detectMimeFromBuffer(ebmlDocType('webm'))).toBe('video/webm')
    expect(detectMimeFromBuffer(ebmlDocType('matroska'))).toBeNull()
    const webp = Buffer.alloc(16)
    webp.write('RIFF', 0)
    webp.write('WEBP', 8)
    webp.write('VP8 ', 12)
    expect(detectMimeFromBuffer(webp)).toBe('image/webp')
  })
})

function ftyp(major: string, compatible: string[] = []) {
  const size = 16 + compatible.length * 4
  const buf = Buffer.alloc(size)
  buf.writeUInt32BE(size, 0)
  buf.write('ftyp', 4)
  buf.write(major, 8)
  let offset = 16
  for (const brand of compatible) {
    buf.write(brand, offset)
    offset += 4
  }
  return buf
}

function ebmlDocType(docType: string) {
  const text = Buffer.from(docType, 'ascii')
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.from([0x42, 0x82, 0x80 | text.length]),
    text,
  ])
}
