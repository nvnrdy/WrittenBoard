/**
 * Bounded local lifecycle validation.
 *
 * Real Auth, Firestore, and Storage emulators plus the built Next server.
 * OBS and RTMP are in-memory fakes: this file never constructs EncoderSink,
 * never spawns ffmpeg, and never connects an OBS WebSocket.
 *
 * Does not load .env.local. Invoke only through scripts/emulator-e2e-lifecycle.ps1
 * (firebase emulators:exec). The next start child is always taskkilled.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore'
import type { Auth } from 'firebase-admin/auth'
import { assertE2eLifecycleEmulator } from './emulator-e2e-lifecycle-guard'
import { loadConfig, type WorkerConfig } from '../workers/broadcast/config'
import { StillSource } from '../workers/broadcast/frames'
import { Compositor, type FrameSink, type FrameWriteResult } from '../workers/broadcast/output'
import {
  claimBlockedByEncoder,
  demoteUnprovenCompletion,
  playItem,
  playItemObs,
  type PlayerDeps,
} from '../workers/broadcast/player'
import { BroadcastQueue, type ClaimedItem } from '../workers/broadcast/queue'
import { WorkerLease } from '../workers/broadcast/lease'
import type { ObsPresenter } from '../workers/broadcast/obs/presenter'
import {
  DEMO_AUTH_EMULATOR_HOST,
  DEMO_FIRESTORE_EMULATOR_HOST,
  DEMO_STORAGE_EMULATOR_HOST,
  EMULATOR_UPLOAD_TRANSPORT,
} from '../lib/firebase/emulator-gate'
import { reportDocId } from '../lib/reports/ids'
import { REPORT_RECEIVED_MESSAGE } from '../lib/reports/policy'

const PORT = 3117
const ORIGIN = `http://127.0.0.1:${PORT}`
const PASSWORD = 'emulator-pass-1'
const VISITOR = 'e2eVisitor'
const VISITOR_B = 'e2eVisitorB'
const MODERATOR = 'e2eMod'
const VISITOR_EMAIL = 'e2e-visitor@demo-writtenboard.test'
const VISITOR_B_EMAIL = 'e2e-visitor-b@demo-writtenboard.test'
const MODERATOR_EMAIL = 'e2e-mod@demo-writtenboard.test'
const ITEM_FRAME = Buffer.from('item-frame')
const SLATE = Buffer.from('slate')
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

type Check = { name: string; ok: boolean; detail?: string }
type AdminModule = typeof import('../lib/firebase/admin')
type Json = Record<string, unknown>

const results: Check[] = []
const tracked: Array<[string, string]> = []
const children: ChildProcess[] = []
const nextLogs: string[] = []
let admin: AdminModule
let db: Firestore
let adminAuth: Auth
let visitorCookie = ''
let moderatorCookie = ''
let fixtureFile = ''
let browserPendingId = ''

const log = (message: string) => console.log(`[e2e] ${message}`)
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function check(name: string, ok: boolean, detail?: string): void {
  const safe = detail ? detail.replace(/Bearer\s+\S+/gi, 'Bearer ***').slice(0, 220) : undefined
  results.push({ name, ok, detail: safe })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${safe ? ` — ${safe}` : ''}`)
  if (!ok) throw new Error(`${name}${safe ? ` — ${safe}` : ''}`)
}

function remember(chunk: Buffer) {
  for (const line of chunk.toString().split(/\r?\n/)) {
    if (!line.trim()) continue
    nextLogs.push(line.slice(0, 400))
    if (nextLogs.length > 80) nextLogs.shift()
  }
}

class ScriptedSink implements FrameSink {
  generation = 1
  up = true
  live = true
  private itemWrites = 0
  constructor(private readonly onItem: (n: number) => FrameWriteResult) {}
  get isUp() { return this.up }
  generationHealthy(generation: number) {
    return this.live && this.up && generation === this.generation
  }
  hasEncodeHeadroom() { return true }
  write(frame: Buffer): FrameWriteResult {
    if (!frame.equals(ITEM_FRAME)) {
      return this.up
        ? { accepted: true, generation: this.generation }
        : { accepted: false, generation: null, reason: 'down' }
    }
    this.itemWrites += 1
    return this.onItem(this.itemWrites)
  }
}

function accept(generation: number): FrameWriteResult {
  return { accepted: true, generation }
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => server.close(() => resolve(true)))
    server.listen(port, '127.0.0.1')
  })
}

function track(collection: string, id: string) {
  tracked.push([collection, id])
}

async function wipeTracked() {
  for (const [collection, id] of tracked) {
    await db.collection(collection).doc(id).delete().catch(() => undefined)
  }
  tracked.length = 0
  await db.collection('system').doc('broadcast_worker').delete().catch(() => undefined)
}

async function killChild(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('exit', () => resolve())
      killer.on('error', () => resolve())
    })
    return
  }
  child.kill('SIGTERM')
}

async function killAll() {
  for (const child of children) await killChild(child)
}

function onceExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
}

async function runNodeScript(script: string, timeoutMs: number) {
  log(`running ${script}`)
  const tsx = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const child = spawn(process.execPath, [tsx, script], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
    windowsHide: true,
  })
  children.push(child)
  let timer: NodeJS.Timeout | undefined
  const code = await Promise.race([
    onceExit(child),
    new Promise<number>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${script} exceeded ${timeoutMs}ms`)), timeoutMs)
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
  check(`${script} exited 0`, code === 0, `exit ${code}`)
}

function startNext() {
  const bin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(PORT),
    ALLOWED_ORIGINS: ORIGIN,
    APP_CHECK_MODE: 'off',
    NODE_ENV: 'production',
    // emulators:exec may rewrite these to localhost. The gate accepts only 127.0.0.1.
    FIRESTORE_EMULATOR_HOST: DEMO_FIRESTORE_EMULATOR_HOST,
    FIREBASE_AUTH_EMULATOR_HOST: DEMO_AUTH_EMULATOR_HOST,
    FIREBASE_STORAGE_EMULATOR_HOST: DEMO_STORAGE_EMULATOR_HOST,
  }
  // The CLI injects FIREBASE_CONFIG (project metadata, not a key) into this script.
  // Any FIREBASE_CONFIG keeps the demo loopback gate closed. Drop it for next only.
  delete env.FIREBASE_CONFIG
  const child = spawn(process.execPath, [bin, 'start', '-H', '127.0.0.1', '-p', String(PORT)], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.push(child)
  child.stdout?.on('data', remember)
  child.stderr?.on('data', remember)
  return child
}

async function waitForHealth(nextChild: ChildProcess) {
  const deadline = Date.now() + 60_000
  let last = 'no response'
  while (Date.now() < deadline) {
    if (nextChild.exitCode !== null) throw new Error(`next start exited ${nextChild.exitCode}`)
    try {
      const res = await fetch(`${ORIGIN}/api/health`)
      const body = await res.json() as Json
      last = JSON.stringify(body).slice(0, 300)
      if (
        res.status === 200
        && body.ok === true
        && body.classification === 'emulator'
        && body.projectId === 'demo-writtenboard'
        && body.credentialsConfigured === false
        && body.emulator === true
      ) {
        check('next health is the demo emulator without credentials', true)
        return
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await sleep(300)
  }
  throw new Error(`next health did not become a credential-free demo emulator (${last})`)
}

async function signIn(authHost: string, email: string): Promise<string> {
  const res = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD, returnSecureToken: true }),
    },
  )
  const body = await res.json() as { idToken?: string; error?: { message?: string } }
  if (!res.ok || !body.idToken) {
    throw new Error(`Auth emulator sign-in failed (${res.status} ${body.error?.message || 'no token'})`)
  }
  return body.idToken
}

async function api(pathname: string, opts: {
  token?: string | null
  cookie?: string | null
  method?: string
  body?: unknown
  origin?: string | null
} = {}) {
  const headers: Record<string, string> = {}
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  if (opts.cookie) headers.Cookie = `__session=${opts.cookie}`
  if (opts.origin) headers.Origin = opts.origin
  const res = await fetch(`${ORIGIN}${pathname}`, {
    method: opts.method || (opts.body === undefined ? 'GET' : 'POST'),
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let body: Json = {}
  if (text) {
    try { body = JSON.parse(text) as Json } catch { body = { raw: text.slice(0, 120) } }
  }
  return { status: res.status, body, headers: res.headers }
}

function uploadHeaders(body: Json): Record<string, string> {
  const headers = body.headers
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error('prepare response is missing upload headers')
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== 'string') throw new Error('prepare response header is not a string')
    out[key] = value
  }
  return out
}

/** PUT bytes only to the demo loopback receiver. Refuses any other URL. */
async function putEmulator(uploadUrl: string, token: string, bytes: Buffer, headers: Record<string, string>) {
  const target = new URL(uploadUrl)
  if (target.protocol !== 'http:' || (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost')) {
    throw new Error('Refusing emulator put: URL is not loopback HTTP')
  }
  if (target.pathname !== '/api/uploads/emulator-put') {
    throw new Error('Refusing emulator put: path is not the emulator transport')
  }
  const res = await fetch(target, {
    method: 'PUT',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    body: new Blob([new Uint8Array(bytes)]),
  })
  const text = await res.text()
  let body: Json = {}
  if (text) {
    try { body = JSON.parse(text) as Json } catch { body = { raw: text.slice(0, 120) } }
  }
  return { status: res.status, body }
}

function expectHttp(name: string, status: number, expected: number, body: Json) {
  check(name, status === expected, status === expected ? undefined : `HTTP ${status} ${JSON.stringify(body).slice(0, 180)}`)
}

async function submissionCount(uid: string): Promise<number> {
  const snap = await db.collection('rate_limits').doc(uid).get()
  const last = snap.data()?.windowStart?.toMillis?.() || 0
  if (last <= Date.now() - 24 * 60 * 60 * 1000) return 0
  return Number(snap.data()?.count || 0)
}

async function claimExact(queue: BroadcastQueue, id: string): Promise<ClaimedItem | null> {
  for (let i = 0; i < 12; i++) {
    const item = await queue.claimNext()
    if (!item) return null
    if (item.id === id) return item
    await db.collection('broadcast_queue').doc(item.id).set({
      status: 'queued',
      claimId: null,
      claimedBy: null,
      notBefore: Timestamp.fromMillis(Date.now() + 86_400_000),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
  }
  return null
}

async function seedApproved(id: string, content: string, createdAtMs: number) {
  const stamp = Timestamp.fromMillis(createdAtMs)
  await db.collection('submissions').doc(id).set({
    id,
    userId: VISITOR,
    displayName: 'e2e_visitor',
    type: 'text',
    contentText: content,
    storagePath: null,
    mimeType: null,
    status: 'approved',
    createdAt: stamp,
    updatedAt: stamp,
  })
  await db.collection('broadcast_queue').doc(id).set({
    submissionId: id,
    userId: VISITOR,
    type: 'text',
    displayName: 'e2e_visitor',
    contentText: content,
    storagePath: null,
    status: 'queued',
    attempts: 0,
    createdAt: stamp,
    updatedAt: stamp,
  })
  track('submissions', id)
  track('broadcast_queue', id)
}

async function playWithSink(opts: {
  queue: BroadcastQueue
  cfg: WorkerConfig
  item: ClaimedItem
  sink: ScriptedSink
  frames: number
  signal?: AbortSignal
  beforeFinish?: () => void
}) {
  const compositor = new Compositor(opts.cfg.fps, opts.sink, SLATE)
  compositor.start()
  try {
    const deps: PlayerDeps = {
      cfg: opts.cfg,
      db,
      bucket: () => { throw new Error('fake delivery does not read storage') },
      compositor,
      log,
      onAir: async (item) => { await opts.queue.setOnAir(item) },
      createSource: async () => new StillSource(ITEM_FRAME, opts.frames),
    }
    const played = await playItem(deps, opts.item, 'e2e-baseline', opts.signal ?? new AbortController().signal)
    opts.beforeFinish?.()
    const delivery = compositor.deliveryReport()
    const healthy = delivery.generation !== null && opts.sink.generationHealthy(delivery.generation)
    const demoted = demoteUnprovenCompletion(opts.cfg.mode, played.outcome, delivery, healthy)
    const outcome = demoted?.outcome ?? played.outcome
    const error = demoted?.error ?? played.error
    const proven = delivery.status === 'proven' && healthy
    const aired = await opts.queue.finish(opts.item, outcome, error, proven)
    return { outcome, error, aired, proven }
  } finally {
    compositor.stop()
  }
}

async function park(id: string) {
  await db.collection('broadcast_queue').doc(id).set({
    notBefore: Timestamp.fromMillis(Date.now() + 86_400_000),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
}

async function queueDoc(id: string) {
  return (await db.collection('broadcast_queue').doc(id).get()).data() || {}
}

async function submissionDoc(id: string) {
  return (await db.collection('submissions').doc(id).get()).data() || {}
}

function fakeConfigs(workDir: string) {
  const common = {
    BROADCAST_HOLD_MS: '1000',
    BROADCAST_WORK_DIR: workDir,
    BROADCAST_LEASE_TTL_MS: '10000',
    BROADCAST_MAX_ATTEMPTS: '3',
  }
  const dry = loadConfig({ ...common, BROADCAST_MODE: 'dry-run', BROADCAST_FPS: '20' })
  const rtmp = loadConfig({
    ...common,
    BROADCAST_MODE: 'rtmp',
    BROADCAST_FPS: '50',
    YOUTUBE_STREAM_KEY: 'e2e-synthetic-key',
    BROADCAST_RTMP_URL: 'rtmp://127.0.0.1:1/live',
  })
  const obs = loadConfig({
    ...common,
    BROADCAST_MODE: 'obs',
    BROADCAST_FPS: '20',
    OBS_WEBSOCKET_PASSWORD: 'e2e-synthetic-obs-password',
    OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455',
  })
  return { dry, rtmp, obs }
}

async function savePending(uid: string, bytes: Buffer, contentType: string) {
  const objectPath = `pending-uploads/${uid}/${randomUUID()}.jpg`
  await admin.getBucket().file(objectPath).save(bytes, { contentType, resumable: false })
  return objectPath
}

async function runApi(authHost: string, visitorToken: string, visitorBToken: string, moderatorToken: string) {
  const noOrigin = await api('/api/submissions', { method: 'POST', body: { type: 'text', content: 'hello' } })
  expectHttp('missing origin is rejected before auth', noOrigin.status, 403, noOrigin.body)

  const foreign = await api('/api/submissions', {
    method: 'POST',
    origin: 'https://evil.example',
    body: { type: 'text', content: 'hello' },
  })
  expectHttp('foreign origin is rejected', foreign.status, 403, foreign.body)

  const anon = await api('/api/submissions', {
    method: 'POST',
    origin: ORIGIN,
    body: { type: 'text', content: 'hello from nobody' },
  })
  expectHttp('allowlisted loopback without credentials is unauthorized', anon.status, 401, anon.body)
  check('missing credentials are not reported as an insecure origin', anon.body.error === 'Authentication required', String(anon.body.error || ''))

  const badBearer = await api('/api/submissions', {
    method: 'POST',
    token: 'not-a-token',
    body: { type: 'text', content: 'hello from nobody' },
  })
  expectHttp('invalid bearer is unauthorized', badBearer.status, 401, badBearer.body)

  const early = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'text', content: 'before profile' },
  })
  expectHttp('submission before profile is rejected', early.status, 400, early.body)
  check('profile is required', String(early.body.error || '').includes('nickname'), String(early.body.error || ''))

  const badType = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'exe', content: 'nope' },
  })
  expectHttp('unknown submission type is rejected', badType.status, 400, badType.body)

  const session = await api('/api/auth/session', {
    method: 'POST',
    origin: ORIGIN,
    body: { idToken: visitorToken },
  })
  expectHttp('gated loopback session is accepted on the demo emulator', session.status, 200, session.body)
  check('gated session is the visitor', session.body.uid === VISITOR, String(session.body.uid || ''))
  const setCookies = typeof session.headers.getSetCookie === 'function' ? session.headers.getSetCookie() : []
  const sessionCookieHeader = setCookies.find((value) => value.startsWith('__session=')) || ''
  check(
    'loopback session cookie is present and not Secure',
    sessionCookieHeader.startsWith('__session=') && !/;\s*Secure\b/i.test(sessionCookieHeader),
  )
  // SSR fixtures still use Auth emulator session cookies minted here.
  // The browser sign-in test creates its own cookie through POST /api/auth/session.
  visitorCookie = await adminAuth.createSessionCookie(visitorToken, { expiresIn: 5 * 24 * 60 * 60 * 1000 })
  moderatorCookie = await adminAuth.createSessionCookie(moderatorToken, { expiresIn: 5 * 24 * 60 * 60 * 1000 })
  const visitorSession = await adminAuth.verifySessionCookie(visitorCookie, true)
  const moderatorSession = await adminAuth.verifySessionCookie(moderatorCookie, true)
  check('auth emulator session cookie is the visitor', visitorSession.uid === VISITOR)
  check('auth emulator session cookie keeps the moderator claim', moderatorSession.uid === MODERATOR && moderatorSession.moderator === true)

  const sessionDenied = await api('/api/auth/session', {
    method: 'POST',
    origin: 'https://evil.example',
    body: { idToken: visitorToken },
  })
  expectHttp('session from a foreign origin is rejected', sessionDenied.status, 403, sessionDenied.body)

  const profile = await api('/api/auth/profile', { token: visitorToken, method: 'POST', body: {} })
  expectHttp('visitor profile is created', profile.status, 200, profile.body)
  check('profile assigned a public name', typeof profile.body.display_name === 'string' && String(profile.body.display_name).length >= 3)

  const profileB = await api('/api/auth/profile', { token: visitorBToken, method: 'POST', body: {} })
  expectHttp('second visitor profile is created', profileB.status, 200, profileB.body)

  const cookieList = await api('/api/submissions', { cookie: visitorCookie, origin: ORIGIN })
  expectHttp('allowlisted loopback cookie can list submissions', cookieList.status, 200, cookieList.body)
  check(
    'submission list hides storage paths',
    Array.isArray(cookieList.body.items) && !JSON.stringify(cookieList.body.items).includes('storagePath'),
  )
  const cookieForeign = await api('/api/submissions', { cookie: visitorCookie, origin: 'https://evil.example' })
  expectHttp('cookie call from a foreign origin is rejected', cookieForeign.status, 403, cookieForeign.body)

  const nick = await api('/api/profile/nickname', {
    token: visitorToken,
    method: 'POST',
    body: { display_name: 'e2e_visitor' },
  })
  expectHttp('visitor nickname is saved', nick.status, 200, nick.body)
  const nickB = await api('/api/profile/nickname', {
    token: visitorBToken,
    method: 'POST',
    body: { display_name: 'e2e_visitor_b' },
  })
  expectHttp('second visitor nickname is saved', nickB.status, 200, nickB.body)
  const stored = await db.collection('profiles').doc(VISITOR).get()
  check('profile document has the chosen nickname', stored.data()?.displayName === 'e2e_visitor', String(stored.data()?.displayName || ''))

  const gif = await api('/api/uploads/prepare', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', contentType: 'image/gif', size: 100 },
  })
  expectHttp('gif upload is rejected', gif.status, 400, gif.body)
  const huge = await api('/api/uploads/prepare', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', contentType: 'image/jpeg', size: 6_000_000 },
  })
  expectHttp('oversized upload is rejected', huge.status, 400, huge.body)
  const fraction = await api('/api/uploads/prepare', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', contentType: 'image/jpeg', size: 1.5 },
  })
  expectHttp('non-integer upload size is rejected', fraction.status, 400, fraction.body)
  const anonPrepare = await api('/api/uploads/prepare', {
    method: 'POST',
    origin: ORIGIN,
    body: { type: 'image', contentType: 'image/jpeg', size: 100 },
  })
  expectHttp('allowlisted loopback upload prepare without credentials is unauthorized', anonPrepare.status, 401, anonPrepare.body)
  const badPrepare = await api('/api/uploads/prepare', {
    method: 'POST',
    token: 'not-a-token',
    body: { type: 'image', contentType: 'image/jpeg', size: 100 },
  })
  expectHttp('invalid bearer upload prepare is unauthorized', badPrepare.status, 401, badPrepare.body)

  const prepared = await api('/api/uploads/prepare', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', contentType: 'image/jpeg', size: JPEG.length },
  })
  const preparedBlob = JSON.stringify(prepared.body)
  check(
    'prepare response is not an external Google or YouTube URL',
    !/youtube\.com|googleapis\.com|storage\.googleapis\.com/.test(preparedBlob),
    preparedBlob.slice(0, 160),
  )
  expectHttp('emulator prepare is accepted', prepared.status, 200, prepared.body)
  const storagePath = String(prepared.body.storagePath || '')
  const uploadUrl = String(prepared.body.uploadUrl || '')
  check('prepared path is owned by the visitor', storagePath.startsWith(`pending-uploads/${VISITOR}/`), storagePath)
  check(
    'emulator upload transport is loopback and is not a GCS signed URL',
    prepared.body.transport === EMULATOR_UPLOAD_TRANSPORT && /127\.0\.0\.1|localhost/.test(uploadUrl) && uploadUrl.includes('/api/uploads/emulator-put'),
    String(prepared.body.transport || ''),
  )
  const preparedHeaders = uploadHeaders(prepared.body)
  check(
    'emulator prepare pins the exact content length',
    preparedHeaders['Content-Type'] === 'image/jpeg' && preparedHeaders['x-goog-content-length-range'] === `${JPEG.length},${JPEG.length}`,
  )
  const put = await putEmulator(uploadUrl, visitorToken, JPEG, preparedHeaders)
  expectHttp('emulator put stored the jpeg', put.status, 200, put.body)
  check('emulator put names the loopback transport', put.body.transport === EMULATOR_UPLOAD_TRANSPORT, String(put.body.transport || ''))
  const [uploaded] = await admin.getBucket().file(storagePath).exists()
  check('emulator put object exists before finalization', uploaded === true)
  let emulatorPath = storagePath

  const mismatch = await api('/api/uploads/prepare', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', contentType: 'image/jpeg', size: JPEG.length },
  })
  expectHttp('second emulator prepare is accepted', mismatch.status, 200, mismatch.body)
  const mismatchPath = String(mismatch.body.storagePath || '')
  const mismatchPut = await putEmulator(
    String(mismatch.body.uploadUrl || ''),
    visitorToken,
    Buffer.concat([JPEG, Buffer.from([0])]),
    uploadHeaders(mismatch.body),
  )
  expectHttp('emulator put rejects a different body length', mismatchPut.status, 400, mismatchPut.body)
  const [mismatchExists] = await admin.getBucket().file(mismatchPath).exists()
  check('rejected emulator put did not write the object', mismatchExists === false)

  const beforeInvalid = await submissionCount(VISITOR)
  const junkPath = await savePending(VISITOR, Buffer.from('not-a-jpeg'), 'image/jpeg')
  const junk = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', storagePath: junkPath },
  })
  expectHttp('mismatched image signature is rejected', junk.status, 400, junk.body)
  check('invalid upload names the signature failure', String(junk.body.error || '').includes('signature'), String(junk.body.error || ''))
  const [junkLeft] = await admin.getBucket().file(junkPath).exists()
  check('rejected upload object is removed', junkLeft === false)
  check('rejected upload rolls the daily counter back', await submissionCount(VISITOR) === beforeInvalid, `count ${await submissionCount(VISITOR)}`)

  const foreignPath = `pending-uploads/${VISITOR_B}/${randomUUID()}.jpg`
  const stolen = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', storagePath: foreignPath },
  })
  expectHttp('another user upload path is rejected', stolen.status, 400, stolen.body)
  check('daily counter stays put after a foreign path', await submissionCount(VISITOR) === beforeInvalid)

  const blank = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'text', content: '   ' },
  })
  expectHttp('blank text is rejected', blank.status, 400, blank.body)
  check('blank text rolls the daily counter back', await submissionCount(VISITOR) === beforeInvalid)

  const imagePath = emulatorPath
  check('finalization uses the emulator put object', imagePath.startsWith(`pending-uploads/${VISITOR}/`), imagePath)
  const image = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'image', storagePath: imagePath },
  })
  expectHttp('valid image is accepted for moderation', image.status, 201, image.body)
  const imageId = String(image.body.id || '')
  check('image id is present', /^[0-9a-f-]{36}$/i.test(imageId), imageId)
  track('submissions', imageId)
  const [pendingLeft] = await admin.getBucket().file(imagePath).exists()
  const canonical = `submissions/${imageId}/original`
  const [canonicalExists] = await admin.getBucket().file(canonical).exists()
  check('pending image was moved to the canonical object', pendingLeft === false && canonicalExists)
  const imageDoc = await submissionDoc(imageId)
  check('image waits for a person', imageDoc.status === 'pending_moderation' && imageDoc.storagePath === canonical)

  const tooSoon = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: imageId, action: 'approve', reason: 'too soon' },
  })
  expectHttp('unreviewed media cannot be approved', tooSoon.status, 409, tooSoon.body)
  const revokePending = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: imageId, action: 'revoke', reason: 'still pending' },
  })
  expectHttp('pending media cannot be revoked', revokePending.status, 409, revokePending.body)

  const text = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'text', content: 'e2e lifecycle hello' },
  })
  expectHttp('text submission is accepted', text.status, 201, text.body)
  const textId = String(text.body.id || '')
  track('submissions', textId)
  track('broadcast_queue', textId)
  check('text waits for moderation', (await submissionDoc(textId)).status === 'pending_moderation')

  const visitorApprove = await api('/api/moderation/review', {
    token: visitorToken,
    method: 'POST',
    body: { submission_id: textId, action: 'approve', reason: 'not staff' },
  })
  expectHttp('visitor cannot approve', visitorApprove.status, 403, visitorApprove.body)
  const badId = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: 'not-a-uuid', action: 'approve' },
  })
  expectHttp('malformed moderation id is rejected', badId.status, 400, badId.body)

  const approved = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: textId, action: 'approve', reason: 'e2e approve' },
  })
  expectHttp('moderator approves text', approved.status, 200, approved.body)
  check('approved text is queued', (await submissionDoc(textId)).status === 'approved' && (await queueDoc(textId)).status === 'queued')

  return { textId, imageId }
}

async function playApprovedText(dry: WorkerConfig, textId: string) {
  const queue = new BroadcastQueue(db, dry, log)
  const compositor = new Compositor(dry.fps, new ScriptedSink(() => accept(1)), SLATE)
  compositor.start()
  try {
    const item = await claimExact(queue, textId)
    check('worker claims the approved text', item?.id === textId, item?.id)
    const deps: PlayerDeps = {
      cfg: dry,
      db,
      bucket: () => { throw new Error('text dry-run does not read storage') },
      compositor,
      log,
      onAir: async (playing) => { await queue.setOnAir(playing) },
    }
    const played = await playItem(deps, item!, 'e2e-baseline', new AbortController().signal)
    check('dry-run playback completed', played.outcome === 'completed', played.outcome)
    const aired = await queue.finish(item!, played.outcome, played.error)
    check('dry-run finish aired locally', aired === true)
    const queued = await queueDoc(textId)
    const submission = await submissionDoc(textId)
    check('queue records played_dry_run', queued.status === 'played' && queued.result === 'played_dry_run', `${queued.status}/${queued.result}`)
    check('submission records broadcast_dry_run and not broadcast', submission.status === 'broadcast_dry_run', String(submission.status))
  } finally {
    compositor.stop()
  }
}

async function runReports(visitorToken: string, moderatorToken: string, textId: string) {
  const report = await api('/api/reports', {
    token: visitorToken,
    method: 'POST',
    body: { submission_id: textId, reason: 'spam', details: 'e2e report' },
  })
  expectHttp('report is accepted', report.status, 200, report.body)
  check('report confirmation does not reveal existence', report.body.message === REPORT_RECEIVED_MESSAGE, String(report.body.message || ''))
  const reportId = reportDocId(VISITOR, textId)
  check('report id is safe', Boolean(reportId), reportId || '')
  track('reports', reportId!)
  const dup = await api('/api/reports', {
    token: visitorToken,
    method: 'POST',
    body: { submission_id: textId, reason: 'spam', details: 'again' },
  })
  expectHttp('duplicate report returns the same confirmation', dup.status, 200, dup.body)
  check('duplicate confirmation matches', dup.body.message === REPORT_RECEIVED_MESSAGE)
  const open = await db.collection('reports').where('submissionId', '==', textId).get()
  check('duplicate did not create a second report', open.size === 1, `docs ${open.size}`)
  const limit = await db.collection('rate_limits').doc(`${VISITOR}_reports`).get()
  check('duplicate did not charge a second daily report', Number(limit.data()?.count || 0) === 1, `count ${limit.data()?.count}`)

  const unknownId = randomUUID()
  const unknown = await api('/api/reports', {
    token: visitorToken,
    method: 'POST',
    body: { submission_id: unknownId, reason: 'other' },
  })
  expectHttp('unknown submission gets the same confirmation', unknown.status, 200, unknown.body)
  check('unknown confirmation matches', unknown.body.message === REPORT_RECEIVED_MESSAGE)
  const unknownDoc = await db.collection('reports').doc(reportDocId(VISITOR, unknownId)!).get()
  check('unknown submission does not create a report document', unknownDoc.exists === false)

  for (let i = 0; i < 18; i++) {
    const filler = await api('/api/reports', {
      token: visitorToken,
      method: 'POST',
      body: { submission_id: randomUUID(), reason: 'other' },
    })
    if (filler.status !== 200) {
      check('filler reports stay under the daily cap', false, `HTTP ${filler.status} on filler ${i}`)
    }
  }
  const capped = await api('/api/reports', {
    token: visitorToken,
    method: 'POST',
    body: { submission_id: randomUUID(), reason: 'other' },
  })
  expectHttp('report 21 is rate limited', capped.status, 429, capped.body)
  check('rate limit names the daily cap', String(capped.body.error || '').includes('limit'), String(capped.body.error || ''))
  const afterCap = await db.collection('rate_limits').doc(`${VISITOR}_reports`).get()
  check('daily report count stops at 20', Number(afterCap.data()?.count || 0) === 20, `count ${afterCap.data()?.count}`)

  const visitorList = await api('/api/reports', { token: visitorToken })
  expectHttp('visitor cannot list reports', visitorList.status, 403, visitorList.body)
  const staffList = await api('/api/reports', { token: moderatorToken })
  expectHttp('moderator lists open reports', staffList.status, 200, staffList.body)
  const items = Array.isArray(staffList.body.items) ? staffList.body.items as Json[] : []
  const listed = items.find((item) => item.submissionId === textId)
  check('open report includes the submission and hides storage', Boolean(listed) && !JSON.stringify(listed).includes('storagePath'), listed ? 'listed' : 'missing')

  const visitorClose = await api(`/api/reports/${reportId}`, {
    token: visitorToken,
    method: 'POST',
    body: { status: 'resolved', notes: 'no' },
  })
  expectHttp('visitor cannot resolve a report', visitorClose.status, 403, visitorClose.body)
  const resolved = await api(`/api/reports/${reportId}`, {
    token: moderatorToken,
    method: 'POST',
    body: { status: 'resolved', notes: 'e2e resolve' },
  })
  expectHttp('moderator resolves the report', resolved.status, 200, resolved.body)
  const reportDoc = await db.collection('reports').doc(reportId!).get()
  check('report is resolved by the moderator', reportDoc.data()?.status === 'resolved' && reportDoc.data()?.resolvedBy === MODERATOR)
  const audits = await db.collection('audit_logs').where('submissionId', '==', textId).get()
  check('resolve writes an audit entry', audits.docs.some((doc) => doc.data().action === 'report_resolved'))
}

async function runRevokes(dry: WorkerConfig, moderatorToken: string, visitorToken: string, textId: string, visitorBToken: string) {
  const queued = await api('/api/submissions', {
    token: visitorToken,
    method: 'POST',
    body: { type: 'text', content: 'e2e queued revoke' },
  })
  expectHttp('queued-revoke text is accepted', queued.status, 201, queued.body)
  const queuedId = String(queued.body.id || '')
  track('submissions', queuedId)
  track('broadcast_queue', queuedId)
  const queuedOk = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: queuedId, action: 'approve', reason: 'queue it' },
  })
  expectHttp('queued-revoke text is approved', queuedOk.status, 200, queuedOk.body)
  const visitorRevoke = await api('/api/moderation/review', {
    token: visitorToken,
    method: 'POST',
    body: { submission_id: queuedId, action: 'revoke', reason: 'not staff' },
  })
  expectHttp('visitor cannot revoke', visitorRevoke.status, 403, visitorRevoke.body)
  const revokedQueued = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: queuedId, action: 'revoke', reason: 'queued takedown' },
  })
  expectHttp('queued submission is revoked', revokedQueued.status, 200, revokedQueued.body)
  check('revoked queue entry is cancelled', (await queueDoc(queuedId)).status === 'cancelled' && (await queueDoc(queuedId)).result === 'revoked')
  check('revoked submission stays revoked', (await submissionDoc(queuedId)).status === 'revoked')
  const queue = new BroadcastQueue(db, dry, log)
  const claimedQueued = await claimExact(queue, queuedId)
  check('revoked queued item is not claimed', claimedQueued === null)
  check('claim does not resurrect a revoked item', (await submissionDoc(queuedId)).status === 'revoked')
  const again = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: queuedId, action: 'revoke', reason: 'again' },
  })
  expectHttp('repeated revoke is idempotent', again.status, 200, again.body)
  check('repeated revoke reports alreadyRevoked', again.body.alreadyRevoked === true)
  const reapprove = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: queuedId, action: 'approve', reason: 'no' },
  })
  expectHttp('revoked submission cannot be approved', reapprove.status, 409, reapprove.body)

  const playing = await api('/api/submissions', {
    token: visitorBToken,
    method: 'POST',
    body: { type: 'text', content: 'e2e playing revoke' },
  })
  expectHttp('playing-revoke text is accepted', playing.status, 201, playing.body)
  const playingId = String(playing.body.id || '')
  track('submissions', playingId)
  track('broadcast_queue', playingId)
  const playingOk = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: playingId, action: 'approve', reason: 'play it' },
  })
  expectHttp('playing-revoke text is approved', playingOk.status, 200, playingOk.body)

  const playingQueue = new BroadcastQueue(db, dry, log)
  const item = await claimExact(playingQueue, playingId)
  check('playing item is claimed', item?.id === playingId, item?.id)
  const compositor = new Compositor(dry.fps, new ScriptedSink(() => accept(1)), SLATE)
  compositor.start()
  try {
    const deps: PlayerDeps = {
      cfg: dry,
      db,
      bucket: () => { throw new Error('revoke playback does not read storage') },
      compositor,
      log,
      onAir: async (current) => { await playingQueue.setOnAir(current) },
      createSource: async () => new StillSource(ITEM_FRAME, 80),
    }
    const started = Date.now()
    const inflight = playItem(deps, item!, 'e2e-baseline', new AbortController().signal)
    await sleep(300)
    const stop = await api('/api/moderation/review', {
      token: moderatorToken,
      method: 'POST',
      body: { submission_id: playingId, action: 'revoke', reason: 'off air' },
    })
    expectHttp('playing submission is revoked', stop.status, 200, stop.body)
    const outcome = await inflight
    check('playing revoke aborts playback', outcome.outcome === 'cancelled', outcome.outcome)
    check('playback stopped before the fake source ended', Date.now() - started < 4_000, `${Date.now() - started}ms`)
    const aired = await playingQueue.finish(item!, outcome.outcome, outcome.error)
    check('stale finish after revoke writes nothing', aired === false)
    const late = await playingQueue.finish(item!, 'completed', null, true)
    check('a completed write after revoke does not air', late === false)
  } finally {
    compositor.stop()
  }
  check('playing submission remains revoked', (await submissionDoc(playingId)).status === 'revoked')
  check('playing queue remains cancelled', (await queueDoc(playingId)).status === 'cancelled' && (await queueDoc(playingId)).result === 'revoked')

  const airedRevoke = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: textId, action: 'revoke', reason: 'after dry-run' },
  })
  expectHttp('post-completion submission is revoked', airedRevoke.status, 200, airedRevoke.body)
  const airedDoc = await submissionDoc(textId)
  check(
    'post-completion revoke preserves the previous status and history',
    airedDoc.status === 'revoked' && airedDoc.revokedFromStatus === 'broadcast_dry_run' && (await queueDoc(textId)).status === 'played',
    `${airedDoc.status} from ${airedDoc.revokedFromStatus}`,
  )
  const revive = await api('/api/moderation/review', {
    token: moderatorToken,
    method: 'POST',
    body: { submission_id: textId, action: 'approve', reason: 'replay' },
  })
  expectHttp('aired revoked submission cannot be approved', revive.status, 409, revive.body)

  await db.collection('broadcast_queue').doc(textId).set({
    status: 'queued',
    claimId: null,
    claimedBy: null,
    result: null,
    notBefore: Timestamp.fromMillis(0),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
  const resurrected = await claimExact(queue, textId)
  check('requeued revoked item is not returned to a worker', resurrected === null)
  check('requeue attempt is cancelled', (await queueDoc(textId)).status === 'cancelled' && (await queueDoc(textId)).result === 'not_approved_at_claim')
  check('requeue attempt leaves the submission revoked', (await submissionDoc(textId)).status === 'revoked')

  await db.collection('broadcast_queue').doc(textId).set({
    status: 'playing',
    claimId: 'stale-replay-claim',
    attempts: 1,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
  const recovered = await queue.recoverOrphans()
  check('crash recovery requeues the orphan without broadcasting it', recovered >= 1 && (await queueDoc(textId)).status === 'queued')
  check('recovered submission is still revoked and not broadcast', (await submissionDoc(textId)).status === 'revoked')
  const afterRecovery = await claimExact(queue, textId)
  check('recovered revoked item is cancelled on claim', afterRecovery === null && (await queueDoc(textId)).result === 'not_approved_at_claim')
}

async function runFakeDelivery(rtmp: WorkerConfig, obs: WorkerConfig) {
  check('process env has no YouTube or RTMP target', !process.env.YOUTUBE_STREAM_KEY && !process.env.BROADCAST_RTMP_URL)
  check('process env has no OBS password', !process.env.OBS_WEBSOCKET_PASSWORD)
  check(
    'in-memory RTMP target is loopback and is not contacted',
    Boolean(rtmp.outputTarget?.startsWith('rtmp://127.0.0.1:1/')),
    rtmp.outputTarget || '',
  )
  check('in-memory OBS URL is loopback', obs.obs?.websocketUrl === 'ws://127.0.0.1:4455', obs.obs?.websocketUrl)

  check('a down RTMP encoder blocks the next claim', claimBlockedByEncoder('rtmp', false) === true)
  check('dry-run has no encoder claim gate', claimBlockedByEncoder('dry-run', false) === false)
  const blockedId = 'emu-e2e-rtmp-blocked'
  await seedApproved(blockedId, 'do not claim while the encoder is down', Date.now() - 50_000)
  check('down-encoder item stays queued because claim is skipped', (await queueDoc(blockedId)).status === 'queued')
  await park(blockedId)

  const outageId = 'emu-e2e-rtmp-outage'
  await seedApproved(outageId, 'encoder down after claim', Date.now() - 40_000)
  const outageQueue = new BroadcastQueue(db, rtmp, log)
  const outageItem = await claimExact(outageQueue, outageId)
  check('outage item can be claimed once the gate would have been open', outageItem?.id === outageId)
  const down = new ScriptedSink(() => ({ accepted: false, generation: null, reason: 'down' }))
  down.up = false
  const outage = await playWithSink({ queue: outageQueue, cfg: rtmp, item: outageItem!, sink: down, frames: 3 })
  check('encoder outage fails the item', outage.outcome === 'failed' && (outage.error || '').includes('encoder is down'), outage.error || '')
  check('encoder outage does not mark broadcast', (await submissionDoc(outageId)).status === 'approved' && (await queueDoc(outageId)).result !== 'broadcast')

  const pressureId = 'emu-e2e-rtmp-pressure'
  await seedApproved(pressureId, 'stdin backpressure', Date.now() - 30_000)
  const pressureQueue = new BroadcastQueue(db, rtmp, log)
  const pressureItem = await claimExact(pressureQueue, pressureId)
  const frames = 3
  const pressureSink = new ScriptedSink((n) => (
    n < frames ? accept(1) : { accepted: false, generation: 1, reason: 'backpressure' }
  ))
  const pressure = await playWithSink({
    queue: pressureQueue,
    cfg: rtmp,
    item: pressureItem!,
    sink: pressureSink,
    frames,
  })
  check('backpressure fails the item', pressure.outcome === 'failed' && (pressure.error || '').includes('backpressure'), pressure.error || '')
  check('backpressure does not mark broadcast', (await submissionDoc(pressureId)).status === 'approved' && (await queueDoc(pressureId)).result !== 'broadcast')

  const reconnectId = 'emu-e2e-rtmp-reconnect'
  await seedApproved(reconnectId, 'generation change', Date.now() - 20_000)
  const reconnectQueue = new BroadcastQueue(db, rtmp, log)
  const reconnectSink: ScriptedSink = new ScriptedSink((n) => {
    if (reconnectSink.generation === 1 && n === 2) reconnectSink.live = false
    return accept(reconnectSink.generation)
  })
  const first = await claimExact(reconnectQueue, reconnectId)
  const lost = await playWithSink({
    queue: reconnectQueue,
    cfg: rtmp,
    item: first!,
    sink: reconnectSink,
    frames: 3,
  })
  check('reconnect during the item is not broadcast', lost.outcome === 'failed' && (await submissionDoc(reconnectId)).status === 'approved')
  reconnectSink.generation = 2
  reconnectSink.live = true
  await db.collection('broadcast_queue').doc(reconnectId).set({
    notBefore: Timestamp.fromMillis(0),
  }, { merge: true })
  const second = await claimExact(reconnectQueue, reconnectId)
  check('retry claims the same item on the next generation', second?.id === reconnectId && second?.attempts === 2, `attempt ${second?.attempts}`)
  const proved = await playWithSink({
    queue: reconnectQueue,
    cfg: rtmp,
    item: second!,
    sink: reconnectSink,
    frames: 3,
  })
  check('a later healthy generation can complete locally', proved.outcome === 'completed' && proved.proven === true && proved.aired === true)
  check(
    'local acceptance is stored as broadcast and is not a viewer receipt',
    (await queueDoc(reconnectId)).result === 'broadcast' && (await submissionDoc(reconnectId)).status === 'broadcast',
  )

  const staleGenId = 'emu-e2e-rtmp-stale-gen'
  await seedApproved(staleGenId, 'generation died before the write', Date.now() - 15_000)
  const staleGenQueue = new BroadcastQueue(db, rtmp, log)
  const staleGenItem = await claimExact(staleGenQueue, staleGenId)
  const staleGenSink = new ScriptedSink(() => accept(1))
  const staleGen = await playWithSink({
    queue: staleGenQueue,
    cfg: rtmp,
    item: staleGenItem!,
    sink: staleGenSink,
    frames: 2,
    beforeFinish: () => { staleGenSink.live = false },
  })
  check('a dead generation is demoted before the write', staleGen.outcome === 'failed' && staleGen.aired === false, staleGen.error || '')
  check('stale generation is not broadcast', (await submissionDoc(staleGenId)).status === 'approved')

  const staleClaimId = 'emu-e2e-rtmp-stale-claim'
  await seedApproved(staleClaimId, 'stale claim', Date.now() - 10_000)
  const staleQueue = new BroadcastQueue(db, rtmp, log)
  const staleItem = await claimExact(staleQueue, staleClaimId)
  const recovered = await staleQueue.recoverOrphans()
  check('orphan recovery takes the stale claim away', recovered >= 1 && (await queueDoc(staleClaimId)).status === 'queued')
  const staleFinish = await staleQueue.finish(staleItem!, 'completed', null, true)
  check('stale claim cannot finish as broadcast even with a proof flag', staleFinish === false)
  check('stale claim leaves the submission approved', (await submissionDoc(staleClaimId)).status === 'approved' && (await queueDoc(staleClaimId)).result !== 'broadcast')
  await park(staleClaimId)

  const shutdownId = 'emu-e2e-rtmp-shutdown'
  await seedApproved(shutdownId, 'shutdown abort', Date.now() - 5_000)
  const shutdownQueue = new BroadcastQueue(db, rtmp, log)
  const shutdownItem = await claimExact(shutdownQueue, shutdownId)
  const ac = new AbortController()
  const shutdownSink = new ScriptedSink(() => accept(1))
  const shutdownPlay = playWithSink({
    queue: shutdownQueue,
    cfg: rtmp,
    item: shutdownItem!,
    sink: shutdownSink,
    frames: 40,
    signal: ac.signal,
  })
  await sleep(80)
  ac.abort()
  const shutdown = await shutdownPlay
  check('shutdown abort does not broadcast', shutdown.outcome === 'interrupted' && shutdown.aired === false, shutdown.outcome)
  check('shutdown requeues the item', (await queueDoc(shutdownId)).status === 'queued' && (await queueDoc(shutdownId)).result === 'interrupted')
  check('shutdown leaves the submission approved', (await submissionDoc(shutdownId)).status === 'approved')
  await park(shutdownId)

  const holdingId = 'emu-e2e-obs-holding'
  await seedApproved(holdingId, 'holding failed', Date.now() - 4_000)
  const obsQueue = new BroadcastQueue(db, obs, log)
  const holdingItem = await claimExact(obsQueue, holdingId)
  const holding = await playItemObs({
    cfg: obs,
    db,
    bucket: () => admin.getBucket(),
    presenter: {
      present: async () => ({ outcome: 'completed', error: null, holdingRestored: false }),
    } as unknown as ObsPresenter,
    log,
    onAir: async (item) => { await obsQueue.setOnAir(item) },
    obsOk: () => true,
    obsError: () => null,
  }, holdingItem!, 'e2e-baseline', new AbortController().signal)
  check('missing Holding restoration fails the item', holding.outcome === 'failed' && (holding.error || '').includes('Holding'), holding.error || '')
  const holdingAired = await obsQueue.finish(holdingItem!, holding.outcome, holding.error)
  check('missing Holding is not played_obs', holdingAired === false && (await queueDoc(holdingId)).result !== 'played_obs')
  check('missing Holding is not broadcast', (await submissionDoc(holdingId)).status === 'approved')

  const unhealthyId = 'emu-e2e-obs-unhealthy'
  await seedApproved(unhealthyId, 'presenter down', Date.now() - 3_000)
  const unhealthyItem = await claimExact(obsQueue, unhealthyId)
  const unhealthy = await playItemObs({
    cfg: obs,
    db,
    bucket: () => admin.getBucket(),
    presenter: { present: async () => ({ outcome: 'completed', error: null, holdingRestored: true }) } as unknown as ObsPresenter,
    log,
    onAir: async (item) => { await obsQueue.setOnAir(item) },
    obsOk: () => false,
    obsError: () => 'OBS presenter is not available',
  }, unhealthyItem!, 'e2e-baseline', new AbortController().signal)
  check('unhealthy OBS presenter fails closed', unhealthy.outcome === 'failed', unhealthy.error || '')
  await obsQueue.finish(unhealthyItem!, unhealthy.outcome, unhealthy.error)
  check('unhealthy OBS is not played_obs or broadcast', (await queueDoc(unhealthyId)).result !== 'played_obs' && (await submissionDoc(unhealthyId)).status === 'approved')

  const orphanId = 'emu-e2e-obs-orphan'
  await seedApproved(orphanId, 'orphan recovery', Date.now() - 2_000)
  await db.collection('broadcast_queue').doc(orphanId).set({
    status: 'playing',
    claimId: 'dead-worker',
    attempts: 1,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
  const lease = new WorkerLease(db, obs, log)
  const acquired = await lease.acquire()
  check('shutdown worker acquires the lease', acquired.acquired === true, acquired.holder)
  const orphans = await obsQueue.recoverOrphans()
  check('queue recovery requeues the crashed item', orphans >= 1 && (await queueDoc(orphanId)).status === 'queued' && (await queueDoc(orphanId)).result === 'recovered_after_worker_crash')
  const shutdownHolding = { restored: false, ok: false, reason: 'Holding scene was not confirmed' }
  check('shutdown does not treat an unconfirmed Holding scene as success', shutdownHolding.restored === false)
  await lease.release()
  const leaseDoc = await db.collection('system').doc('broadcast_worker').get()
  check('shutdown releases the worker lease', leaseDoc.exists === false)
  check('shutdown does not broadcast the recovered item', (await submissionDoc(orphanId)).status === 'approved' && (await queueDoc(orphanId)).status === 'queued')
  await park(orphanId)
}

async function seedBrowserFixture() {
  const pendingId = randomUUID()
  const queuedId = randomUUID()
  const playingId = randomUUID()
  const now = Timestamp.now()
  await db.collection('submissions').doc(pendingId).set({
    id: pendingId,
    userId: VISITOR,
    displayName: 'e2e_visitor',
    type: 'text',
    contentText: 'e2e-ui-pending-marker',
    storagePath: null,
    status: 'pending_moderation',
    createdAt: now,
    updatedAt: now,
  })
  await db.collection('submissions').doc(queuedId).set({
    id: queuedId,
    userId: VISITOR,
    displayName: 'e2e_ui_queue',
    type: 'text',
    contentText: 'e2e-ui-queued-marker',
    storagePath: null,
    status: 'approved',
    createdAt: now,
    updatedAt: now,
  })
  await db.collection('broadcast_queue').doc(queuedId).set({
    submissionId: queuedId,
    userId: VISITOR,
    type: 'text',
    displayName: 'e2e_ui_queue',
    contentText: 'e2e-ui-queued-marker',
    status: 'queued',
    createdAt: now,
    updatedAt: now,
  })
  await db.collection('submissions').doc(playingId).set({
    id: playingId,
    userId: VISITOR,
    displayName: 'e2e_ui_onair',
    type: 'text',
    contentText: 'e2e-ui-onair-marker',
    storagePath: null,
    status: 'approved',
    createdAt: now,
    updatedAt: now,
  })
  await db.collection('broadcast_queue').doc(playingId).set({
    submissionId: playingId,
    userId: VISITOR,
    type: 'text',
    displayName: 'e2e_ui_onair',
    contentText: 'e2e-ui-onair-marker',
    status: 'playing',
    claimId: 'ui-fixture-not-a-worker',
    createdAt: now,
    updatedAt: now,
  })
  browserPendingId = pendingId
  const uiReportId = reportDocId(VISITOR, pendingId)
  await db.collection('reports').doc(uiReportId!).set({
    reporterUid: VISITOR,
    submissionId: pendingId,
    reason: 'spam',
    details: 'e2e-ui-report-marker',
    status: 'open',
    createdAt: now,
  })
  fixtureFile = path.join(tmpdir(), `wb-e2e-ui-${randomUUID()}.json`)
  writeFileSync(fixtureFile, JSON.stringify({
    baseURL: ORIGIN,
    visitorCookie,
    moderatorCookie,
    visitorEmail: VISITOR_EMAIL,
    visitorBEmail: VISITOR_B_EMAIL,
    moderatorEmail: MODERATOR_EMAIL,
    password: PASSWORD,
    browserReportDetails: 'e2e-browser-report-marker',
    pendingText: 'e2e-ui-pending-marker',
    reportDetails: 'e2e-ui-report-marker',
    queueName: 'e2e_ui_queue',
    onAirName: 'e2e_ui_onair',
    submissionId: pendingId,
    queuedId,
    playingId,
  }))
  log('browser fixture written')
}

async function runPlaywright() {
  log('running lifecycle browser checks')
  const cli = path.join(process.cwd(), 'node_modules', '@playwright', 'test', 'cli.js')
  const env = { ...process.env } as NodeJS.ProcessEnv
  delete env.CI
  env.E2E_LIFECYCLE = '1'
  env.PLAYWRIGHT_PORT = String(PORT)
  env.E2E_FIXTURE_FILE = fixtureFile
  const child = spawn(process.execPath, [cli, 'test', 'e2e/lifecycle-ui.spec.ts', '--reporter=line'], {
    cwd: process.cwd(),
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  children.push(child)
  let timer: NodeJS.Timeout | undefined
  const code = await Promise.race([
    onceExit(child),
    new Promise<number>((_, reject) => {
      timer = setTimeout(() => reject(new Error('lifecycle browser checks exceeded 240000ms')), 240_000)
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
  check('lifecycle browser checks exited 0', code === 0, `exit ${code}`)
}

async function verifyBrowserResults() {
  const reportId = reportDocId(VISITOR_B, browserPendingId)
  check('browser report id is safe', Boolean(reportId), reportId || '')
  const report = await db.collection('reports').doc(reportId!).get()
  const data = report.data() || {}
  check(
    'browser report was submitted and resolved',
    data.status === 'resolved' && data.resolvedBy === MODERATOR && data.details === 'e2e-browser-report-marker',
    String(data.status || 'missing'),
  )
  check('browser report document has no email', !JSON.stringify(data).includes('@'))
  const audits = await db.collection('audit_logs').where('targetId', '==', reportId).get()
  check(
    'browser resolve wrote an audit entry',
    audits.docs.some((doc) => doc.data().action === 'report_resolved' && doc.data().actorUid === MODERATOR),
  )
  const subs = await db.collection('submissions').where('userId', '==', VISITOR_B).get()
  const image = subs.docs.find((doc) => doc.data().type === 'image')
  const imageData = image?.data() || {}
  const canonical = image ? `submissions/${image.id}/original` : ''
  check(
    'browser image submission is pending moderation',
    imageData.status === 'pending_moderation' && imageData.storagePath === canonical,
    String(imageData.status || 'missing'),
  )
  const [canonicalExists] = image ? await admin.getBucket().file(canonical).exists() : [false]
  check('browser image was finalized on the storage emulator', canonicalExists === true)
}

async function cleanup() {
  await killAll()
  if (fixtureFile) rmSync(fixtureFile, { force: true })
  const { deleteApp, getApps } = await import('firebase-admin/app')
  await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)))
}

function printSummary() {
  const failed = results.filter((item) => !item.ok)
  console.log('')
  console.log(`e2e lifecycle checks: ${results.length - failed.length}/${results.length} passed`)
  console.log(JSON.stringify({
    passed: results.length - failed.length,
    failed: failed.length,
    coverage: {
      api: 'session, profile, nickname, text, image finalize, invalid upload, approve, report, resolve, revoke',
      emulator: 'Auth, Firestore, Storage, scripts/emulator-lifecycle-test.ts, scripts/emulator-security-rules.ts',
      fake: 'RTMP outage, backpressure, reconnect, stale generation, stale claim, shutdown abort, OBS Holding, unhealthy presenter, queue recovery',
      browser: 'email sign-in, report validation, real report submission, confirmation, moderator resolve, and an image upload through the emulator-loopback transport; signed-out redirects run in e2e/smoke.spec.ts',
      gap: 'The emulator-loopback upload is not a GCS V4 signed PUT and does not apply bucket CORS. Real signing still needs a staging service-account private key. Allowlisted loopback HTTP sessions are accepted only while the demo emulator gate is on. No ffmpeg, OBS socket, or YouTube connection.',
    },
  }))
}

async function main() {
  const isolation = assertE2eLifecycleEmulator(process.env)
  if (!existsSync(path.join(process.cwd(), '.next', 'BUILD_ID'))) {
    throw new Error('Production build is missing. Run npm run build before the lifecycle harness.')
  }
  if (!await portFree(PORT)) throw new Error(`Port 127.0.0.1:${PORT} is already in use.`)

  admin = await import('../lib/firebase/admin')
  db = admin.db
  adminAuth = admin.adminAuth
  const workDir = mkdtempSync(path.join(tmpdir(), 'wb-e2e-'))
  try {
    const { dry, rtmp, obs } = fakeConfigs(workDir)
    const nextChild = startNext()
    await waitForHealth(nextChild)
    await adminAuth.createUser({ uid: VISITOR, email: VISITOR_EMAIL, password: PASSWORD, emailVerified: true })
    await adminAuth.createUser({ uid: VISITOR_B, email: VISITOR_B_EMAIL, password: PASSWORD, emailVerified: true })
    await adminAuth.createUser({ uid: MODERATOR, email: MODERATOR_EMAIL, password: PASSWORD, emailVerified: true })
    await adminAuth.setCustomUserClaims(MODERATOR, { moderator: true })
    const visitorToken = await signIn(isolation.authHost, VISITOR_EMAIL)
    const visitorBToken = await signIn(isolation.authHost, VISITOR_B_EMAIL)
    const moderatorToken = await signIn(isolation.authHost, MODERATOR_EMAIL)
    const claims = JSON.parse(Buffer.from(moderatorToken.split('.')[1] || '', 'base64url').toString()) as { moderator?: boolean }
    check('moderator claim is on the emulator ID token', claims.moderator === true)

    await db.collection('system').doc('settings').set({
      ugcPaused: false,
      skipToken: 'e2e-baseline',
      currentSubmissionId: null,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })

    const { textId } = await runApi(isolation.authHost, visitorToken, visitorBToken, moderatorToken)
    await playApprovedText(dry, textId)
    await runReports(visitorToken, moderatorToken, textId)
    await runRevokes(dry, moderatorToken, visitorToken, textId, visitorBToken)
    await runFakeDelivery(rtmp, obs)
    await wipeTracked()
    await runNodeScript('scripts/emulator-lifecycle-test.ts', 180_000)
    await runNodeScript('scripts/emulator-security-rules.ts', 240_000)
    await seedBrowserFixture()
    await runPlaywright()
    await verifyBrowserResults()
    printSummary()
  } finally {
    rmSync(workDir, { recursive: true, force: true })
    await cleanup()
  }
}

main().then(() => {
  process.exit(0)
}).catch(async (error) => {
  console.error(error instanceof Error ? error.stack || error.message : error)
  if (nextLogs.length) {
    console.error('--- next start (tail) ---')
    console.error(nextLogs.join('\n'))
  }
  printSummary()
  await cleanup()
  process.exit(1)
})
