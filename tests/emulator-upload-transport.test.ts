/**
 * The emulator receiver is a demo-loopback transport.
 * It must not replace V4 signing when the gate is closed or credentials are present.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Timestamp } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'
import { EMULATOR_UPLOAD_TRANSPORT, GCS_V4_TRANSPORT } from '@/lib/firebase/emulator-gate'

const h = vi.hoisted(() => ({
  db: null as unknown,
  actor: null as { uid: string } | null,
  signCalls: 0,
  saved: [] as Array<{ path: string; bytes: Buffer; contentType?: string; precondition?: { ifGenerationMatch?: number } }>,
}))

vi.mock('@/lib/firebase/admin', () => ({
  get db() { return h.db },
  getBucket() {
    return {
      file(path: string) {
        return {
          getSignedUrl() {
            h.signCalls += 1
            return Promise.resolve(['https://storage.googleapis.com/signed-upload'])
          },
          save(bytes: Buffer, opts: { contentType?: string; preconditionOpts?: { ifGenerationMatch?: number } }) {
            h.saved.push({ path, bytes: Buffer.from(bytes), contentType: opts.contentType, precondition: opts.preconditionOpts })
            return Promise.resolve()
          },
        }
      },
    }
  },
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

const { POST } = await import('../app/api/uploads/prepare/route')
const { PUT } = await import('../app/api/uploads/emulator-put/route')

const UID = 'user_1'
const DEMO_ENV: Record<string, string> = {
  FIREBASE_PROJECT_ID: 'demo-writtenboard',
  GCLOUD_PROJECT: 'demo-writtenboard',
  GOOGLE_CLOUD_PROJECT: 'demo-writtenboard',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  FIREBASE_STORAGE_BUCKET: 'demo-writtenboard.appspot.com',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'demo-writtenboard.appspot.com',
  FIREBASE_PRIVATE_KEY: '',
  FIREBASE_CLIENT_EMAIL: '',
  GOOGLE_APPLICATION_CREDENTIALS: '',
  CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: '',
  FIREBASE_CONFIG: '',
  WRITTENBOARD_CONFIRM_PRODUCTION: '',
  WRITTENBOARD_ENV: '',
  WRITTENBOARD_RUNTIME: '',
}

let fake: FakeFirestore

function applyEnv(extra: Record<string, string> = {}) {
  for (const [key, value] of Object.entries({ ...DEMO_ENV, ...extra })) vi.stubEnv(key, value)
}

beforeEach(async () => {
  fake = new FakeFirestore()
  h.db = fake
  h.actor = { uid: UID }
  h.signCalls = 0
  h.saved = []
  applyEnv()
  await fake.collection('profiles').doc(UID).set({ displayName: 'Ada' })
  await fake.collection('rate_limits').doc(UID).set({
    windowStart: Timestamp.fromMillis(Date.now()),
    count: 0,
    uploadPrepareCount: 0,
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function prepare(url = 'http://127.0.0.1:3117/api/uploads/prepare', size = 4) {
  return POST(new Request(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ type: 'image', contentType: 'image/jpeg', size }),
  }))
}

function limits() {
  return fake.peek(`rate_limits/${UID}`)
}

describe('emulator upload transport', () => {
  it('issues a loopback receiver without calling V4 signing', async () => {
    const response = await prepare()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.transport).toBe(EMULATOR_UPLOAD_TRANSPORT)
    expect(body.uploadUrl).toMatch(/^http:\/\/127\.0\.0\.1:3117\/api\/uploads\/emulator-put\?grant=/)
    expect(body.headers).toEqual({
      'Content-Type': 'image/jpeg',
      'x-goog-content-length-range': '4,4',
    })
    expect(JSON.stringify(body)).not.toContain('storage.googleapis.com')
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ uploadPrepareCount: 1 })

    const grantId = new URL(body.uploadUrl).searchParams.get('grant') || ''
    expect(fake.peek(`emulator_upload_grants/${grantId}`)).toMatchObject({
      uid: UID,
      storagePath: body.storagePath,
      contentType: 'image/jpeg',
      size: 4,
      kind: 'image',
    })
  })

  it('writes the exact bytes and pins generation 0', async () => {
    const prepared = await (await prepare()).json()
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
    const put = await PUT(new Request(prepared.uploadUrl, {
      method: 'PUT',
      headers: {
        authorization: 'Bearer test-token',
        ...prepared.headers,
      },
      body: bytes,
    }))
    expect(put.status).toBe(200)
    expect(await put.json()).toEqual({ ok: true, transport: EMULATOR_UPLOAD_TRANSPORT })
    expect(h.saved).toEqual([{
      path: prepared.storagePath,
      bytes,
      contentType: 'image/jpeg',
      precondition: { ifGenerationMatch: 0 },
    }])
    const grantId = new URL(prepared.uploadUrl).searchParams.get('grant') || ''
    expect(fake.peek(`emulator_upload_grants/${grantId}`)).toBeUndefined()
  })

  it('rejects a different body length, another user, and an expired grant', async () => {
    const prepared = await (await prepare()).json()
    const mismatch = await PUT(new Request(prepared.uploadUrl, {
      method: 'PUT',
      headers: {
        authorization: 'Bearer test-token',
        ...prepared.headers,
      },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]),
    }))
    expect(mismatch.status).toBe(400)
    expect(h.saved).toHaveLength(0)

    h.actor = { uid: 'other_user' }
    const stolen = await PUT(new Request(prepared.uploadUrl, {
      method: 'PUT',
      headers: {
        authorization: 'Bearer test-token',
        ...prepared.headers,
      },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    }))
    expect(stolen.status).toBe(403)
    expect(h.saved).toHaveLength(0)

    h.actor = { uid: UID }
    const grantId = new URL(prepared.uploadUrl).searchParams.get('grant') || ''
    const grant = fake.peek(`emulator_upload_grants/${grantId}`)
    await fake.collection('emulator_upload_grants').doc(grantId).set({ ...grant, expiresAtMs: Date.now() - 1000 })
    const expired = await PUT(new Request(prepared.uploadUrl, {
      method: 'PUT',
      headers: {
        authorization: 'Bearer test-token',
        ...prepared.headers,
      },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    }))
    expect(expired.status).toBe(410)
    expect(h.saved).toHaveLength(0)
  })

  it('returns 404 when the gate is closed and does not write', async () => {
    const prepared = await (await prepare()).json()
    applyEnv({ FIREBASE_PROJECT_ID: 'writtenboard', GCLOUD_PROJECT: 'writtenboard', GOOGLE_CLOUD_PROJECT: 'writtenboard', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard' })
    const hidden = await PUT(new Request(prepared.uploadUrl, {
      method: 'PUT',
      headers: {
        authorization: 'Bearer test-token',
        ...prepared.headers,
      },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    }))
    expect(hidden.status).toBe(404)
    expect(h.saved).toHaveLength(0)
  })

  it('keeps V4 signing when a private key is present', async () => {
    applyEnv({ FIREBASE_PRIVATE_KEY: 'not-a-real-key' })
    const response = await prepare()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.transport).toBe(GCS_V4_TRANSPORT)
    expect(body.uploadUrl).toBe('https://storage.googleapis.com/signed-upload')
    expect(h.signCalls).toBe(1)
    expect(fake.all('emulator_upload_grants')).toHaveLength(0)
    expect(limits()).toMatchObject({ uploadPrepareCount: 1 })
  })

  it('releases the reservation when the request origin is not loopback', async () => {
    const response = await prepare('http://example.com/api/uploads/prepare')
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Could not prepare upload' })
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ uploadPrepareCount: 0 })
    expect(fake.all('emulator_upload_grants')).toHaveLength(0)
  })
})
