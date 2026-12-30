/**
 * Administrator quota exemption is based on verified admin === true only.
 * In-memory Firestore and a fake bucket. No Firebase project, network, or .env files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Timestamp } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'
import { IMAGE_MAX_BYTES, VIDEO_MAX_BYTES } from '../lib/media/upload-policy'
import { isAdmin } from '../lib/firebase/server-auth'
import type { DecodedIdToken } from 'firebase-admin/auth'

type Actor = {
  uid: string
  admin?: unknown
  moderator?: unknown
}

const h = vi.hoisted(() => ({
  db: null as unknown,
  bucket: null as MemBucket | null,
  actor: null as Actor | null,
  signMode: 'ok' as 'ok' | 'fail',
  signCalls: 0,
  moderateCalls: 0,
}))

vi.mock('@/lib/firebase/admin', () => ({
  get db() { return h.db },
  getBucket() { return h.bucket },
}))

vi.mock('@/lib/firebase/server-auth', async () => {
  const actual = await vi.importActual<typeof import('../lib/firebase/server-auth')>('../lib/firebase/server-auth')
  return {
    ...actual,
    requireUser: async () => {
      if (!h.actor) throw Object.assign(new Error('Authentication required'), { status: 401 })
      return h.actor
    },
  }
})

vi.mock('@/lib/moderation/provider', () => ({
  moderateText: async () => {
    h.moderateCalls += 1
    return { pass: false, error: 'Manual review required' }
  },
}))

const { POST: submitPost } = await import('../app/api/submissions/route')
const { POST: preparePost } = await import('../app/api/uploads/prepare/route')

const UID = 'user_1'
const PENDING_IMAGE = 'pending-uploads/user_1/11111111-1111-4111-8111-111111111111.jpg'
const PENDING_VIDEO = 'pending-uploads/user_1/22222222-2222-4222-8222-222222222222.mp4'

type Stored = {
  generation: number
  bytes: Buffer
  contentType: string
  crc32c: string
  md5Hash: string
}

class MemBucket {
  objects = new Map<string, Stored>()
  history = new Map<string, Map<number, Stored>>()

  put(path: string, obj: Stored) {
    const versions = this.history.get(path) ?? new Map<number, Stored>()
    versions.set(obj.generation, obj)
    this.history.set(path, versions)
    this.objects.set(path, obj)
  }

  private resolve(path: string, generation: number | undefined) {
    if (generation === undefined) return this.objects.get(path)
    return this.history.get(path)?.get(generation)
  }

  file(path: string, options?: { generation?: number | string }) {
    const generation = options?.generation === undefined ? undefined : Number(options.generation)
    const bucket = this
    return {
      name: path,
      async exists() { return [Boolean(bucket.resolve(path, generation))] as [boolean] },
      async getMetadata() {
        const obj = bucket.resolve(path, generation)
        if (!obj) throw Object.assign(new Error('No such object'), { code: 404 })
        return [{
          size: String(obj.bytes.length),
          contentType: obj.contentType,
          generation: obj.generation,
          crc32c: obj.crc32c,
          md5Hash: obj.md5Hash,
        }]
      },
      async download() {
        const obj = bucket.resolve(path, generation)
        if (!obj) throw Object.assign(new Error('No such object'), { code: 404 })
        return [Buffer.from(obj.bytes)] as [Buffer]
      },
      async copy(destFile: { name: string }, options?: { preconditionOpts?: { ifGenerationMatch?: number } }) {
        const source = bucket.resolve(path, generation)
        if (!source) throw Object.assign(new Error('No such object'), { code: 404 })
        const existing = bucket.objects.get(destFile.name)
        if (options?.preconditionOpts?.ifGenerationMatch === 0 && existing) {
          throw Object.assign(new Error('Precondition Failed'), { code: 412 })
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
      async setMetadata(meta: { contentType?: string }) {
        const obj = bucket.resolve(path, generation)
        if (!obj) throw Object.assign(new Error('No such object'), { code: 404 })
        if (meta.contentType) obj.contentType = meta.contentType
      },
      getSignedUrl() {
        h.signCalls += 1
        if (h.signMode === 'fail') return Promise.reject(new Error('sign failed'))
        return Promise.resolve(['https://signed.example/upload'])
      },
    }
  }
}

let fake: FakeFirestore
let bucket: MemBucket

function jpeg() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xe0])
}

function mp4WithDuration(seconds: number) {
  const ftyp = Buffer.alloc(16)
  ftyp.writeUInt32BE(16, 0)
  ftyp.write('ftyp', 4)
  ftyp.write('mp42', 8)
  ftyp.write('isom', 12)
  const mvhdBody = Buffer.alloc(20)
  mvhdBody[0] = 0
  mvhdBody.writeUInt32BE(1000, 12)
  mvhdBody.writeUInt32BE(Math.round(seconds * 1000), 16)
  const mvhd = Buffer.alloc(8 + mvhdBody.length)
  mvhd.writeUInt32BE(mvhd.length, 0)
  mvhd.write('mvhd', 4)
  mvhdBody.copy(mvhd, 8)
  return Buffer.concat([ftyp, mvhd])
}

function limits() {
  return fake.peek(`rate_limits/${UID}`)
}

async function seedLimits(count: number, uploadPrepareCount = 0) {
  await fake.collection('rate_limits').doc(UID).set({
    windowStart: Timestamp.fromMillis(Date.now()),
    count,
    uploadPrepareCount,
  })
}

function submit(body: unknown, headers: Record<string, string> = {}) {
  return submitPost(new Request('http://127.0.0.1:8080/api/submissions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  }))
}

function prepare(body: unknown = { type: 'image', contentType: 'image/jpeg', size: 128 }, headers: Record<string, string> = {}) {
  return preparePost(new Request('http://127.0.0.1:8080/api/uploads/prepare', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  }))
}

beforeEach(async () => {
  for (const key of [
    'FIREBASE_PROJECT_ID',
    'GCLOUD_PROJECT',
    'GOOGLE_CLOUD_PROJECT',
    'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
    'FIRESTORE_EMULATOR_HOST',
    'FIREBASE_AUTH_EMULATOR_HOST',
    'FIREBASE_STORAGE_EMULATOR_HOST',
    'FIREBASE_PRIVATE_KEY',
  ]) vi.stubEnv(key, '')
  fake = new FakeFirestore()
  bucket = new MemBucket()
  h.db = fake
  h.bucket = bucket
  h.actor = { uid: UID }
  h.signMode = 'ok'
  h.signCalls = 0
  h.moderateCalls = 0
  await fake.collection('profiles').doc(UID).set({ displayName: 'Ada', role: 'visitor' })
  await seedLimits(0, 0)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isAdmin claim helper', () => {
  it('returns true only for a verified boolean admin claim', () => {
    expect(isAdmin({ admin: true } as unknown as DecodedIdToken)).toBe(true)
    expect(isAdmin({ admin: false } as unknown as DecodedIdToken)).toBe(false)
    expect(isAdmin({ admin: 'true' } as unknown as DecodedIdToken)).toBe(false)
    expect(isAdmin({ admin: 1 } as unknown as DecodedIdToken)).toBe(false)
    expect(isAdmin({ moderator: true } as unknown as DecodedIdToken)).toBe(false)
    expect(isAdmin({} as unknown as DecodedIdToken)).toBe(false)
  })
})

describe('submission quota exemption', () => {
  it('rejects unauthenticated submission and prepare requests', async () => {
    h.actor = null
    const submitted = await submit({ type: 'text', content: 'hello' })
    const prepared = await prepare()
    expect(submitted.status).toBe(401)
    expect(prepared.status).toBe(401)
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 0 })
  })

  it('lets visitors submit within the cap and returns 429 afterwards', async () => {
    for (let i = 0; i < 3; i++) {
      const response = await submit({ type: 'text', content: `visitor ${i}` })
      expect(response.status).toBe(201)
    }
    expect(limits()).toMatchObject({ count: 3 })
    const blocked = await submit({ type: 'text', content: 'visitor overflow' })
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toEqual({ error: 'Daily submission limit reached' })
    expect(fake.all('submissions')).toHaveLength(3)
  })

  it('keeps moderator-only accounts on the visitor submission cap', async () => {
    h.actor = { uid: UID, moderator: true }
    await seedLimits(3)
    const blocked = await submit({ type: 'text', content: 'moderator overflow' })
    expect(blocked.status).toBe(429)
    expect(limits()).toMatchObject({ count: 3 })
  })

  it('keeps admin=false and non-boolean admin claims capped', async () => {
    await seedLimits(3)
    for (const admin of [false, 'true', 1, '1'] as const) {
      h.actor = { uid: UID, admin }
      const blocked = await submit({ type: 'text', content: 'still capped' })
      expect(blocked.status).toBe(429)
    }
    expect(limits()).toMatchObject({ count: 3 })
  })

  it('does not grant a quota exemption from profile role, body fields, or headers', async () => {
    await fake.collection('profiles').doc(UID).set({ displayName: 'Ada', role: 'admin' })
    await seedLimits(3)
    const forgedBody = await submit({ type: 'text', content: 'forged', admin: true, role: 'admin' })
    const forgedHeader = await submit(
      { type: 'text', content: 'forged header' },
      { 'x-admin': 'true', 'x-user-role': 'admin' },
    )
    expect(forgedBody.status).toBe(429)
    expect(forgedHeader.status).toBe(429)
    expect(limits()).toMatchObject({ count: 3 })
  })

  it('lets verified administrators submit beyond three items without changing quota counters', async () => {
    h.actor = { uid: UID, admin: true }
    await seedLimits(3, 4)
    for (let i = 0; i < 4; i++) {
      const response = await submit({ type: 'text', content: `admin ${i}` })
      expect(response.status).toBe(201)
    }
    expect(fake.all('submissions')).toHaveLength(4)
    expect(limits()).toMatchObject({ count: 3, uploadPrepareCount: 4 })
  })

  it('rolls a visitor reservation back on failed text validation', async () => {
    const failed = await submit({ type: 'text', content: '' })
    expect(failed.status).toBe(400)
    expect(limits()).toMatchObject({ count: 0 })
    expect(fake.all('submissions')).toHaveLength(0)
  })

  it('does not decrement quota counters when an administrator submission fails', async () => {
    h.actor = { uid: UID, admin: true }
    await seedLimits(2, 1)
    const failed = await submit({ type: 'text', content: '' })
    expect(failed.status).toBe(400)
    expect(limits()).toMatchObject({ count: 2, uploadPrepareCount: 1 })
  })

  it('still requires a nickname for administrators', async () => {
    h.actor = { uid: UID, admin: true }
    await fake.collection('profiles').doc(UID).set({ displayName: '', role: 'admin' })
    const response = await submit({ type: 'text', content: 'admin without nickname' })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Choose a nickname before submitting.' })
  })

  it('blocks administrators when submissions are paused', async () => {
    h.actor = { uid: UID, admin: true }
    await fake.collection('system').doc('settings').set({ ugcPaused: true })
    const submitted = await submit({ type: 'text', content: 'paused admin' })
    const prepared = await prepare()
    expect(submitted.status).toBe(503)
    expect(prepared.status).toBe(503)
    expect(fake.all('submissions')).toHaveLength(0)
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 0 })
  })

  it('still rejects mismatched signatures and over-long MP4 videos for administrators', async () => {
    h.actor = { uid: UID, admin: true }
    bucket.put(PENDING_IMAGE, {
      generation: 100,
      bytes: Buffer.from('not-an-image'),
      contentType: 'image/jpeg',
      crc32c: 'crc-bad',
      md5Hash: 'md5-bad',
    })
    const badSig = await submit({ type: 'image', storagePath: PENDING_IMAGE })
    expect(badSig.status).toBe(400)

    bucket.put(PENDING_VIDEO, {
      generation: 101,
      bytes: mp4WithDuration(16),
      contentType: 'video/mp4',
      crc32c: 'crc-video',
      md5Hash: 'md5-video',
    })
    const tooLong = await submit({ type: 'video', storagePath: PENDING_VIDEO })
    expect(tooLong.status).toBe(400)
    expect(await tooLong.json()).toEqual({ error: 'Videos must be 15 seconds or shorter' })
    expect(fake.all('submissions')).toHaveLength(0)
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 0 })
  })

  it('keeps accepted administrator items pending moderation', async () => {
    h.actor = { uid: UID, admin: true }
    const response = await submit({ type: 'text', content: 'needs human review' })
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.status).toBe('pending_moderation')
    expect(fake.peek(`submissions/${body.id}`)).toMatchObject({
      status: 'pending_moderation',
      type: 'text',
    })
  })

  it('lets a verified administrator finalize an image after both quota counters are exhausted', async () => {
    h.actor = { uid: UID, admin: true }
    await seedLimits(3, 10)
    const bytes = jpeg()
    bucket.put(PENDING_IMAGE, {
      generation: 100,
      bytes,
      contentType: 'image/jpeg',
      crc32c: 'crc-good',
      md5Hash: 'md5-good',
    })
    const response = await submit({ type: 'image', storagePath: PENDING_IMAGE })
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body).toMatchObject({ ok: true, status: 'pending_moderation' })
    const canonical = `submissions/${body.id}/original`
    expect(fake.peek(`submissions/${body.id}`)).toMatchObject({
      status: 'pending_moderation',
      type: 'image',
      storagePath: canonical,
      mimeType: 'image/jpeg',
      sizeBytes: bytes.length,
    })
    expect(bucket.objects.get(canonical)?.bytes.equals(bytes)).toBe(true)
    expect(bucket.objects.get(PENDING_IMAGE)).toBeUndefined()
    expect(limits()).toMatchObject({ count: 3, uploadPrepareCount: 10 })
  })

  it('lets a verified administrator finalize a short MP4 after both quota counters are exhausted', async () => {
    h.actor = { uid: UID, admin: true }
    await seedLimits(3, 10)
    const bytes = mp4WithDuration(8)
    bucket.put(PENDING_VIDEO, {
      generation: 101,
      bytes,
      contentType: 'video/mp4',
      crc32c: 'crc-video',
      md5Hash: 'md5-video',
    })
    const response = await submit({ type: 'video', storagePath: PENDING_VIDEO })
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body).toMatchObject({ ok: true, status: 'pending_moderation' })
    const canonical = `submissions/${body.id}/original`
    expect(fake.peek(`submissions/${body.id}`)).toMatchObject({
      status: 'pending_moderation',
      type: 'video',
      storagePath: canonical,
      mimeType: 'video/mp4',
      sizeBytes: bytes.length,
      durationSeconds: 8,
    })
    expect(bucket.objects.get(canonical)?.bytes.equals(bytes)).toBe(true)
    expect(bucket.objects.get(PENDING_VIDEO)).toBeUndefined()
    expect(limits()).toMatchObject({ count: 3, uploadPrepareCount: 10 })
  })

  it('blocks a visitor when submissions are paused without reserving quota or moderating', async () => {
    await fake.collection('system').doc('settings').set({ ugcPaused: true })
    const response = await submit({ type: 'text', content: 'paused visitor' })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Submissions are temporarily paused' })
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 0 })
    expect(h.moderateCalls).toBe(0)
    expect(fake.all('submissions')).toHaveLength(0)
  })

  it('lets only one of two concurrent visitor submissions take the last remaining slot', async () => {
    await seedLimits(2)
    const [a, b] = await Promise.all([
      submit({ type: 'text', content: 'last slot a' }),
      submit({ type: 'text', content: 'last slot b' }),
    ])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([201, 429])
    expect(limits()).toMatchObject({ count: 3 })
    expect(fake.all('submissions')).toHaveLength(1)
  })
})

describe('upload preparation quota exemption', () => {
  it('keeps visitors limited to ten preparations', async () => {
    await seedLimits(0, 10)
    const blocked = await prepare()
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toEqual({ error: 'Too many upload attempts today' })
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ uploadPrepareCount: 10 })
  })

  it('keeps moderator-only accounts limited on prepare', async () => {
    h.actor = { uid: UID, moderator: true }
    await seedLimits(3, 0)
    const daily = await prepare()
    expect(daily.status).toBe(429)
    expect(await daily.json()).toEqual({ error: 'Daily submission limit reached' })

    await seedLimits(0, 10)
    const prepares = await prepare()
    expect(prepares.status).toBe(429)
    expect(h.signCalls).toBe(0)
  })

  it('lets verified administrators prepare uploads beyond both exhausted counters without mutating them', async () => {
    h.actor = { uid: UID, admin: true }
    await seedLimits(3, 10)
    for (let i = 0; i < 3; i++) {
      const response = await prepare()
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.transport).toBe('gcs-v4')
      expect(body.headers).toEqual({
        'Content-Type': 'image/jpeg',
        'x-goog-content-length-range': '128,128',
      })
    }
    expect(h.signCalls).toBe(3)
    expect(limits()).toMatchObject({ count: 3, uploadPrepareCount: 10 })
  })

  it('releases a visitor preparation when signing fails', async () => {
    h.signMode = 'fail'
    const failed = await prepare()
    expect(failed.status).toBe(500)
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 0 })
  })

  it('does not change administrator quota counters when signing fails', async () => {
    h.actor = { uid: UID, admin: true }
    await seedLimits(2, 7)
    h.signMode = 'fail'
    const failed = await prepare()
    expect(failed.status).toBe(500)
    expect(limits()).toMatchObject({ count: 2, uploadPrepareCount: 7 })
  })

  it('still enforces image and video size and MIME checks for administrators', async () => {
    h.actor = { uid: UID, admin: true }
    const oversizedImage = await prepare({ type: 'image', contentType: 'image/jpeg', size: IMAGE_MAX_BYTES + 1 })
    const oversizedVideo = await prepare({ type: 'video', contentType: 'video/mp4', size: VIDEO_MAX_BYTES + 1 })
    const badMime = await prepare({ type: 'image', contentType: 'text/html', size: 128 })
    expect(oversizedImage.status).toBe(400)
    expect(oversizedVideo.status).toBe(400)
    expect(badMime.status).toBe(400)
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 0 })
  })

  it('still requires a nickname before an administrator can prepare an upload', async () => {
    h.actor = { uid: UID, admin: true }
    await fake.collection('profiles').doc(UID).set({ displayName: '' })
    const response = await prepare()
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Choose a nickname before uploading.' })
    expect(h.signCalls).toBe(0)
  })

  it('does not let a visitor bypass prepare quotas with forged admin fields, headers, or profile role', async () => {
    await fake.collection('profiles').doc(UID).set({ displayName: 'Ada', role: 'admin' })
    await seedLimits(3, 0)
    const forgedBody = await prepare({
      type: 'image',
      contentType: 'image/jpeg',
      size: 128,
      admin: true,
      role: 'admin',
    })
    expect(forgedBody.status).toBe(429)
    expect(await forgedBody.json()).toEqual({ error: 'Daily submission limit reached' })

    await seedLimits(0, 10)
    const forgedHeader = await prepare(
      { type: 'image', contentType: 'image/jpeg', size: 128 },
      { 'x-admin': 'true', 'x-user-role': 'admin' },
    )
    expect(forgedHeader.status).toBe(429)
    expect(await forgedHeader.json()).toEqual({ error: 'Too many upload attempts today' })
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 10 })
  })
})
