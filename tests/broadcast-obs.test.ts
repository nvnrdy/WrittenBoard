import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Timestamp, type Firestore } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'
import { loadConfig, parseObsWebsocketUrl, redactSecrets, type WorkerConfig } from '../workers/broadcast/config'
import { planFinish, planRecovery, type FinishInput } from '../workers/broadcast/transitions'
import { gateObsCompletion, playItemObs, type ObsPlayerDeps } from '../workers/broadcast/player'
import { BroadcastQueue } from '../workers/broadcast/queue'
import { ObsPresenter, OBS_OUTPUT_IDLE_POLL_MS } from '../workers/broadcast/obs/presenter'
import type { ObsClient, ObsCall } from '../workers/broadcast/obs/client'
import { ObsMediaInputAction, ObsMediaState, DEFAULT_OBS_SCENES, DEFAULT_OBS_SOURCES } from '../workers/broadcast/obs/constants'
import type { ClaimedItem } from '../workers/broadcast/queue'
import * as obsMedia from '../workers/broadcast/obs/media'
import { videoPresentationMaxMs } from '../workers/broadcast/obs/media'

const silent = () => undefined
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type CallLog = { type: string; data?: unknown }

class MockObsClient extends EventEmitter implements ObsClient {
  connected = false
  calls: CallLog[] = []
  programScene: string = DEFAULT_OBS_SCENES.holding
  mediaState: string = ObsMediaState.STOPPED
  failConnect = false
  failCalls = new Set<string>()
  inputSettings: Record<string, Record<string, unknown>> = {
    [DEFAULT_OBS_SOURCES.text]: { file: '', unload: true },
    [DEFAULT_OBS_SOURCES.image]: { file: '', unload: true },
    [DEFAULT_OBS_SOURCES.video]: { local_file: '', is_local_file: true, looping: false },
  }
  enabled: Record<string, boolean> = {
    '1': true, // Holding BG
    '10': true, // Content BG
    '11': false,
    '12': false,
    '13': false,
  }
  videoMuted = true
  streamActive = false
  recordActive = false
  private endedTimers: NodeJS.Timeout[] = []

  async connect(_url: string, _password: string) {
    if (this.failConnect) throw new Error('auth failed')
    this.connected = true
  }

  async disconnect() {
    this.connected = false
  }

  call: ObsCall = async (requestType, requestData) => {
    this.calls.push({ type: requestType, data: requestData })
    if (!this.connected) throw new Error('OBS WebSocket is not connected')
    if (this.failCalls.has(requestType)) throw new Error(`${requestType} failed`)

    switch (requestType) {
      case 'GetSceneList':
        return {
          currentProgramSceneName: this.programScene,
          currentProgramSceneUuid: 'u',
          currentPreviewSceneName: null,
          currentPreviewSceneUuid: null,
          scenes: [
            { sceneName: DEFAULT_OBS_SCENES.holding, sceneIndex: 0 },
            { sceneName: DEFAULT_OBS_SCENES.content, sceneIndex: 1 },
          ],
        } as never
      case 'GetSceneItemList': {
        const sceneName = (requestData as { sceneName?: string })?.sceneName
        const items =
          sceneName === DEFAULT_OBS_SCENES.holding
            ? [{ sceneItemId: 1, sourceName: DEFAULT_OBS_SOURCES.holdingBg, sceneItemEnabled: true }]
            : [
                { sceneItemId: 10, sourceName: DEFAULT_OBS_SOURCES.contentBg, sceneItemEnabled: true },
                { sceneItemId: 11, sourceName: DEFAULT_OBS_SOURCES.text, sceneItemEnabled: false },
                { sceneItemId: 12, sourceName: DEFAULT_OBS_SOURCES.image, sceneItemEnabled: false },
                { sceneItemId: 13, sourceName: DEFAULT_OBS_SOURCES.video, sceneItemEnabled: false },
              ]
        return { sceneItems: items } as never
      }
      case 'SetCurrentProgramScene': {
        const name = (requestData as { sceneName?: string })?.sceneName
        if (name) this.programScene = name
        return undefined as never
      }
      case 'GetCurrentProgramScene':
        return {
          sceneName: this.programScene,
          sceneUuid: 'u',
          currentProgramSceneName: this.programScene,
          currentProgramSceneUuid: 'u',
        } as never
      case 'SetSceneItemEnabled': {
        const d = requestData as { sceneItemId: number; sceneItemEnabled: boolean }
        this.enabled[String(d.sceneItemId)] = d.sceneItemEnabled
        return undefined as never
      }
      case 'GetSceneItemEnabled': {
        const d = requestData as { sceneItemId: number }
        return { sceneItemEnabled: this.enabled[String(d.sceneItemId)] ?? false } as never
      }
      case 'SetInputSettings': {
        const d = requestData as { inputName?: string; inputSettings: Record<string, unknown> }
        if (d.inputName) this.inputSettings[d.inputName] = { ...this.inputSettings[d.inputName], ...d.inputSettings }
        return undefined as never
      }
      case 'GetInputSettings': {
        const d = requestData as { inputName?: string }
        const name = d.inputName || ''
        return {
          inputSettings: this.inputSettings[name] || {},
          inputKind: name === DEFAULT_OBS_SOURCES.video ? 'ffmpeg_source' : 'image_source',
        } as never
      }
      case 'SetInputMute': {
        const d = requestData as { inputName?: string; inputMuted: boolean }
        if (d.inputName === DEFAULT_OBS_SOURCES.video) this.videoMuted = d.inputMuted
        return undefined as never
      }
      case 'GetInputMute':
        return { inputMuted: this.videoMuted } as never
      case 'GetStreamStatus':
        return {
          outputActive: this.streamActive,
          outputReconnecting: false,
          outputTimecode: '00:00:00',
          outputDuration: 0,
          outputCongestion: 0,
          outputBytes: 0,
          outputSkippedFrames: 0,
          outputTotalFrames: 0,
        } as never
      case 'GetRecordStatus':
        return {
          outputActive: this.recordActive,
          outputPaused: false,
          outputTimecode: '00:00:00',
          outputDuration: 0,
          outputBytes: 0,
        } as never
      case 'TriggerMediaInputAction': {
        const d = requestData as { inputName?: string; mediaAction: string }
        if (d.mediaAction === ObsMediaInputAction.RESTART) {
          this.mediaState = ObsMediaState.PLAYING
        }
        if (d.mediaAction === ObsMediaInputAction.STOP) {
          this.mediaState = ObsMediaState.STOPPED
        }
        return undefined as never
      }
      case 'GetMediaInputStatus':
        return {
          mediaState: this.mediaState,
          mediaDuration: 5000,
          mediaCursor: 0,
        } as never
      default:
        return undefined as never
    }
  }

  /** Simulate MediaInputPlaybackEnded for WB Video after delay. */
  emitVideoEnded(afterMs = 20) {
    const t = setTimeout(() => {
      this.emit('MediaInputPlaybackEnded', { inputName: DEFAULT_OBS_SOURCES.video, inputUuid: 'v' })
      this.mediaState = ObsMediaState.ENDED
    }, afterMs)
    this.endedTimers.push(t)
  }

  simulateDisconnect() {
    this.connected = false
    this.emit('ConnectionClosed', new Error('closed'))
  }

  clearTimers() {
    for (const t of this.endedTimers) clearTimeout(t)
    this.endedTimers = []
  }
}

type WatchHandler = {
  next: (snap: { exists: boolean; data: () => Record<string, unknown> | undefined }) => void
  error?: (err: Error) => void
}

function watchable(store: FakeFirestore) {
  const handlers: WatchHandler[] = []
  const watched = {
    collection(name: string) {
      return {
        doc(id: string) {
          const ref = store.collection(name).doc(id)
          return {
            onSnapshot(next: WatchHandler['next'], error?: WatchHandler['error']) {
              handlers.push({ next, error })
              return ref.onSnapshot(next, error)
            },
          }
        },
      }
    },
  }
  return { db: watched as unknown as Firestore, handlers }
}

function claimed(partial: Partial<ClaimedItem> = {}): ClaimedItem {
  return {
    id: 'q1',
    claimId: 'claim-1',
    submissionId: 's1',
    userId: 'u1',
    type: 'text',
    displayName: 'TestUser',
    contentText: 'hello obs',
    storagePath: null,
    mimeType: null,
    durationSeconds: null,
    attempts: 1,
    ...partial,
  }
}

describe('OBS config + transitions', () => {
  it('loads obs mode with localhost WebSocket and redacts the password', () => {
    const cfg = loadConfig({
      BROADCAST_MODE: 'obs',
      OBS_WEBSOCKET_PASSWORD: 'super-secret-obs',
      BROADCAST_WORK_DIR: 'D:\\tmp\\wb-obs',
    })
    expect(cfg.mode).toBe('obs')
    expect(cfg.outputTarget).toBeNull()
    expect(cfg.obs?.websocketUrl).toBe('ws://127.0.0.1:4455')
    expect(cfg.obs?.password).toBe('super-secret-obs')
    expect(cfg.redact).toContain('super-secret-obs')
    expect(redactSecrets('auth with super-secret-obs failed', cfg.redact)).not.toContain('super-secret-obs')
  })

  it('refuses YouTube stream key and RTMP URL in obs mode', () => {
    expect(() => loadConfig({
      BROADCAST_MODE: 'obs',
      OBS_WEBSOCKET_PASSWORD: 'x',
      YOUTUBE_STREAM_KEY: 'abc',
    })).toThrow(/YOUTUBE_STREAM_KEY/)
    expect(() => loadConfig({
      BROADCAST_MODE: 'obs',
      OBS_WEBSOCKET_PASSWORD: 'x',
      BROADCAST_RTMP_URL: 'rtmp://a.rtmp.youtube.com/live2',
    })).toThrow(/BROADCAST_RTMP_URL/)
  })

  it('requires password and rejects non-loopback OBS URLs', () => {
    expect(() => loadConfig({ BROADCAST_MODE: 'obs' })).toThrow(/OBS_WEBSOCKET_PASSWORD/)
    expect(() => parseObsWebsocketUrl('ws://192.168.1.5:4455')).toThrow(/127\.0\.0\.1|localhost/)
    expect(() => parseObsWebsocketUrl('ws://127.0.0.1:4456')).toThrow(/4455/)
    expect(parseObsWebsocketUrl('ws://localhost:4455')).toBe('ws://127.0.0.1:4455')
  })

  it('writes played_obs without setting submission status to broadcast', () => {
    const base: FinishInput = {
      outcome: 'completed',
      mode: 'obs',
      claimId: 'c1',
      maxAttempts: 3,
      now: 1,
      queue: { exists: true, status: 'playing', claimId: 'c1', attempts: 1 },
      submission: { exists: true, status: 'approved' },
    }
    const plan = planFinish(base)
    expect(plan.queueUpdate).toMatchObject({ status: 'played', result: 'played_obs' })
    expect(plan.submissionUpdate).toMatchObject({ lastBroadcastResult: 'played_obs' })
    expect(plan.submissionUpdate).not.toHaveProperty('status')
  })

  it('gates obs completion when presenter is unhealthy', () => {
    expect(gateObsCompletion('obs', false, 'disconnected')).toEqual({
      outcome: 'failed',
      error: 'disconnected',
    })
    expect(gateObsCompletion('obs', true, null)).toBeNull()
    expect(gateObsCompletion('record', false, 'x')).toBeNull()
  })
})

describe('ObsPresenter with mock client', () => {
  let client: MockObsClient
  let workDir: string
  let cfg: WorkerConfig
  let prepareSpy: { mockRestore: () => void } | undefined

  beforeEach(() => {
    client = new MockObsClient()
    workDir = mkdtempSync(path.join(tmpdir(), 'wb-obs-'))
    cfg = loadConfig({
      BROADCAST_MODE: 'obs',
      OBS_WEBSOCKET_PASSWORD: 'test-pass',
      BROADCAST_HOLD_MS: '1000',
      BROADCAST_WORK_DIR: workDir,
    })
    prepareSpy = vi.spyOn(obsMedia, 'prepareObsMedia').mockImplementation(async (_cfg, item) => {
      const filePath = path.join(workDir, `mock-${item.claimId}.bin`)
      writeFileSync(filePath, 'x')
      if (item.type === 'video') {
        return { media: { kind: 'video', filePath, maxMs: 80 }, cleanupPaths: [filePath] }
      }
      if (item.type === 'image') {
        return { media: { kind: 'image', filePath, holdMs: 40 }, cleanupPaths: [filePath] }
      }
      return { media: { kind: 'text', filePath, holdMs: 40 }, cleanupPaths: [filePath] }
    })
  })

  afterEach(() => {
    client?.clearTimers()
    prepareSpy?.mockRestore()
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  })

  async function readyPresenter() {
    await client.connect('ws://127.0.0.1:4455', 'test-pass')
    const presenter = new ObsPresenter(client, cfg, silent)
    await presenter.startup()
    return presenter
  }

  it('startup verifies scenes/sources and parks on Holding', async () => {
    const presenter = await readyPresenter()
    expect(presenter.ok()).toBe(true)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
    expect(client.calls.some((c) => c.type === 'SetInputMute')).toBe(true)
    expect(client.calls.some((c) => c.type === 'GetStreamStatus')).toBe(true)
    expect(client.calls.some((c) => c.type === 'GetRecordStatus')).toBe(true)
    // Content media paths cleared at startup.
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.video]?.local_file).toBe('')
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.text]?.file).toBe('')
  })

  it('fails closed at startup when OBS streaming is ON', async () => {
    await client.connect('ws://127.0.0.1:4455', 'x')
    client.streamActive = true
    const presenter = new ObsPresenter(client, cfg, silent)
    await expect(presenter.startup()).rejects.toThrow(/streaming is ON/i)
  })

  it('refuses completed / played_obs when Holding cannot be restored', async () => {
    const presenter = await readyPresenter()
    const original = client.call
    client.call = async (requestType, requestData) => {
      if (requestType === 'SetCurrentProgramScene') {
        const name = (requestData as { sceneName?: string })?.sceneName
        // Allow Content switch during present, but block Holding restore after.
        if (name === DEFAULT_OBS_SCENES.holding && client.programScene === DEFAULT_OBS_SCENES.content) {
          throw new Error('cannot switch to Holding')
        }
      }
      return original(requestType, requestData)
    }
    const result = await presenter.present(claimed(), { file: () => ({ createReadStream: () => Readable.from([]) }) }, new AbortController().signal)
    expect(result.outcome).toBe('failed')
    expect(result.holdingRestored).toBe(false)
    expect(result.error).toMatch(/Holding|cannot switch/i)
  })

  it('fails closed when required scenes are missing', async () => {
    await client.connect('ws://127.0.0.1:4455', 'x')
    const bad = new MockObsClient()
    bad.connected = true
    bad.call = async (requestType) => {
      if (requestType === 'GetSceneList') {
        return {
          currentProgramSceneName: 'Other',
          currentProgramSceneUuid: 'u',
          currentPreviewSceneName: null,
          currentPreviewSceneUuid: null,
          scenes: [{ sceneName: 'Other', sceneIndex: 0 }],
        } as never
      }
      throw new Error(`unexpected ${requestType}`)
    }
    const presenter = new ObsPresenter(bad, cfg, silent)
    await expect(presenter.startup()).rejects.toThrow(/WB Holding/)
  })

  it('presents text then returns to Holding with cleared sources', async () => {
    const presenter = await readyPresenter()
    const result = await presenter.present(claimed(), { file: () => ({ createReadStream: () => Readable.from([]) }) }, new AbortController().signal)
    expect(result.outcome).toBe('completed')
    expect(result.holdingRestored).toBe(true)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.text]?.file).toBe('')
    expect(client.calls.some((c) => c.type === 'SetCurrentProgramScene' && (c.data as { sceneName: string }).sceneName === DEFAULT_OBS_SCENES.content)).toBe(true)
  })

  it('ignores late MediaInputPlaybackEnded from a prior generation', async () => {
    const presenter = await readyPresenter()
    const ac = new AbortController()

    // First video presentation: end event will fire late after abort.
    const first = presenter.present(
      claimed({ type: 'video', claimId: 'claim-a', storagePath: 'a', mimeType: 'video/mp4' }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      ac.signal,
    )
    await sleep(10)
    ac.abort('skipped')
    const firstResult = await first
    expect(firstResult.outcome).toBe('skipped')

    // Emit a stale ended event for the previous claim.
    client.emit('MediaInputPlaybackEnded', { inputName: DEFAULT_OBS_SOURCES.video, inputUuid: 'v' })

    const second = await presenter.present(
      claimed({ type: 'text', claimId: 'claim-b', contentText: 'next' }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    expect(second.outcome).toBe('completed')
  })

  it('does not claim Holding restored after disconnect', async () => {
    const presenter = await readyPresenter()
    client.simulateDisconnect()
    const holding = await presenter.attemptHolding('test')
    expect(holding.restored).toBe(false)
    expect(holding.ok).toBe(false)
    expect(holding.reason).toMatch(/disconnected/i)
  })

  it('aborts presentation and attempts Holding', async () => {
    const presenter = await readyPresenter()
    const ac = new AbortController()
    const playing = presenter.present(claimed(), { file: () => ({ createReadStream: () => Readable.from([]) }) }, ac.signal)
    await sleep(5)
    ac.abort('cancelled')
    const result = await playing
    expect(result.outcome).toBe('cancelled')
    expect(result.holdingRestored).toBe(true)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
  })

  it('fails closed when Content scene cannot be confirmed', async () => {
    const presenter = await readyPresenter()
    const original = client.call
    client.call = async (requestType, requestData) => {
      if (requestType === 'GetCurrentProgramScene') {
        // Lie after SetCurrentProgramScene to Content.
        if (client.programScene === DEFAULT_OBS_SCENES.content) {
          return {
            sceneName: 'Wrong',
            sceneUuid: 'u',
            currentProgramSceneName: 'Wrong',
            currentProgramSceneUuid: 'u',
          } as never
        }
      }
      return original(requestType, requestData)
    }
    const result = await presenter.present(claimed(), { file: () => ({ createReadStream: () => Readable.from([]) }) }, new AbortController().signal)
    expect(result.outcome).toBe('failed')
    expect(result.error).toMatch(/Content scene not confirmed/)
  })

  it('caps video wait and completes without MediaInputPlaybackEnded', async () => {
    const presenter = await readyPresenter()
    // Do not emit ended — hard timer must complete.
    const result = await presenter.present(
      claimed({ type: 'video', storagePath: 'v', mimeType: 'video/mp4', durationSeconds: 20 }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    expect(result.outcome).toBe('completed')
    expect(prepareSpy).toHaveBeenCalled()
    // Restart + mute used for video.
    expect(client.calls.some((c) => c.type === 'TriggerMediaInputAction' && (c.data as { mediaAction: string }).mediaAction === ObsMediaInputAction.RESTART)).toBe(true)
  })

  it('clears content file paths on cleanup so stale media cannot linger', async () => {
    const presenter = await readyPresenter()
    await presenter.present(claimed({ type: 'image', storagePath: 'i', mimeType: 'image/png' }), { file: () => ({ createReadStream: () => Readable.from([]) }) }, new AbortController().signal)
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.image]?.file).toBe('')
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.video]?.local_file).toBe('')
  })
})

describe('playItemObs watches + gate', () => {
  let fake: FakeFirestore
  let db: Firestore
  let workDir: string
  let cfg: WorkerConfig
  let client: MockObsClient
  let prepareSpy: { mockRestore: () => void } | undefined

  beforeEach(() => {
    fake = new FakeFirestore()
    db = fake as unknown as Firestore
    workDir = mkdtempSync(path.join(tmpdir(), 'wb-obs-flow-'))
    cfg = loadConfig({
      BROADCAST_MODE: 'obs',
      OBS_WEBSOCKET_PASSWORD: 'test-pass',
      BROADCAST_HOLD_MS: '1000',
      BROADCAST_WORK_DIR: workDir,
    })
    client = new MockObsClient()
    prepareSpy = vi.spyOn(obsMedia, 'prepareObsMedia').mockImplementation(async (_cfg, item) => {
      const filePath = path.join(workDir, `mock-${item.claimId}.bin`)
      writeFileSync(filePath, 'x')
      return { media: { kind: 'text', filePath, holdMs: 60 }, cleanupPaths: [filePath] }
    })
  })

  afterEach(() => {
    prepareSpy?.mockRestore()
    client?.clearTimers()
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  })

  async function deps(watchDb: Firestore = db): Promise<{ deps: ObsPlayerDeps; presenter: ObsPresenter; item: ClaimedItem }> {
    await fake.collection('submissions').doc('s1').set({
      id: 's1', userId: 'u1', displayName: 'X', type: 'text', contentText: 'hi', status: 'approved',
    })
    await fake.collection('broadcast_queue').doc('s1').set({
      submissionId: 's1', userId: 'u1', type: 'text', status: 'playing', claimId: 'claim-1',
      createdAt: Timestamp.now(),
    })
    await fake.collection('system').doc('settings').set({ skipToken: 'tok-1' })
    await client.connect('ws://127.0.0.1:4455', 'test-pass')
    const presenter = new ObsPresenter(client, cfg, silent)
    await presenter.startup()
    const item = claimed({ id: 's1', submissionId: 's1', claimId: 'claim-1' })
    return {
      presenter,
      item,
      deps: {
        cfg,
        db: watchDb,
        bucket: () => ({ file: () => ({ createReadStream: () => Readable.from([Buffer.from('x')]) }) }),
        presenter,
        log: silent,
        onAir: async () => undefined,
        obsOk: () => presenter.ok(),
        obsError: () => presenter.lastObsError,
      },
    }
  }

  it('completes an approved item via OBS watches path', async () => {
    const ctx = await deps()
    const { outcome } = await playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    expect(outcome).toBe('completed')
  })

  it('aborts on revoke while presenting', async () => {
    const ctx = await deps()
    const playing = playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    await sleep(15)
    await fake.collection('submissions').doc('s1').update({ status: 'revoked' })
    const { outcome } = await playing
    expect(outcome).toBe('cancelled')
  })

  it('aborts on skip token change', async () => {
    const ctx = await deps()
    const playing = playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    await sleep(15)
    await fake.collection('system').doc('settings').update({ skipToken: 'tok-2' })
    const { outcome } = await playing
    expect(outcome).toBe('skipped')
  })

  it('refuses completed when obsOk is false after present', async () => {
    const ctx = await deps()
    ctx.deps.obsOk = () => false
    ctx.deps.obsError = () => 'OBS presenter is not available'
    // Force present to succeed by keeping real ok during present — gate after uses obsOk().
    // Spy present to return completed while gate fails.
    vi.spyOn(ctx.presenter, 'present').mockResolvedValue({
      outcome: 'completed',
      error: null,
      holdingRestored: true,
    })
    const { outcome, error } = await playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    expect(outcome).toBe('failed')
    expect(error).toMatch(/not available/)
  })

  it('aborts on UGC pause as interrupted', async () => {
    const ctx = await deps()
    const playing = playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    await sleep(15)
    await fake.collection('system').doc('settings').update({ ugcPaused: true })
    const { outcome } = await playing
    expect(outcome).toBe('interrupted')
  })

  it('refuses played_obs when present reports completed without Holding', async () => {
    const ctx = await deps()
    vi.spyOn(ctx.presenter, 'present').mockResolvedValue({
      outcome: 'completed',
      error: null,
      holdingRestored: false,
    })
    const { outcome, error, holdingRestored } = await playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    expect(outcome).toBe('failed')
    expect(holdingRestored).toBe(false)
    expect(error).toMatch(/Holding was not restored/)
    const plan = planFinish({
      outcome,
      mode: 'obs',
      claimId: ctx.item.claimId,
      maxAttempts: 3,
      now: Date.now(),
      error,
      queue: { exists: true, status: 'playing', claimId: ctx.item.claimId, attempts: 1 },
      submission: { exists: true, status: 'approved' },
    })
    expect(plan.queueUpdate?.result).not.toBe('played_obs')
    expect(plan.submissionUpdate).not.toMatchObject({ status: 'broadcast' })
  })

  it('revoke race cancels playback and fences a stale completion', async () => {
    const ctx = await deps()
    const playing = playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    await sleep(15)
    await fake.collection('submissions').doc('s1').update({ status: 'revoked' })
    await fake.collection('broadcast_queue').doc('s1').update({ status: 'cancelled', claimId: 'replacement-claim' })
    const result = await playing
    expect(result.outcome).toBe('cancelled')
    expect(result.holdingRestored).toBe(true)
    const plan = planFinish({
      outcome: 'completed',
      mode: 'obs',
      claimId: ctx.item.claimId,
      maxAttempts: 3,
      now: Date.now(),
      queue: { exists: true, status: 'cancelled', claimId: 'replacement-claim', attempts: 1 },
      submission: { exists: true, status: 'revoked' },
    })
    expect(plan.owned).toBe(false)
    expect(plan.queueUpdate).toBeNull()
    expect(plan.submissionUpdate).toBeNull()
    expect(plan.aired).toBe(false)
  })

  it('a watch error during playback restores Holding and requeues instead of completing', async () => {
    const { db: watched, handlers } = watchable(fake)
    const ctx = await deps(watched)
    await fake.collection('broadcast_queue').doc('s1').set({ attempts: 1 }, { merge: true })
    const started = Date.now()
    const playing = playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    await sleep(15)
    expect(handlers.length).toBeGreaterThanOrEqual(3)
    handlers[0].error?.(new Error('watch unavailable'))
    const result = await playing
    expect(result.outcome).toBe('interrupted')
    expect(result.outcome).not.toBe('completed')
    expect(result.holdingRestored).toBe(true)
    expect(Date.now() - started).toBeLessThan(cfg.holdMs)
    expect(existsSync(path.join(workDir, 'mock-claim-1.bin'))).toBe(false)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
    const queue = new BroadcastQueue(db, cfg, silent)
    expect(await queue.finish(ctx.item, result.outcome, result.error)).toBe(false)
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'queued', result: 'interrupted', claimId: null })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved' })
    const plan = planFinish({
      outcome: 'completed',
      mode: 'obs',
      claimId: ctx.item.claimId,
      maxAttempts: 3,
      now: Date.now(),
      queue: { exists: true, status: 'queued', claimId: null, attempts: 0 },
      submission: { exists: true, status: 'approved' },
    })
    expect(plan.owned).toBe(false)
    expect(plan.queueUpdate).toBeNull()
  })

  it('late watch callbacks do not cancel a later presentation', async () => {
    const { db: watched, handlers } = watchable(fake)
    const ctx = await deps(watched)
    const playing = playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    await sleep(15)
    const first = handlers.slice()
    const snap = await fake.collection('submissions').doc('s1').get()
    first[0].error?.(new Error('stream closed'))
    first[1].next(snap)
    first[2].error?.(new Error('late settings'))
    const failed = await playing
    expect(failed.outcome).toBe('interrupted')
    expect(failed.holdingRestored).toBe(true)
    for (const handler of first) {
      handler.error?.(new Error('after close'))
      handler.next(snap)
    }
    const again = playItemObs(ctx.deps, ctx.item, 'tok-1', new AbortController().signal)
    await sleep(10)
    for (const handler of first) handler.error?.(new Error('stale listener'))
    const second = await again
    expect(second.outcome).toBe('completed')
    expect(second.holdingRestored).toBe(true)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
  })
})

describe('OBS reliability (Stage 2D)', () => {
  let client: MockObsClient
  let workDir: string
  let cfg: WorkerConfig
  let prepareSpy: { mockRestore: () => void } | undefined
  let stagedPath = ''

  beforeEach(() => {
    client = new MockObsClient()
    workDir = mkdtempSync(path.join(tmpdir(), 'wb-obs-rel-'))
    cfg = loadConfig({
      BROADCAST_MODE: 'obs',
      OBS_WEBSOCKET_PASSWORD: 'test-pass',
      BROADCAST_HOLD_MS: '1000',
      BROADCAST_WORK_DIR: workDir,
    })
    prepareSpy = vi.spyOn(obsMedia, 'prepareObsMedia').mockImplementation(async (_cfg, item) => {
      stagedPath = path.join(workDir, `mock-${item.claimId}.bin`)
      writeFileSync(stagedPath, 'staged')
      if (item.type === 'video') {
        return { media: { kind: 'video', filePath: stagedPath, maxMs: 1500 }, cleanupPaths: [stagedPath] }
      }
      return { media: { kind: 'text', filePath: stagedPath, holdMs: 40 }, cleanupPaths: [stagedPath] }
    })
  })

  afterEach(() => {
    client?.clearTimers()
    prepareSpy?.mockRestore()
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  })

  async function readyPresenter() {
    await client.connect('ws://127.0.0.1:4455', 'test-pass')
    const presenter = new ObsPresenter(client, cfg, silent)
    await presenter.startup()
    return presenter
  }

  it('caps presentation maxMs at 15s for a 20s source', () => {
    expect(videoPresentationMaxMs(15, 20)).toBe(15_000)
    expect(videoPresentationMaxMs(15, 6)).toBe(6_000)
    expect(videoPresentationMaxMs(15, null)).toBe(15_000)
    const mediaSrc = readFileSync(path.resolve(process.cwd(), 'workers/broadcast/obs/media.ts'), 'utf8')
    expect(mediaSrc).toMatch(/'-t',\s*String\(cfg\.maxVideoSeconds\)/)
  })

  it('refuses startup when OBS recording is ON', async () => {
    await client.connect('ws://127.0.0.1:4455', 'x')
    client.recordActive = true
    const presenter = new ObsPresenter(client, cfg, silent)
    await expect(presenter.startup()).rejects.toThrow(/recording is ON/i)
  })

  it('fails closed on disconnect during video wait without writing success or deleting staged files', async () => {
    const presenter = await readyPresenter()
    const playing = presenter.present(
      claimed({ type: 'video', claimId: 'claim-disc', storagePath: 'v', mimeType: 'video/mp4', durationSeconds: 20 }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    // Wait until past STOP/clear settle + scene switch into the video hard-timer window.
    await sleep(500)
    expect(existsSync(stagedPath)).toBe(true)
    client.simulateDisconnect()
    const result = await playing
    expect(result.outcome).toBe('failed')
    expect(result.holdingRestored).toBe(false)
    // Staged file retained while OBS paths could not be confirmed cleared.
    expect(existsSync(stagedPath)).toBe(true)

    const plan = planFinish({
      outcome: result.outcome,
      mode: 'obs',
      claimId: 'claim-disc',
      maxAttempts: 3,
      now: Date.now(),
      error: result.error,
      queue: { exists: true, status: 'playing', claimId: 'claim-disc', attempts: 1 },
      submission: { exists: true, status: 'approved' },
    })
    expect(plan.queueUpdate?.result).not.toBe('played_obs')
    expect(plan.queueUpdate?.status).not.toBe('played')
    expect(plan.submissionUpdate).not.toMatchObject({ status: 'broadcast' })
  })

  it('returns failed (not played_obs) when media preparation throws', async () => {
    prepareSpy?.mockRestore()
    prepareSpy = vi.spyOn(obsMedia, 'prepareObsMedia').mockRejectedValue(new Error('Media unreadable'))
    const presenter = await readyPresenter()
    const result = await presenter.present(
      claimed({ type: 'image', storagePath: 'bad', mimeType: 'image/png' }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    expect(result.outcome).toBe('failed')
    expect(result.error).toMatch(/unreadable/i)
    expect(result.holdingRestored).toBe(true)
  })

  it('fails Holding restore when content path clear fails', async () => {
    const presenter = await readyPresenter()
    const original = client.call
    client.call = async (requestType, requestData) => {
      if (requestType === 'SetInputSettings') {
        const name = (requestData as { inputName?: string })?.inputName
        if (name === DEFAULT_OBS_SOURCES.video) throw new Error('cannot clear video path')
      }
      return original(requestType, requestData)
    }
    const holding = await presenter.attemptHolding('clear-fail')
    expect(holding.restored).toBe(false)
    expect(holding.reason).toMatch(/cannot clear video path/)
  })

  it('assertOutputsIdle rejects active streaming before claim', async () => {
    const presenter = await readyPresenter()
    client.streamActive = true
    await expect(presenter.assertOutputsIdle('pre-claim')).rejects.toThrow(/streaming is ON/i)
  })

  async function waitForProgramScene(scene: string, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (client.programScene === scene) return
      await sleep(20)
    }
    throw new Error(`timed out waiting for program scene ${scene} (got ${client.programScene})`)
  }

  it('interrupts when OBS streaming starts mid-playback and refuses completion', async () => {
    // Re-spy (same pattern as media-prep failure) so mockImplementation stays typed.
    prepareSpy?.mockRestore()
    prepareSpy = vi.spyOn(obsMedia, 'prepareObsMedia').mockImplementation(async (_cfg, item) => {
      stagedPath = path.join(workDir, `mock-${item.claimId}.bin`)
      writeFileSync(stagedPath, 'staged')
      return { media: { kind: 'text', filePath: stagedPath, holdMs: 2000 }, cleanupPaths: [stagedPath] }
    })
    const presenter = await readyPresenter()
    const playing = presenter.present(
      claimed({ claimId: 'claim-mid-stream' }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    await waitForProgramScene(DEFAULT_OBS_SCENES.content)
    client.streamActive = true
    const result = await playing
    expect(result.outcome).toBe('interrupted')
    expect(result.outcome).not.toBe('completed')
    expect(result.error).toMatch(/streaming became ON during playback/i)
    expect(result.holdingRestored).toBe(true)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
    expect(client.enabled['11']).toBe(false) // text hidden
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.text]?.file).toBe('')
    expect(existsSync(stagedPath)).toBe(false)
    const plan = planFinish({
      outcome: result.outcome,
      mode: 'obs',
      claimId: 'claim-mid-stream',
      maxAttempts: 3,
      now: Date.now(),
      error: result.error,
      queue: { exists: true, status: 'playing', claimId: 'claim-mid-stream', attempts: 1 },
      submission: { exists: true, status: 'approved' },
    })
    expect(plan.queueUpdate?.result).toBe('interrupted')
    expect(plan.queueUpdate?.result).not.toBe('played_obs')
    expect(plan.aired).toBe(false)
  })

  it('interrupts when OBS recording starts mid-playback and refuses completion', async () => {
    prepareSpy?.mockRestore()
    prepareSpy = vi.spyOn(obsMedia, 'prepareObsMedia').mockImplementation(async (_cfg, item) => {
      stagedPath = path.join(workDir, `mock-${item.claimId}.bin`)
      writeFileSync(stagedPath, 'staged')
      return { media: { kind: 'text', filePath: stagedPath, holdMs: 2000 }, cleanupPaths: [stagedPath] }
    })
    const presenter = await readyPresenter()
    const playing = presenter.present(
      claimed({ claimId: 'claim-mid-record' }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    await waitForProgramScene(DEFAULT_OBS_SCENES.content)
    client.recordActive = true
    const result = await playing
    expect(result.outcome).toBe('interrupted')
    expect(result.outcome).not.toBe('completed')
    expect(result.error).toMatch(/recording became ON during playback/i)
    expect(result.holdingRestored).toBe(true)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
    expect(client.enabled['11']).toBe(false)
    expect(existsSync(stagedPath)).toBe(false)
  })

  it('interrupts video presentation when streaming starts during media wait', async () => {
    const presenter = await readyPresenter()
    const playing = presenter.present(
      claimed({
        type: 'video',
        claimId: 'claim-mid-stream-video',
        storagePath: 'v',
        mimeType: 'video/mp4',
        durationSeconds: 20,
      }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    await waitForProgramScene(DEFAULT_OBS_SCENES.content)
    client.streamActive = true
    const result = await playing
    expect(result.outcome).toBe('interrupted')
    expect(result.outcome).not.toBe('completed')
    expect(result.error).toMatch(/streaming became ON/i)
    expect(result.holdingRestored).toBe(true)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.video]?.local_file).toBe('')
  })

  it('deletes staged media only after Holding is restored', async () => {
    const presenter = await readyPresenter()
    const result = await presenter.present(
      claimed(),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    expect(result.outcome).toBe('completed')
    expect(result.holdingRestored).toBe(true)
    expect(existsSync(stagedPath)).toBe(false)
  })

  it('shutdown restores Holding and invalidates in-flight playback', async () => {
    const presenter = await readyPresenter()
    const playing = presenter.present(
      claimed({ claimId: 'claim-shutdown' }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    await sleep(20)
    const holding = await presenter.shutdown()
    const result = await playing
    expect(holding.restored).toBe(true)
    expect(result.outcome).toBe('interrupted')
    expect(result.outcome).not.toBe('completed')
    expect(presenter.ok()).toBe(false)
    expect(client.programScene).toBe(DEFAULT_OBS_SCENES.holding)
    expect(client.inputSettings[DEFAULT_OBS_SOURCES.video]?.local_file).toBe('')
  })

  it('does not reconnect after disconnect; recovery requeues under the attempt cap', async () => {
    const presenter = await readyPresenter()
    const playing = presenter.present(
      claimed({ type: 'video', claimId: 'claim-reconnect', storagePath: 'v', mimeType: 'video/mp4', durationSeconds: 20 }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    await sleep(500)
    client.simulateDisconnect()
    const first = await playing
    expect(first.outcome).toBe('failed')
    expect(first.holdingRestored).toBe(false)
    expect(existsSync(stagedPath)).toBe(true)
    expect(presenter.ok()).toBe(false)

    const second = await presenter.present(
      claimed({ type: 'text', claimId: 'claim-reconnect-2' }),
      { file: () => ({ createReadStream: () => Readable.from([]) }) },
      new AbortController().signal,
    )
    expect(second.outcome).toBe('failed')
    expect(second.holdingRestored).toBe(false)
    expect(existsSync(stagedPath)).toBe(true)
    expect(presenter.connected).toBe(false)

    expect(planRecovery(1, 3)).toMatchObject({ status: 'queued', result: 'recovered_after_worker_crash', claimId: null })
    expect(planRecovery(3, 3)).toMatchObject({ status: 'failed', result: 'failed_after_worker_crash' })
  })

  it('worker checks idle outputs before claim and releases the lease after shutdown', () => {
    const src = readFileSync(path.resolve(process.cwd(), 'workers/broadcast-worker.ts'), 'utf8')
    const obsLoop = src.slice(src.indexOf('async function runObsLoop'))
    const idleAt = obsLoop.indexOf("assertOutputsIdle('pre-claim')")
    const claimAt = obsLoop.indexOf('claimNext')
    expect(idleAt).toBeGreaterThan(-1)
    expect(claimAt).toBeGreaterThan(idleAt)
    const stopAt = obsLoop.lastIndexOf("phase = 'stopping'")
    const shutdownAt = obsLoop.indexOf('presenter.shutdown()')
    const releaseAt = obsLoop.lastIndexOf('lease.release()')
    expect(shutdownAt).toBeGreaterThan(stopAt)
    expect(releaseAt).toBeGreaterThan(shutdownAt)
    expect(obsLoop).toMatch(/await lease\.release\(\)/)
  })
})
