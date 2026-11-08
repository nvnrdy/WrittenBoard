/**
 * Finalization must copy the Storage generation whose metadata and bytes were
 * checked. In-memory bucket only. No Firebase project, network, or .env.local.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Timestamp } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'

const h = vi.hoisted(() => ({
  db: null as unknown,
  bucket: null as MemBucket | null,
  actor: null as { uid: string } | null,
}))

vi.mock('@/lib/firebase/admin', () => ({
  get db() { return h.db },
  getBucket() { return h.bucket },
}))

vi.mock('@/lib/firebase/server-auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/firebase/server-auth')>('@/lib/firebase/server-auth')
  return {
    ...actual,
    requireUser: async () => {
      if (!h.actor) throw Object.assign(new Error('Authentication required'), { status: 401 })
      return h.actor
    },
  }
})

vi.mock('@/lib/moderation/provider', () => ({
  moderateText: async () => ({ pass: false, error: 'Manual review required' }),
}))

const { POST } = await import('../app/api/submissions/route')

const UID = 'user_1'
const PENDING = 'pending-uploads/user_1/11111111-1111-4111-8111-111111111111.jpg'

type Stored = {
  generation: number
  bytes: Buffer
  contentType: string
  crc32c: string
  md5Hash: string
  contentDisposition?: string
  cacheControl?: string
}

type CopyMode = 'ok' | '404' | '412-after-write' | '412-mismatch' | 'bad-response' | 'rewrite-wrapper'

class MemBucket {
  objects = new Map<string, Stored>()
  history = new Map<string, Map<number, Stored>>()
  fileCalls: Array<{ path: string; generation?: number }> = []
  copyCalls: Array<{ source: string; generation?: number; dest: string; precondition?: number }> = []
  replaceOnLiveMetadata = false
  replacement: Buffer = Buffer.alloc(0)
  omitGeneration = false
  copyMode: CopyMode = 'ok'
  failSetMetadata = false

  put(path: string, obj: Stored) {
    const versions = this.history.get(path) ?? new Map<number, Stored>()
    versions.set(obj.generation, obj)
    this.history.set(path, versions)
    this.objects.set(path, obj)
  }

  live(path: string) { return this.objects.get(path) }

  private resolve(path: string, generation: number | undefined) {
    if (generation === undefined) return this.objects.get(path)
    return this.history.get(path)?.get(generation)
  }

  file(path: string, options?: { generation?: number | string }) {
    const generation = options?.generation === undefined ? undefined : Number(options.generation)
    this.fileCalls.push({ path, generation })
    const bucket = this
    return {
      name: path,
      async exists() { return [Boolean(bucket.resolve(path, generation))] as [boolean] },
      async getMetadata() {
        const obj = bucket.resolve(path, generation)
        if (!obj) throw Object.assign(new Error('No such object'), { code: 404 })
        const snapshot: Stored = { ...obj, bytes: Buffer.from(obj.bytes) }
        if (generation === undefined && bucket.replaceOnLiveMetadata) {
          bucket.replaceOnLiveMetadata = false
          bucket.put(path, {
            generation: obj.generation + 1,
            bytes: Buffer.from(bucket.replacement),
            contentType: obj.contentType,
            crc32c: 'crc-replaced',
            md5Hash: 'md5-replaced',
          })
        }
        return [{
          size: String(snapshot.bytes.length),
          contentType: snapshot.contentType,
          ...(bucket.omitGeneration ? {} : { generation: snapshot.generation }),
          crc32c: snapshot.crc32c,
          md5Hash: snapshot.md5Hash,
        }]
      },
      async download() {
        const obj = bucket.resolve(path, generation)
        if (!obj) throw Object.assign(new Error('No such object'), { code: 404 })
        return [Buffer.from(obj.bytes)] as [Buffer]
      },
      async copy(destFile: { name: string }, options?: { preconditionOpts?: { ifGenerationMatch?: number } }) {
        const source = bucket.resolve(path, generation)
        bucket.copyCalls.push({
          source: path,
          generation,
          dest: destFile.name,
          precondition: options?.preconditionOpts?.ifGenerationMatch,
        })
        if (!source) throw Object.assign(new Error('No such object'), { code: 404 })
        if (bucket.copyMode === '404') throw Object.assign(new Error('No such object'), { code: 404 })
        if (bucket.copyMode === '412-after-write') {
          bucket.put(destFile.name, {
            ...source,
            bytes: Buffer.from(source.bytes),
            generation: 900,
          })
          throw Object.assign(new Error('Precondition Failed'), { code: 412 })
        }
        if (bucket.copyMode === '412-mismatch') {
          bucket.put(destFile.name, {
            generation: 50,
            bytes: Buffer.from(bucket.replacement),
            contentType: 'image/jpeg',
            crc32c: 'crc-stranger',
            md5Hash: 'md5-stranger',
          })
          throw Object.assign(new Error('Precondition Failed'), { code: 412 })
        }
        const existing = bucket.objects.get(destFile.name)
        if (options?.preconditionOpts?.ifGenerationMatch === 0 && existing) {
          throw Object.assign(new Error('Precondition Failed'), { code: 412 })
        }
        if (bucket.copyMode === 'rewrite-wrapper') {
          const stored: Stored = { ...source, bytes: Buffer.from(source.bytes), generation: 900 }
          bucket.put(destFile.name, stored)
          return [destFile, {
            kind: 'storage#rewriteResponse',
            done: true,
            objectSize: String(stored.bytes.length),
            resource: {
              generation: stored.generation,
              size: stored.bytes.length,
              crc32c: stored.crc32c,
              md5Hash: stored.md5Hash,
              contentType: stored.contentType,
            },
          }]
        }
        if (bucket.copyMode === 'bad-response') {
          const bad = Buffer.from([0xff, 0xd8, 0xff, 0xe8, 0x11])
          bucket.put(destFile.name, {
            generation: 900,
            bytes: bad,
            contentType: source.contentType,
            crc32c: 'crc-bad',
            md5Hash: 'md5-bad',
          })
          return [destFile, { generation: 900, size: bad.length, crc32c: 'crc-bad', md5Hash: 'md5-bad' }]
        }
        const stored: Stored = { ...source, bytes: Buffer.from(source.bytes), generation: 900 }
        bucket.put(destFile.name, stored)
        return [destFile, {
          generation: stored.generation,
          size: stored.bytes.length,
          crc32c: stored.crc32c,
          md5Hash: stored.md5Hash,
          contentType: stored.contentType,
        }]
      },
      async delete(opts?: { ignoreNotFound?: boolean }) {
        const obj = bucket.resolve(path, generation)
        if (!obj) {
          if (opts?.ignoreNotFound) return
          throw Object.assign(new Error('No such object'), { code: 404 })
        }
        bucket.history.get(path)?.delete(obj.generation)
        if (bucket.objects.get(path)?.generation === obj.generation) bucket.objects.delete(path)
      },
      async setMetadata(meta: { contentType?: string; contentDisposition?: string; cacheControl?: string }) {
        const obj = bucket.resolve(path, generation)
        if (!obj) throw Object.assign(new Error('No such object'), { code: 404 })
        if (bucket.failSetMetadata) throw new Error('metadata failed')
        if (meta.contentType) obj.contentType = meta.contentType
        obj.contentDisposition = meta.contentDisposition
        obj.cacheControl = meta.cacheControl
      },
    }
  }
}

function jpeg(marker: number) {
  return Buffer.from([0xff, 0xd8, 0xff, marker, 0x00, 0x10, marker])
}

let fake: FakeFirestore
let bucket: MemBucket

beforeEach(async () => {
  fake = new FakeFirestore()
  bucket = new MemBucket()
  h.db = fake
  h.bucket = bucket
  h.actor = { uid: UID }
  await fake.collection('profiles').doc(UID).set({ displayName: 'Ada' })
  await fake.collection('rate_limits').doc(UID).set({
    windowStart: Timestamp.fromMillis(Date.now()),
    count: 0,
  })
})

function submit(body: unknown) {
  return POST(new Request('http://127.0.0.1:8080/api/submissions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  }))
}

function stage(bytes: Buffer, generation = 100) {
  bucket.put(PENDING, {
    generation,
    bytes,
    contentType: 'image/jpeg',
    crc32c: 'crc-good',
    md5Hash: 'md5-good',
  })
}

describe('canonical media generation', () => {
  it('copies the validated generation when the live object is replaced', async () => {
    const original = jpeg(0xe0)
    const replaced = jpeg(0xe1)
    stage(original)
    bucket.replaceOnLiveMetadata = true
    bucket.replacement = replaced

    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(201)
    const body = await response.json()
    const canonical = `submissions/${body.id}/original`
    expect(bucket.copyCalls).toEqual([
      expect.objectContaining({ source: PENDING, generation: 100, dest: canonical, precondition: 0 }),
    ])
    expect(bucket.fileCalls).toContainEqual({ path: PENDING, generation: 100 })
    expect(bucket.live(canonical)?.bytes.equals(original)).toBe(true)
    expect(bucket.live(canonical)?.bytes.equals(replaced)).toBe(false)
    expect(bucket.live(canonical)).toMatchObject({
      contentType: 'image/jpeg',
      contentDisposition: 'inline',
      cacheControl: 'private, max-age=0, no-store',
    })
    expect(bucket.history.get(PENDING)?.has(100)).toBe(false)
    expect(bucket.live(PENDING)?.generation).toBe(101)
    expect(bucket.live(PENDING)?.bytes.equals(replaced)).toBe(true)
    expect(fake.peek(`submissions/${body.id}`)).toMatchObject({
      status: 'pending_moderation',
      storagePath: canonical,
      mimeType: 'image/jpeg',
      sizeBytes: original.length,
    })
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 1 })
  })

  it('reads the rewrite resource when pinning destination metadata', async () => {
    const original = jpeg(0xe0)
    stage(original)
    bucket.copyMode = 'rewrite-wrapper'
    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(201)
    const body = await response.json()
    const canonical = `submissions/${body.id}/original`
    expect(bucket.fileCalls).toContainEqual({ path: canonical, generation: 900 })
    expect(bucket.live(canonical)?.bytes.equals(original)).toBe(true)
    expect(bucket.live(canonical)?.contentDisposition).toBe('inline')
  })

  it('accepts a retry whose destination already holds the validated generation', async () => {
    const original = jpeg(0xe0)
    stage(original)
    bucket.copyMode = '412-after-write'

    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(201)
    const body = await response.json()
    const canonical = `submissions/${body.id}/original`
    expect(bucket.copyCalls[0]).toMatchObject({ generation: 100, precondition: 0, dest: canonical })
    expect(bucket.live(canonical)?.bytes.equals(original)).toBe(true)
    expect(bucket.live(canonical)?.crc32c).toBe('crc-good')
    expect(bucket.live(PENDING)).toBeUndefined()
    expect(fake.peek(`submissions/${body.id}`)).toMatchObject({ storagePath: canonical })
  })

  it('rejects a precondition failure when the destination bytes differ', async () => {
    const original = jpeg(0xe0)
    const stranger = jpeg(0xe2)
    stage(original)
    bucket.copyMode = '412-mismatch'
    bucket.replacement = stranger

    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Upload changed during validation' })
    const canonical = bucket.copyCalls[0]?.dest
    expect(bucket.copyCalls[0]).toMatchObject({ generation: 100, precondition: 0 })
    expect(canonical).toMatch(/^submissions\/[0-9a-f-]+\/original$/)
    expect(bucket.live(canonical || '')?.bytes.equals(stranger)).toBe(true)
    expect(fake.all('submissions')).toHaveLength(0)
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 0 })
    expect(bucket.live(PENDING)).toBeUndefined()
  })

  it('rolls the rate limit back when the pinned generation cannot be copied', async () => {
    stage(jpeg(0xe0))
    bucket.copyMode = '404'
    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(409)
    expect(bucket.copyCalls).toHaveLength(1)
    expect(bucket.copyCalls[0]?.generation).toBe(100)
    expect(fake.all('submissions')).toHaveLength(0)
    expect([...bucket.objects.keys()].some((path) => path.startsWith('submissions/'))).toBe(false)
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 0 })
    expect(bucket.live(PENDING)).toBeUndefined()
  })

  it('does not copy or keep the quota when the bytes fail validation', async () => {
    stage(Buffer.from('not-an-image'))
    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(400)
    expect(bucket.copyCalls).toHaveLength(0)
    expect(fake.all('submissions')).toHaveLength(0)
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 0 })
    expect(bucket.live(PENDING)).toBeUndefined()
  })

  it('does not copy when the object or its generation is missing', async () => {
    const missing = await submit({ type: 'image', storagePath: PENDING })
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({ error: 'Upload not found' })
    expect(bucket.copyCalls).toHaveLength(0)
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 0 })

    stage(jpeg(0xe0))
    bucket.omitGeneration = true
    const unpinned = await submit({ type: 'image', storagePath: PENDING })
    expect(unpinned.status).toBe(409)
    expect(bucket.copyCalls).toHaveLength(0)
    expect(fake.all('submissions')).toHaveLength(0)
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 0 })
  })

  it('deletes a canonical object whose copy response does not match the validated bytes', async () => {
    stage(jpeg(0xe0))
    bucket.copyMode = 'bad-response'
    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(409)
    expect(fake.all('submissions')).toHaveLength(0)
    expect([...bucket.objects.keys()].some((path) => path.startsWith('submissions/'))).toBe(false)
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 0 })
  })

  it('rolls back when metadata cannot be set after the copy', async () => {
    stage(jpeg(0xe0))
    bucket.failSetMetadata = true
    const response = await submit({ type: 'image', storagePath: PENDING })
    expect(response.status).toBe(500)
    expect(fake.all('submissions')).toHaveLength(0)
    expect([...bucket.objects.keys()].some((path) => path.startsWith('submissions/'))).toBe(false)
    expect(bucket.live(PENDING)).toBeUndefined()
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 0 })
  })

  it('still accepts a text submission without touching storage', async () => {
    const response = await submit({ type: 'text', content: 'hello from the board' })
    expect(response.status).toBe(201)
    expect(bucket.fileCalls).toHaveLength(0)
    expect(bucket.copyCalls).toHaveLength(0)
    expect(fake.all('submissions')).toHaveLength(1)
    expect(fake.peek(`rate_limits/${UID}`)).toMatchObject({ count: 1 })
  })
})
