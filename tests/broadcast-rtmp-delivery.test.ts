/**
 * RTMP completion follows local encoder acceptance, not the source clock.
 * These tests use fake processes, sinks, clocks and Firestore. They never
 * open a socket, spawn ffmpeg, or start the worker process.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { Timestamp, type Firestore } from 'firebase-admin/firestore'
import { FakeFirestore } from './helpers/fake-firestore'
import { loadConfig, type WorkerConfig } from '../workers/broadcast/config'
import { StillSource, type FrameSource } from '../workers/broadcast/frames'
import {
  Compositor,
  EncoderSink,
  RTMP_ENCODER_EXIT_CONFIRM_MS,
  RTMP_ENCODER_MAX_CONSECUTIVE_RESTARTS,
  RTMP_ENCODER_READY_ACCEPTED_FRAMES,
  RTMP_ENCODER_READY_TIMEOUT_MS,
  RTMP_HEADROOM_STALL_MS,
  RTMP_HEADROOM_WAIT_MS,
  type FrameSink,
  type FrameWriteResult,
  type PacedClock,
  type SpawnFn,
} from '../workers/broadcast/output'
import {
  claimBlockedByEncoder,
  demoteUnprovenCompletion,
  gateLocalDelivery,
  playItem,
  type PlayerDeps,
} from '../workers/broadcast/player'
import { BroadcastQueue, type ClaimedItem } from '../workers/broadcast/queue'
import type { PlayOutcome } from '../workers/broadcast/transitions'

const silent = () => undefined
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const itemFrame = Buffer.from('item-frame')
const slate = Buffer.from('slate')

function manualClock() {
  let nowMs = 0
  const timers: { at: number; cb: () => void; cancelled: boolean }[] = []
  const delays: number[] = []
  const clock: PacedClock & { delays: number[]; advance: (ms: number) => void } = {
    delays,
    now: () => nowMs,
    schedule(cb, ms) {
      delays.push(ms)
      const entry = { at: nowMs + ms, cb, cancelled: false }
      timers.push(entry)
      return () => { entry.cancelled = true }
    },
    advance(ms) {
      const target = nowMs + ms
      let guard = 0
      for (;;) {
        const next = timers
          .filter((t) => !t.cancelled && t.at <= target)
          .sort((a, b) => a.at - b.at)[0]
        if (!next) break
        if (++guard > 1000) throw new Error('clock runaway')
        nowMs = next.at
        next.cancelled = true
        next.cb()
      }
      nowMs = target
    },
  }
  return clock
}

function fakeChild(opts?: { closeDelayMs?: number; clock?: { schedule: PacedClock['schedule'] } }) {
  const stdin = new PassThrough()
  stdin.resume()
  const stderr = new PassThrough()
  const state = { exitCode: null as number | null, killed: false, closed: false }
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    exitCode: number | null
    killed: boolean
    kill: (signal?: NodeJS.Signals) => boolean
    forceClose: (code?: number | null) => void
  }
  const close = (code: number | null) => {
    if (state.closed) return
    state.closed = true
    state.exitCode = code
    child.emit('close', code)
  }
  stdin.on('finish', () => close(0))
  child.stdin = stdin
  child.stdout = new PassThrough()
  child.stderr = stderr
  Object.defineProperty(child, 'exitCode', { get: () => state.exitCode })
  Object.defineProperty(child, 'killed', { get: () => state.killed })
  child.forceClose = (code = 1) => close(code)
  child.kill = () => {
    state.killed = true
    const delay = opts?.closeDelayMs ?? 0
    if (delay > 0 && opts?.clock) {
      opts.clock.schedule(() => close(1), delay)
    } else {
      close(1)
    }
    return true
  }
  return child
}

function feedReady(sink: EncoderSink, child: ReturnType<typeof fakeChild>) {
  for (let n = 0; n < RTMP_ENCODER_READY_ACCEPTED_FRAMES; n++) {
    sink.write(Buffer.alloc(32, 1))
  }
  child.stdout.write('frame=1\nfps=30\nspeed=1.0x\nout_time_ms=0\nprogress=continue\n')
  child.stdout.write('frame=30\nfps=30\nspeed=1.0x\nout_time_ms=500000\nprogress=continue\n')
}

class ScriptedSink implements FrameSink {
  frames = 0
  itemWrites = 0
  generation = 1
  up = true
  live = true
  constructor(private readonly onItem: (n: number) => FrameWriteResult) {}
  get isUp() { return this.up }
  generationHealthy(generation: number) {
    return this.live && this.up && generation === this.generation
  }
  hasEncodeHeadroom() { return true }
  write(frame: Buffer): FrameWriteResult {
    this.frames++
    if (!frame.equals(itemFrame)) {
      return this.up
        ? { accepted: true, generation: this.generation }
        : { accepted: false, generation: null, reason: 'down' }
    }
    this.itemWrites++
    return this.onItem(this.itemWrites)
  }
}

const accept = (generation: number): FrameWriteResult => ({ accepted: true, generation })

function rtmpConfig(workDir: string, mode: 'rtmp' | 'record' = 'rtmp'): WorkerConfig {
  const loaded = mode === 'record'
    ? loadConfig({
        BROADCAST_MODE: 'record',
        BROADCAST_RECORD_FILE: path.join(workDir, 'clip.flv'),
        BROADCAST_HOLD_MS: '1000',
        BROADCAST_FPS: '50',
        BROADCAST_WORK_DIR: workDir,
      })
    : loadConfig({
        BROADCAST_MODE: 'rtmp',
        YOUTUBE_STREAM_KEY: 'test-key',
        BROADCAST_RTMP_URL: 'rtmp://example.invalid/live',
        BROADCAST_HOLD_MS: '1000',
        BROADCAST_FPS: '50',
        BROADCAST_WORK_DIR: workDir,
      })
  return { ...loaded, fps: 50 }
}

describe('local delivery gates', () => {
  const proven = { status: 'proven' as const, produced: 4, accepted: 4, generation: 2, reason: null }
  const missing = { status: 'unproven' as const, produced: 0, accepted: 0, generation: null, reason: 'encoder is down' }

  it('does not claim while the RTMP encoder is down', () => {
    expect(claimBlockedByEncoder('rtmp', false)).toBe(true)
    expect(claimBlockedByEncoder('rtmp', true)).toBe(false)
    expect(claimBlockedByEncoder('rtmp', null)).toBe(false)
    expect(claimBlockedByEncoder('record', false)).toBe(false)
    expect(claimBlockedByEncoder('dry-run', null)).toBe(false)
    expect(claimBlockedByEncoder('obs', null)).toBe(false)
  })

  it('requires proven stdin acceptance before rtmp or record completion', () => {
    expect(gateLocalDelivery('rtmp', 'ended', proven)).toBeNull()
    expect(gateLocalDelivery('rtmp', 'ended', missing)?.error).toMatch(/RTMP local delivery unproven/)
    expect(gateLocalDelivery('rtmp', 'undelivered', missing)?.outcome).toBe('failed')
    expect(gateLocalDelivery('record', 'undelivered', missing)?.error).toMatch(/Recording delivery unproven/)
    expect(gateLocalDelivery('rtmp', 'aborted', missing)).toBeNull()
    expect(gateLocalDelivery('dry-run', 'ended', missing)).toBeNull()
    expect(gateLocalDelivery('obs', 'ended', missing)).toBeNull()
    expect(gateLocalDelivery('dry-run', 'undelivered', missing)?.outcome).toBe('failed')
  })

  it('demotes a completed result when the generation dies before the write', () => {
    expect(demoteUnprovenCompletion('rtmp', 'completed', proven, true)).toBeNull()
    expect(demoteUnprovenCompletion('rtmp', 'completed', proven, false)?.error).toMatch(/not healthy before the result was saved/)
    expect(demoteUnprovenCompletion('rtmp', 'interrupted', missing, false)).toBeNull()
    expect(demoteUnprovenCompletion('dry-run', 'completed', missing, false)).toBeNull()
    expect(demoteUnprovenCompletion('obs', 'completed', missing, false)).toBeNull()
  })
})

describe('compositor delivery accounting', () => {
  it('does not consume the source during a complete outage', async () => {
    const sink = new ScriptedSink(() => ({ accepted: false, generation: null, reason: 'down' }))
    sink.up = false
    let pulls = 0
    let stopped = false
    const source: FrameSource = {
      error: null,
      nextFrame: () => { pulls++; return itemFrame },
      stop: () => { stopped = true },
    }
    const c = new Compositor(30, sink, slate)
    const done = c.play(source, new AbortController().signal)
    c.step()
    await expect(done).resolves.toBe('undelivered')
    expect(pulls).toBe(0)
    expect(stopped).toBe(true)
    expect(c.deliveryReport().status).toBe('unproven')
    expect(c.deliveryReport().reason).toMatch(/encoder is down/)
  })

  it('fails the item when the encoder generation dies mid-item', async () => {
    const sink = new ScriptedSink(() => accept(1))
    const c = new Compositor(30, sink, slate)
    let pulls = 0
    const source: FrameSource = {
      error: null,
      nextFrame: () => { pulls++; return pulls > 4 ? null : itemFrame },
      stop: () => undefined,
    }
    const done = c.play(source, new AbortController().signal)
    c.step()
    c.step()
    sink.live = false
    c.step()
    await expect(done).resolves.toBe('undelivered')
    expect(pulls).toBe(2)
    expect(c.deliveryReport()).toMatchObject({ status: 'unproven', produced: 2, accepted: 2 })
    expect(c.deliveryReport().reason).toMatch(/generation ended during the item/)
  })

  it('fails the item when the final frame is refused', async () => {
    const sink = new ScriptedSink((n) => (
      n < 3 ? accept(1) : { accepted: false, generation: 1, reason: 'backpressure' }
    ))
    const c = new Compositor(30, sink, slate)
    const done = c.play(new StillSource(itemFrame, 3), new AbortController().signal)
    c.step()
    c.step()
    c.step()
    await expect(done).resolves.toBe('undelivered')
    expect(c.deliveryReport()).toMatchObject({ produced: 3, accepted: 2, status: 'unproven' })
    expect(c.deliveryReport().reason).toMatch(/backpressure/)
  })

  it('proves an item only when every frame stays on one generation', async () => {
    const sink: ScriptedSink = new ScriptedSink(() => accept(sink.generation))
    const c = new Compositor(30, sink, slate)
    const first = c.play(new StillSource(itemFrame, 2), new AbortController().signal)
    c.step(); c.step(); c.step()
    await expect(first).resolves.toBe('ended')
    expect(c.deliveryReport()).toMatchObject({ status: 'proven', generation: 1, produced: 2, accepted: 2 })

    sink.generation = 2
    const second = c.play(new StillSource(itemFrame, 2), new AbortController().signal)
    c.step(); c.step(); c.step()
    await expect(second).resolves.toBe('ended')
    expect(c.deliveryReport()).toMatchObject({ status: 'proven', generation: 2 })
  })

  it('treats a reconnect during the item as unproven', async () => {
    const sink = new ScriptedSink((n) => accept(n < 2 ? 1 : 2))
    const c = new Compositor(30, sink, slate)
    const done = c.play(new StillSource(itemFrame, 3), new AbortController().signal)
    c.step()
    c.step()
    await expect(done).resolves.toBe('undelivered')
    expect(c.deliveryReport().reason).toMatch(/one generation/)
  })
})

describe('encoder reconnect generations', () => {
  const logs: string[] = []
  const log = (m: string) => { logs.push(m) }
  let workDir = ''

  afterEach(() => { logs.length = 0 })

  function cfg() {
    workDir = workDir || mkdtempSync(path.join(tmpdir(), 'wb-rtmp-'))
    return rtmpConfig(workDir)
  }

  it('retries a spawn error, then accepts frames on the new generation', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    let fail = true
    let spawns = 0
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        if (fail) throw new Error('spawn ENOENT')
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    expect(sink.isUp).toBe(false)
    expect(spawns).toBe(1)
    fail = false
    clock.advance(1000)
    expect(spawns).toBe(2)
    expect(sink.isUp).toBe(true)
    expect(sink.write(Buffer.alloc(32, 7))).toMatchObject({ accepted: true, generation: sink.generation })
    await sink.stop()
    clock.advance(60_000)
    expect(spawns).toBe(2)
  })

  it('does not spawn again when stop runs during reconnect backoff', async () => {
    const clock = manualClock()
    let spawns = 0
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    children[0].emit('close', 1)
    expect(sink.isUp).toBe(false)
    await sink.stop()
    clock.advance(60_000)
    expect(spawns).toBe(1)
    expect(sink.isUp).toBe(false)
  })

  it('ignores a stale close from the previous generation', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    let spawns = 0
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    const firstGen = sink.generation
    children[0].emit('close', 1)
    clock.advance(1000)
    expect(spawns).toBe(2)
    expect(sink.generation).not.toBe(firstGen)
    expect(sink.isUp).toBe(true)
    children[0].emit('close', 1)
    // Do not advance into readiness-timeout territory; stale close alone must not respawn.
    clock.advance(1)
    expect(spawns).toBe(2)
    expect(sink.isUp).toBe(true)
    expect(sink.generationHealthy(firstGen)).toBe(false)
    expect(sink.generationHealthy(sink.generation)).toBe(true)
    await sink.stop()
  })

  it('marks the generation unhealthy on stdin error and reconnects once', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    let spawns = 0
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    const gen = sink.generation
    children[0].stdin.emit('error', new Error('write EPIPE'))
    expect(sink.generationHealthy(gen)).toBe(false)
    expect(sink.isUp).toBe(false)
    clock.advance(1000)
    expect(spawns).toBe(2)
    expect(sink.isUp).toBe(true)
    await sink.stop()
  })

  it('refuses a frame when stdin is backpressured', async () => {
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), log, {
      spawn: () => {
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    Object.defineProperty(children[0].stdin, 'writableLength', { get: () => 1_000_000 })
    expect(sink.write(Buffer.alloc(100))).toMatchObject({ accepted: false, reason: 'backpressure' })
    await sink.stop()
  })

  it('applies exponential backoff within the consecutive restart budget then fails closed', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    const restartDelays: number[] = []
    for (let i = 0; i < 5; i++) {
      children[children.length - 1].emit('close', 1)
      restartDelays.push(clock.delays[clock.delays.length - 1]!)
      clock.advance(restartDelays[i]!)
    }
    expect(restartDelays).toEqual([1000, 2000, 4000, 8000, 16_000])
    const spawnsAfterBudget = children.length
    children[children.length - 1].emit('close', 1)
    expect(sink.lastError?.message || '').toMatch(/restart budget exhausted/i)
    expect(sink.readyForClaims).toBe(false)
    clock.advance(60_000)
    expect(children.length).toBe(spawnsAfterBudget)
    await sink.stop()
  })

  it('resets consecutive restart count only after verified healthy window', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    children[0].emit('close', 1)
    clock.advance(1000)
    expect(sink.consecutiveRestartCount).toBe(1)
    // Process uptime alone (below readiness timeout) must not reset the counter.
    clock.advance(RTMP_ENCODER_READY_TIMEOUT_MS - 1)
    expect(sink.consecutiveRestartCount).toBe(1)
    expect(sink.readyForClaims).toBe(false)
    feedReady(sink, children[1])
    expect(sink.readyForClaims).toBe(true)
    clock.advance(60_000)
    expect(sink.consecutiveRestartCount).toBe(0)
    // Backoff floor resets after a long-lived healthy generation.
    children[1].emit('close', 1)
    expect(clock.delays[clock.delays.length - 1]).toBe(1000)
    await sink.stop()
  })

  it('does not restart a file encoder, including after the backoff clock moves', async () => {
    const clock = manualClock()
    let spawns = 0
    const children: ReturnType<typeof fakeChild>[] = []
    cfg()
    const sink = new EncoderSink(rtmpConfig(workDir, 'record'), log, {
      clock,
      fileStartupGraceMs: 5_000,
      spawn: () => {
        spawns++
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    const pending = sink.start()
    children[0].emit('close', 1)
    await expect(pending).rejects.toThrow(/Recording encoder exited/)
    clock.advance(60_000)
    expect(spawns).toBe(1)
    expect(sink.isUp).toBe(false)
  })

  it('fails an in-flight item when the process exits, then proves the next item on the new generation', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), silent, {
      clock,
      spawn: () => {
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    const c = new Compositor(30, sink, slate)
    const first = c.play(new StillSource(itemFrame, 3), new AbortController().signal)
    c.step()
    children[0].emit('close', 1)
    c.step()
    await expect(first).resolves.toBe('undelivered')
    expect(c.deliveryReport().status).toBe('unproven')

    clock.advance(1000)
    expect(sink.isUp).toBe(true)
    const second = c.play(new StillSource(itemFrame, 2), new AbortController().signal)
    c.step(); c.step(); c.step()
    await expect(second).resolves.toBe('ended')
    expect(c.deliveryReport()).toMatchObject({ status: 'proven', generation: sink.generation })
    await sink.stop()
  })
})

describe('rtmp encoder recovery (wedge / readiness)', () => {
  const logs: string[] = []
  const log = (m: string) => { logs.push(m) }
  let workDir = ''
  afterEach(() => { logs.length = 0 })
  function cfg() {
    workDir = workDir || mkdtempSync(path.join(tmpdir(), 'wb-rtmp-'))
    return rtmpConfig(workDir)
  }

  it('active headroom stall fails the item and requests one recovery', async () => {
    const fxNow = { t: 0 }
    const timers: Array<{ due: number; cb: () => void }> = []
    const clock: PacedClock = {
      now: () => fxNow.t,
      schedule: (cb, ms) => {
        const entry = { due: fxNow.t + ms, cb }
        timers.push(entry)
        return () => {
          const i = timers.indexOf(entry)
          if (i >= 0) timers.splice(i, 1)
        }
      },
    }
    let restarts = 0
    let nextCalls = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => false,
      requestRestart: () => { restarts++ },
      write: () => ({ accepted: false, generation: 1, reason: 'backpressure' }),
    }
    const source: FrameSource = {
      error: null,
      nextFrame: () => {
        nextCalls++
        return Buffer.from('x')
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock })
    const done = c.play(source, new AbortController().signal)
    c.start()
    fxNow.t = 100
    for (const t of [...timers]) if (t.due <= fxNow.t) { timers.splice(timers.indexOf(t), 1); t.cb() }
    fxNow.t = 100 + RTMP_HEADROOM_STALL_MS
    for (const t of [...timers]) if (t.due <= fxNow.t) { timers.splice(timers.indexOf(t), 1); t.cb() }
    await expect(done).resolves.toBe('undelivered')
    expect(nextCalls).toBe(0)
    expect(restarts).toBe(1)
    expect(c.deliveryReport().status).toBe('unproven')
    c.stop()
  })

  it('temporary backpressure does not request recovery', () => {
    const fxNow = { t: 0 }
    const timers: Array<{ due: number; cb: () => void }> = []
    const clock: PacedClock = {
      now: () => fxNow.t,
      schedule: (cb, ms) => {
        const entry = { due: fxNow.t + ms, cb }
        timers.push(entry)
        return () => {
          const i = timers.indexOf(entry)
          if (i >= 0) timers.splice(i, 1)
        }
      },
    }
    let headroom = false
    let restarts = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => headroom,
      requestRestart: () => { restarts++ },
      write: () => ({ accepted: true, generation: 1 }),
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock })
    void c.play(new StillSource(Buffer.from('a'), 2), new AbortController().signal)
    c.start()
    fxNow.t = 100
    for (const t of [...timers]) if (t.due <= fxNow.t) { timers.splice(timers.indexOf(t), 1); t.cb() }
    // Well under stall timeout.
    for (let n = 0; n < 20; n++) {
      fxNow.t += RTMP_HEADROOM_WAIT_MS
      for (const t of [...timers]) if (t.due <= fxNow.t) { timers.splice(timers.indexOf(t), 1); t.cb() }
    }
    expect(restarts).toBe(0)
    headroom = true
    fxNow.t += RTMP_HEADROOM_WAIT_MS
    for (const t of [...timers]) if (t.due <= fxNow.t) { timers.splice(timers.indexOf(t), 1); t.cb() }
    expect(restarts).toBe(0)
    c.stop()
  })

  it('waits for confirmed exit before spawning and never overlaps processes', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    let spawns = 0
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        const child = fakeChild({ closeDelayMs: 50, clock })
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    expect(spawns).toBe(1)
    sink.requestRestart('stdin headroom stalled')
    expect(sink.isUp).toBe(false)
    expect(claimBlockedByEncoder('rtmp', sink.readyForClaims)).toBe(true)
    // Kill scheduled close at +50ms; must not spawn while still alive.
    clock.advance(49)
    expect(spawns).toBe(1)
    clock.advance(1) // confirmed close
    clock.advance(1000) // backoff
    expect(spawns).toBe(2)
    expect(children[0].exitCode).not.toBeNull()
    await sink.stop()
  })

  it('enters fatal state when termination is not confirmed', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    let spawns = 0
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        // Never closes on kill.
        const child = fakeChild({ closeDelayMs: 60_000, clock })
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    sink.requestRestart('wedge')
    clock.advance(RTMP_ENCODER_EXIT_CONFIRM_MS)
    expect(sink.lastError?.message || '').toMatch(/termination not confirmed/i)
    expect(sink.readyForClaims).toBe(false)
    clock.advance(60_000)
    expect(spawns).toBe(1)
    await sink.stop()
  })

  it('does not spawn again when stop runs during recovery backoff', async () => {
    const clock = manualClock()
    let spawns = 0
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    sink.requestRestart('wedge')
    expect(spawns).toBe(1)
    await sink.stop()
    clock.advance(60_000)
    expect(spawns).toBe(1)
  })

  it('blocks claims until accepted frames and advancing progress', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    expect(sink.isUp).toBe(true)
    expect(sink.readyForClaims).toBe(false)
    expect(claimBlockedByEncoder('rtmp', sink.readyForClaims)).toBe(true)
    for (let n = 0; n < RTMP_ENCODER_READY_ACCEPTED_FRAMES; n++) sink.write(Buffer.alloc(8, 2))
    expect(sink.readyForClaims).toBe(false) // progress not advanced yet
    feedReady(sink, children[0])
    // feedReady writes frames again + progress
    expect(sink.readyForClaims).toBe(true)
    expect(claimBlockedByEncoder('rtmp', sink.readyForClaims)).toBe(false)
    await sink.stop()
  })

  it('bounds replacement readiness waiting with another recovery attempt', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    let spawns = 0
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    expect(spawns).toBe(1)
    clock.advance(RTMP_ENCODER_READY_TIMEOUT_MS)
    // readiness timeout → requestRestart → kill → close → backoff
    clock.advance(1000)
    expect(spawns).toBe(2)
    await sink.stop()
  })

  it('duplicate requestRestart while awaiting exit does not double-schedule', async () => {
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    let spawns = 0
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        spawns++
        const child = fakeChild({ closeDelayMs: 30, clock })
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    sink.requestRestart('a')
    sink.requestRestart('b')
    sink.requestRestart('c')
    clock.advance(30)
    clock.advance(1000)
    expect(spawns).toBe(2)
    await sink.stop()
  })

  it('enforces five consecutive automatic restarts', async () => {
    expect(RTMP_ENCODER_MAX_CONSECUTIVE_RESTARTS).toBe(5)
    const clock = manualClock()
    const children: ReturnType<typeof fakeChild>[] = []
    const sink = new EncoderSink(cfg(), log, {
      clock,
      spawn: () => {
        const child = fakeChild()
        children.push(child)
        return child as unknown as ReturnType<SpawnFn>
      },
    })
    await sink.start()
    for (let i = 0; i < 5; i++) {
      children[children.length - 1].emit('close', 1)
      clock.advance(clock.delays[clock.delays.length - 1]!)
    }
    expect(sink.consecutiveRestartCount).toBe(5)
    const n = children.length
    children[children.length - 1].emit('close', 1)
    expect(sink.lastError?.message || '').toMatch(/restart budget exhausted/i)
    clock.advance(60_000)
    expect(children.length).toBe(n)
    await sink.stop()
  })
})

describe('rtmp queue outcomes', () => {
  let fake: FakeFirestore
  let db: Firestore
  let cfg: WorkerConfig
  let workDir: string

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

  function setup(mode: 'rtmp' | 'record' = 'rtmp', holdMs = 200) {
    fake = new FakeFirestore()
    db = fake as unknown as Firestore
    workDir = mkdtempSync(path.join(tmpdir(), 'wb-rtmp-q-'))
    cfg = { ...rtmpConfig(workDir, mode), holdMs }
  }

  async function seed(id = 's1') {
    await fake.collection('submissions').doc(id).set({
      id,
      userId: 'u1',
      displayName: 'CuriousComet482',
      type: 'text',
      contentText: 'hello',
      storagePath: null,
      mimeType: null,
      status: 'approved',
    })
    await fake.collection('broadcast_queue').doc(id).set({
      submissionId: id,
      userId: 'u1',
      type: 'text',
      status: 'queued',
      createdAt: Timestamp.fromMillis(Date.now() - 60_000),
    })
  }

  async function releaseBackoff(id = 's1') {
    await fake.collection('broadcast_queue').doc(id).set({
      notBefore: Timestamp.fromMillis(0),
    }, { merge: true })
  }

  async function runItem(
    queue: BroadcastQueue,
    item: ClaimedItem,
    sink: FrameSink,
    signal = new AbortController().signal,
  ) {
    const compositor = new Compositor(cfg.fps, sink, slate)
    compositor.start()
    try {
      const frames = Math.max(1, Math.round((cfg.holdMs / 1000) * cfg.fps))
      const deps: PlayerDeps = {
        cfg,
        db,
        bucket: () => ({ file: () => ({ createReadStream: () => Readable.from([]) }) }),
        compositor,
        log: silent,
        onAir: async () => undefined,
        createSource: async () => new StillSource(itemFrame, frames),
        recordingOk: cfg.mode === 'record' ? () => true : undefined,
      }
      const played = await playItem(deps, item, undefined, signal)
      const delivery = compositor.deliveryReport()
      const healthy = delivery.generation !== null && sink.generationHealthy(delivery.generation)
      const demoted = demoteUnprovenCompletion(cfg.mode, played.outcome, delivery, healthy)
      const outcome: PlayOutcome = demoted?.outcome ?? played.outcome
      const error = demoted?.error ?? played.error
      const proven = delivery.status === 'proven' && healthy
      const aired = await queue.finish(item, outcome, error, proven)
      return { outcome, error, aired, delivery }
    } finally {
      compositor.stop()
    }
  }

  it('marks broadcast only after every frame was accepted locally', async () => {
    setup()
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink = new ScriptedSink(() => accept(1))
    const item = (await queue.claimNext())!
    const { outcome, error, aired } = await runItem(queue, item, sink)
    expect(outcome).toBe('completed')
    expect(error).toBeNull()
    expect(aired).toBe(true)
    // Local stdin acceptance. This assertion does not claim a viewer saw it.
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'played', result: 'broadcast' })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'broadcast' })
  })

  it('does not broadcast when the encoder is down for the whole item', async () => {
    setup()
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink = new ScriptedSink(() => ({ accepted: false, generation: null, reason: 'down' }))
    sink.up = false
    const item = (await queue.claimNext())!
    const { outcome, error } = await runItem(queue, item, sink)
    expect(outcome).toBe('failed')
    expect(error).toMatch(/RTMP local delivery unproven/)
    expect(error).toMatch(/encoder is down/)
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'queued', result: 'retry_scheduled' })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved' })
    expect(await queue.claimNext()).toBeNull()
  })

  it('does not broadcast when delivery is lost mid-item', async () => {
    setup()
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink: ScriptedSink = new ScriptedSink((n: number): FrameWriteResult => {
      if (n === 3) sink.live = false
      return accept(1)
    })
    const item = (await queue.claimNext())!
    const { outcome, error } = await runItem(queue, item, sink)
    expect(outcome).toBe('failed')
    expect(error).toMatch(/RTMP local delivery unproven/)
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved' })
    expect(fake.peek('broadcast_queue/s1')).not.toMatchObject({ result: 'broadcast' })
  })

  it('does not broadcast when the final frame is refused', async () => {
    setup('rtmp', 200)
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const frames = Math.round((cfg.holdMs / 1000) * cfg.fps)
    const sink = new ScriptedSink((n) => (
      n < frames ? accept(1) : { accepted: false, generation: 1, reason: 'backpressure' }
    ))
    const item = (await queue.claimNext())!
    const { outcome, error } = await runItem(queue, item, sink)
    expect(outcome).toBe('failed')
    expect(error).toMatch(/backpressure/)
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved' })
    expect(fake.peek('broadcast_queue/s1')?.result).not.toBe('broadcast')
  })

  it('completes on a later generation after a failed attempt', async () => {
    setup()
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink: ScriptedSink = new ScriptedSink((n: number): FrameWriteResult => {
      if (sink.generation === 1 && n === 2) sink.live = false
      return accept(sink.generation)
    })
    const first = (await queue.claimNext())!
    const failed = await runItem(queue, first, sink)
    expect(failed.outcome).toBe('failed')
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved' })

    sink.generation = 2
    sink.live = true
    await releaseBackoff()
    const second = (await queue.claimNext())!
    expect(second.attempts).toBe(2)
    const ok = await runItem(queue, second, sink)
    expect(ok.outcome).toBe('completed')
    expect(ok.delivery.generation).toBe(2)
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'played', result: 'broadcast' })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'broadcast' })
  })

  it('stops retrying after delivery failures exhaust the attempt budget', async () => {
    setup()
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink = new ScriptedSink(() => ({ accepted: false, generation: null, reason: 'down' }))
    sink.up = false
    for (let attempt = 1; attempt <= 3; attempt++) {
      const item = (await queue.claimNext())!
      expect(item.attempts).toBe(attempt)
      const { outcome } = await runItem(queue, item, sink)
      expect(outcome).toBe('failed')
      expect(fake.peek('submissions/s1')?.status).toBe('approved')
      if (attempt < 3) await releaseBackoff()
    }
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'failed', result: 'failed' })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved', lastBroadcastResult: 'failed' })
    expect(fake.peek('submissions/s1')?.status).not.toBe('broadcast')
    expect(await queue.claimNext()).toBeNull()
  })

  it('does not replay or broadcast an item revoked during retry', async () => {
    setup()
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink = new ScriptedSink(() => ({ accepted: false, generation: null, reason: 'down' }))
    sink.up = false
    const item = (await queue.claimNext())!
    expect((await runItem(queue, item, sink)).outcome).toBe('failed')
    await fake.collection('submissions').doc('s1').update({ status: 'revoked' })

    expect(await queue.finish(item, 'completed', null, true)).toBe(false)
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'revoked' })

    await releaseBackoff()
    expect(await queue.claimNext()).toBeNull()
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'cancelled', result: 'not_approved_at_claim' })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'revoked' })
    expect(await queue.finish(item, 'completed', null, true)).toBe(false)
    expect(fake.peek('submissions/s1')?.status).toBe('revoked')
  })

  it('a stale claim cannot finish as broadcast even with a proof flag', async () => {
    setup()
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const item = (await queue.claimNext())!
    await queue.recoverOrphans()
    expect(await queue.finish(item, 'completed', null, true)).toBe(false)
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'queued' })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved' })
  })

  it('lease loss and shutdown abort the item instead of broadcasting', async () => {
    setup('rtmp', 1000)
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink = new ScriptedSink(() => accept(1))
    const item = (await queue.claimNext())!
    const ac = new AbortController()
    const playing = runItem(queue, item, sink, ac.signal)
    await sleep(80)
    ac.abort()
    const { outcome } = await playing
    expect(outcome).toBe('interrupted')
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'queued', result: 'interrupted' })
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'approved' })
  })

  it('revoke during a healthy play stays revoked', async () => {
    setup('rtmp', 1000)
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const sink = new ScriptedSink(() => accept(1))
    const item = (await queue.claimNext())!
    const playing = runItem(queue, item, sink)
    await sleep(60)
    await fake.collection('submissions').doc('s1').update({ status: 'revoked' })
    await fake.collection('broadcast_queue').doc('s1').set({ status: 'cancelled', result: 'revoked' }, { merge: true })
    const { outcome, aired } = await playing
    expect(outcome).toBe('cancelled')
    expect(aired).toBe(false)
    expect(fake.peek('submissions/s1')).toMatchObject({ status: 'revoked' })
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'cancelled' })
  })

  it('record mode keeps played_record off the submission status and refuses a dropped frame', async () => {
    setup('record', 200)
    await seed()
    const queue = new BroadcastQueue(db, cfg, silent)
    const good = new ScriptedSink(() => accept(1))
    const item = (await queue.claimNext())!
    const ok = await runItem(queue, item, good)
    expect(ok.outcome).toBe('completed')
    expect(fake.peek('broadcast_queue/s1')).toMatchObject({ status: 'played', result: 'played_record' })
    expect(fake.peek('submissions/s1')?.status).toBe('approved')
    expect(fake.peek('submissions/s1')).toMatchObject({ lastBroadcastResult: 'played_record' })

    await seed('s2')
    const bad = new ScriptedSink(() => ({ accepted: false, generation: 1, reason: 'backpressure' }))
    const second = (await queue.claimNext())!
    const failed = await runItem(queue, second, bad)
    expect(failed.outcome).toBe('failed')
    expect(failed.error).toMatch(/Recording delivery unproven/)
    expect(fake.peek('broadcast_queue/s2')?.result).not.toBe('played_record')
    expect(fake.peek('submissions/s2')).toMatchObject({ status: 'approved' })
  })
})
