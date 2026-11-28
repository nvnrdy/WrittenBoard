/**
 * A failed signature must not consume a successful upload attempt.
 * Concurrent requests still share one transactional counter. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Timestamp } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'

type Signer = { resolve: (url: string) => void; reject: (err: Error) => void }

const h = vi.hoisted(() => ({
  db: null as unknown,
  actor: null as { uid: string } | null,
  mode: 'ok' as 'ok' | 'fail' | 'hold',
  signers: [] as Signer[],
  signCalls: 0,
}))

vi.mock('@/lib/firebase/admin', () => ({
  get db() { return h.db },
  getBucket() {
    return {
      file() {
        return {
          getSignedUrl() {
            h.signCalls += 1
            if (h.mode === 'fail') return Promise.reject(new Error('sign failed'))
            if (h.mode === 'ok') return Promise.resolve(['https://signed.example/upload'])
            return new Promise((resolve, reject) => {
              h.signers.push({
                resolve: (url: string) => resolve([url]),
                reject,
              })
            })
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

const UID = 'user_1'

let fake: FakeFirestore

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
  h.db = fake
  h.actor = { uid: UID }
  h.mode = 'ok'
  h.signers = []
  h.signCalls = 0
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

function prepare(body: unknown = { type: 'image', contentType: 'image/jpeg', size: 128 }) {
  return POST(new Request('http://127.0.0.1:8080/api/uploads/prepare', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  }))
}

function limits() {
  return fake.peek(`rate_limits/${UID}`)
}

async function waitForSigners(count: number) {
  for (let i = 0; i < 40; i++) {
    if (h.signers.length >= count) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`expected ${count} held signatures, saw ${h.signers.length}`)
}

describe('upload prepare quota', () => {
  it('releases the attempt when signing fails and lets the retry succeed', async () => {
    h.mode = 'fail'
    const failed = await prepare()
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'Could not prepare upload' })
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 0 })

    h.mode = 'ok'
    const retried = await prepare()
    expect(retried.status).toBe(200)
    const body = await retried.json()
    expect(body.ok).toBe(true)
    expect(body.transport).toBe('gcs-v4')
    expect(body.uploadUrl).toBe('https://signed.example/upload')
    expect(String(body.storagePath)).toMatch(/^pending-uploads\/user_1\/[0-9a-f-]+\.jpg$/)
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 1 })
  })

  it('does not exhaust the daily upload cap with signing failures', async () => {
    h.mode = 'fail'
    for (let i = 0; i < 10; i++) {
      const response = await prepare()
      expect(response.status).toBe(500)
    }
    expect(limits()).toMatchObject({ uploadPrepareCount: 0 })
    expect(h.signCalls).toBe(10)

    h.mode = 'ok'
    const response = await prepare()
    expect(response.status).toBe(200)
    expect(limits()).toMatchObject({ uploadPrepareCount: 1 })
  })

  it('keeps one charge when concurrent signing has one failure and one success', async () => {
    h.mode = 'hold'
    const first = prepare()
    const second = prepare()
    await waitForSigners(2)
    expect(limits()).toMatchObject({ uploadPrepareCount: 2 })
    h.signers[0].reject(new Error('sign failed'))
    h.signers[1].resolve('https://signed.example/one')
    const [failed, ok] = await Promise.all([first, second])
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'Could not prepare upload' })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ ok: true, uploadUrl: 'https://signed.example/one' })
    expect(limits()).toMatchObject({ count: 0, uploadPrepareCount: 1 })
  })

  it('releases every concurrent reservation when each signature fails', async () => {
    h.mode = 'hold'
    const first = prepare()
    const second = prepare()
    await waitForSigners(2)
    h.signers[0].reject(new Error('sign failed'))
    h.signers[1].reject(new Error('sign failed'))
    const [a, b] = await Promise.all([first, second])
    expect(a.status).toBe(500)
    expect(b.status).toBe(500)
    expect(limits()).toMatchObject({ uploadPrepareCount: 0 })

    h.mode = 'ok'
    h.signers = []
    const retried = await prepare()
    expect(retried.status).toBe(200)
    expect(limits()).toMatchObject({ uploadPrepareCount: 1 })
  })

  it('still lets only one of two concurrent requests pass the remaining slot', async () => {
    await fake.collection('rate_limits').doc(UID).set({
      windowStart: Timestamp.fromMillis(Date.now()),
      count: 0,
      uploadPrepareCount: 9,
    })
    h.mode = 'hold'
    const first = prepare()
    const second = prepare()
    await waitForSigners(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.signers).toHaveLength(1)
    expect(limits()).toMatchObject({ uploadPrepareCount: 10 })
    h.signers[0].resolve('https://signed.example/last')
    const [a, b] = await Promise.all([first, second])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([200, 429])
    expect(limits()).toMatchObject({ uploadPrepareCount: 10 })
    expect(h.signCalls).toBe(1)
  })

  it('does not sign or change the submission count when the cap, pause, or signing blocks the request', async () => {
    await fake.collection('rate_limits').doc(UID).set({
      windowStart: Timestamp.fromMillis(Date.now()),
      count: 2,
      uploadPrepareCount: 10,
    })
    const capped = await prepare()
    expect(capped.status).toBe(429)
    expect(await capped.json()).toEqual({ error: 'Too many upload attempts today' })
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ count: 2, uploadPrepareCount: 10 })

    await fake.collection('rate_limits').doc(UID).set({
      windowStart: Timestamp.fromMillis(Date.now()),
      count: 2,
      uploadPrepareCount: 0,
    })
    h.mode = 'fail'
    const failed = await prepare()
    expect(failed.status).toBe(500)
    expect(limits()).toMatchObject({ count: 2, uploadPrepareCount: 0 })

    await fake.collection('rate_limits').doc(UID).set({
      windowStart: Timestamp.fromMillis(Date.now()),
      count: 3,
      uploadPrepareCount: 0,
    })
    h.mode = 'ok'
    h.signCalls = 0
    const daily = await prepare()
    expect(daily.status).toBe(429)
    expect(await daily.json()).toEqual({ error: 'Daily submission limit reached' })
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ count: 3, uploadPrepareCount: 0 })

    await fake.collection('system').doc('settings').set({ ugcPaused: true })
    await fake.collection('rate_limits').doc(UID).set({
      windowStart: Timestamp.fromMillis(Date.now()),
      count: 1,
      uploadPrepareCount: 1,
    })
    const paused = await prepare()
    expect(paused.status).toBe(503)
    expect(h.signCalls).toBe(0)
    expect(limits()).toMatchObject({ count: 1, uploadPrepareCount: 1 })
  })
})
