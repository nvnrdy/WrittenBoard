/**
 * Continuous output. A fixed-rate clock feeds the sink one frame per tick: the
 * current item, or the slate when nothing is on air.
 *
 * Record mode writes a local FLV. File open/exit failures are fatal (no restart
 * against the same path). RTMP mode reconnects with capped backoff. Each spawn
 * is a new generation so a late exit from an old process cannot finish an item
 * or start a second encoder.
 *
 * Local delivery evidence for an item is: every frame the source produced was
 * queued on one encoder generation's stdin, and that generation was still
 * healthy when the outcome was decided. That is ffmpeg stdin acceptance. It is
 * not an RTMP-server acknowledgement and it is not proof a viewer received it.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { redactSecrets, type WorkerConfig } from './config'
import type { FrameSource } from './frames'

/** Why a frame was not queued on the encoder stdin. */
export type FrameDropReason = 'down' | 'backpressure' | 'stdin' | 'fatal' | 'stopped'

export interface FrameWriteResult {
  /** True when the bytes were queued on the encoder stdin (or accepted by a null sink). */
  accepted: boolean
  /** Generation that accepted the frame, or null when nothing accepted it. */
  generation: number | null
  reason?: FrameDropReason
}

/**
 * proven means every item frame was accepted by one encoder generation that is
 * still healthy. produced/accepted count item frames only, not the idle slate.
 * reason is null when proven.
 */
export interface DeliveryReport {
  status: 'proven' | 'unproven'
  produced: number
  accepted: number
  generation: number | null
  reason: string | null
}

export interface FrameSink {
  write(frame: Buffer): FrameWriteResult
  readonly isUp: boolean
  /** Monotonic id of the current encoder process. 0 before the first spawn. */
  readonly generation: number
  /** True only while this generation is the live, untainted encoder. */
  generationHealthy(generation: number): boolean
}

export interface PacedClock {
  now(): number
  schedule(cb: () => void, ms: number): () => void
}

const wallClock: PacedClock = {
  now: () => performance.now(),
  schedule(cb, ms) {
    const timer = setTimeout(cb, ms)
    return () => clearTimeout(timer)
  },
}

export class NullSink implements FrameSink {
  frames = 0
  readonly isUp = true
  readonly generation = 1
  generationHealthy(generation: number) { return generation === this.generation }
  write(): FrameWriteResult {
    this.frames++
    return { accepted: true, generation: this.generation }
  }
}

export type PlayResult = 'ended' | 'aborted' | 'undelivered'

interface Current {
  source: FrameSource
  resolve: (result: PlayResult) => void
}

interface ItemDelivery {
  produced: number
  accepted: number
  generation: number | null
  failed: boolean
  reason: string | null
}

function emptyDelivery(): ItemDelivery {
  return { produced: 0, accepted: 0, generation: null, failed: false, reason: null }
}

function dropReason(reason: FrameDropReason | undefined): string {
  switch (reason) {
    case 'backpressure': return 'encoder stdin backpressure; the frame was not written'
    case 'stdin': return 'encoder stdin error; the frame was not written'
    case 'fatal': return 'encoder failed closed; the frame was not written'
    case 'stopped': return 'encoder is stopping; the frame was not written'
    default: return 'encoder is down; the frame was not written'
  }
}

export class Compositor {
  private current: Current | null = null
  private cancelTimer: (() => void) | null = null
  private t0 = 0
  private sent = 0
  private readonly frameMs: number
  private readonly clock: PacedClock
  private delivery: ItemDelivery = emptyDelivery()

  constructor(fps: number, private readonly sink: FrameSink, private slate: Buffer, clock?: PacedClock) {
    this.frameMs = 1000 / fps
    this.clock = clock ?? wallClock
  }

  get onAir() { return this.current !== null }

  setSlate(frame: Buffer) { this.slate = frame }

  /**
   * Live view of the item most recently started with play(). Healthy is
   * re-checked, so a generation that dies after the last write becomes unproven.
   */
  deliveryReport(): DeliveryReport {
    const d = this.delivery
    const counts = { produced: d.produced, accepted: d.accepted, generation: d.generation }
    if (d.failed) {
      return { status: 'unproven', ...counts, reason: d.reason || 'encoder delivery failed' }
    }
    if (d.produced < 1 || d.accepted !== d.produced || d.generation === null) {
      return {
        status: 'unproven',
        ...counts,
        reason: d.reason || 'no item frames were accepted by the encoder',
      }
    }
    if (!this.sink.generationHealthy(d.generation)) {
      return {
        status: 'unproven',
        ...counts,
        reason: 'encoder generation ended before the result was saved; stdin acceptance is no longer valid',
      }
    }
    return { status: 'proven', ...counts, reason: null }
  }

  start() {
    if (this.cancelTimer) return
    this.t0 = this.clock.now()
    this.sent = 0
    this.schedule()
  }

  stop() {
    this.cancelTimer?.()
    this.cancelTimer = null
    this.finishCurrent('aborted')
  }

  /** Puts a source on air; resolves when it ends, delivery fails, or the signal aborts. */
  play(source: FrameSource, signal: AbortSignal): Promise<PlayResult> {
    this.finishCurrent('aborted')
    this.delivery = emptyDelivery()
    if (signal.aborted) {
      source.stop()
      return Promise.resolve('aborted')
    }
    return new Promise<PlayResult>((resolve) => {
      const onAbort = () => {
        if (this.current?.source === source) this.finishCurrent('aborted')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.current = {
        source,
        resolve: (result) => {
          signal.removeEventListener('abort', onAbort)
          resolve(result)
        },
      }
    })
  }

  /**
   * One paced output slot. Item frames the sink rejects end the item as
   * undelivered instead of advancing the source into a gap.
   * Public so tests can run without the wall clock.
   */
  step() { this.emitOne() }

  /**
   * Source-only helper for tests. Does not consult the sink and does not record
   * delivery. The paced path is step()/start(), which does.
   */
  produceFrame(): Buffer {
    if (this.current) {
      const frame = this.current.source.nextFrame()
      if (frame) return frame
      this.finishCurrent('ended')
    }
    return this.slate
  }

  private finishCurrent(result: PlayResult) {
    const current = this.current
    if (!current) return
    this.current = null
    current.source.stop()
    current.resolve(result)
  }

  private writeSlate() {
    try { this.sink.write(this.slate) } catch { /* a missed slate is not an item */ }
  }

  private failDelivery(reason: string) {
    this.delivery.failed = true
    if (!this.delivery.reason) this.delivery.reason = reason
    this.finishCurrent('undelivered')
    this.writeSlate()
  }

  private noteWrite(result: FrameWriteResult) {
    const d = this.delivery
    d.produced++
    if (!result.accepted || result.generation === null) {
      d.failed = true
      if (!d.reason) d.reason = dropReason(result.reason)
      return
    }
    if (d.generation === null) d.generation = result.generation
    else if (d.generation !== result.generation) {
      d.failed = true
      d.reason = 'encoder process changed during the item; every frame must stay on one generation'
      return
    }
    if (!this.sink.generationHealthy(result.generation)) {
      d.failed = true
      d.reason = 'encoder generation became unhealthy while the item was still playing'
      return
    }
    d.accepted++
  }

  private emitOne() {
    if (!this.current) {
      this.writeSlate()
      return
    }
    if (this.delivery.generation !== null && !this.sink.generationHealthy(this.delivery.generation)) {
      this.failDelivery('encoder generation ended during the item; frames already handed to that process are not a complete delivery')
      return
    }
    if (this.delivery.produced === 0 && !this.sink.isUp) {
      this.failDelivery('encoder is down; no item frames were handed to the encoder')
      return
    }
    const frame = this.current.source.nextFrame()
    if (!frame) {
      const report = this.deliveryReport()
      if (report.status !== 'proven') {
        this.delivery.failed = true
        this.delivery.reason = report.reason
      }
      this.finishCurrent(report.status === 'proven' ? 'ended' : 'undelivered')
      this.writeSlate()
      return
    }
    let result: FrameWriteResult
    try {
      result = this.sink.write(frame)
    } catch (err) {
      this.failDelivery(`encoder write failed: ${(err as Error).message}`)
      return
    }
    this.noteWrite(result)
    if (this.delivery.failed) {
      this.finishCurrent('undelivered')
      this.writeSlate()
    }
  }

  private schedule() {
    const due = this.t0 + (this.sent + 1) * this.frameMs
    const delay = Math.max(0, due - this.clock.now())
    this.cancelTimer = this.clock.schedule(() => this.tick(), delay)
  }

  private tick() {
    const due = Math.floor((this.clock.now() - this.t0) / this.frameMs)
    let behind = due - this.sent
    if (behind > 15) {
      // The event loop stalled badly; skip ahead instead of bursting frames.
      this.sent = due - 1
      behind = 1
    }
    for (let i = 0; i < Math.max(1, behind); i++) {
      this.emitOne()
      this.sent++
      if (!this.cancelTimer) return
    }
    if (this.cancelTimer) this.schedule()
  }
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface EncoderSinkOptions {
  spawn?: SpawnFn
  /** How long a file recorder must stay alive before we treat startup as successful. */
  fileStartupGraceMs?: number
  /** Test clock for reconnect backoff. Defaults to Date.now and setTimeout. */
  clock?: PacedClock
}

/** True when the encoder target is a live RTMP(S) URL rather than a local file. */
export function isRtmpOutputTarget(target: string): boolean {
  return /^rtmps?:\/\//i.test(target.trim())
}

/** Long-lived ffmpeg encoder. RTMP reconnects with backoff; file recording fails closed. */
export class EncoderSink implements FrameSink {
  private child: ChildProcess | null = null
  private stopping = false
  private backoffMs = 1000
  private startedAt = 0
  private cancelRestart: (() => void) | null = null
  private cancelGrace: (() => void) | null = null
  /** Generation whose restart timer is already queued, so close and stdin cannot double-spawn. */
  private restartFrom: number | null = null
  private dropped = 0
  private generationId = 0
  private tainted = false
  private downReason: FrameDropReason = 'down'
  private fatalError: Error | null = null
  private recentError: Error | null = null
  private readonly spawnFn: SpawnFn
  private readonly fileStartupGraceMs: number
  private readonly rtmp: boolean
  private readonly now: () => number
  private readonly scheduleFn: PacedClock['schedule']

  constructor(
    private readonly cfg: WorkerConfig,
    private readonly log: (msg: string) => void,
    opts: EncoderSinkOptions = {},
  ) {
    this.spawnFn = opts.spawn || spawn
    this.fileStartupGraceMs = opts.fileStartupGraceMs ?? 1500
    this.rtmp = isRtmpOutputTarget(cfg.outputTarget || '')
    this.now = () => (opts.clock ? opts.clock.now() : Date.now())
    this.scheduleFn = opts.clock
      ? (cb, ms) => opts.clock!.schedule(cb, ms)
      : (cb, ms) => {
          const timer = setTimeout(cb, ms)
          return () => clearTimeout(timer)
        }
  }

  get generation() { return this.generationId }

  get isUp() { return this.generationHealthy(this.generationId) }

  generationHealthy(generation: number) {
    return (
      generation > 0 &&
      generation === this.generationId &&
      !this.tainted &&
      !this.fatalError &&
      !this.stopping &&
      !!this.child &&
      this.child.exitCode === null &&
      !!this.child.stdin?.writable
    )
  }

  get lastError() {
    return this.fatalError ?? this.recentError
  }

  args() {
    const { cfg } = this
    const gop = String(cfg.fps * 2) // 2s keyframes, as YouTube recommends
    const out = cfg.outputTarget!
    // -y only for local files (unique per-run paths). Never used for RTMP URLs.
    return [
      '-hide_banner', '-loglevel', 'warning', '-nostdin',
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${cfg.width}x${cfg.height}`, '-r', String(cfg.fps), '-i', 'pipe:0',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-map', '0:v', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-b:v', `${cfg.videoBitrateKbps}k`, '-maxrate', `${cfg.videoBitrateKbps}k`, '-bufsize', `${cfg.videoBitrateKbps * 2}k`,
      '-g', gop, '-keyint_min', gop, '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
      '-shortest', // end when the frame pipe closes (the silent audio track is infinite)
      ...(this.rtmp ? [] : ['-y']),
      '-f', 'flv', out,
    ]
  }

  /** Spawns ffmpeg. For file targets, resolves only after a short healthy grace period. */
  async start(): Promise<void> {
    if (!this.cfg.outputTarget) throw new Error('No output target configured')
    this.stopping = false
    this.fatalError = null
    this.recentError = null
    this.backoffMs = 1000
    this.restartFrom = null
    await this.spawnEncoder()
  }

  private markFatal(err: Error) {
    if (!this.fatalError) this.fatalError = err
    this.downReason = 'fatal'
  }

  private scheduleRestart(generation: number, detail: string) {
    if (this.stopping || !this.rtmp) return
    if (generation !== this.generationId) return
    if (this.restartFrom === generation) return
    if (this.now() - this.startedAt > 60_000) this.backoffMs = 1000
    const delay = this.backoffMs
    this.backoffMs = Math.min(30_000, this.backoffMs * 2)
    this.restartFrom = generation
    this.log(`encoder restart in ${delay}ms (${detail})`)
    this.cancelRestart?.()
    this.cancelRestart = this.scheduleFn(() => {
      this.cancelRestart = null
      this.restartFrom = null
      if (this.stopping) return
      if (generation !== this.generationId) return
      void this.spawnEncoder().catch((err) => {
        this.log(`encoder restart failed: ${(err as Error).message}`)
      })
    }, delay)
  }

  private noteStdinError(generation: number, err: Error) {
    if (generation !== this.generationId) return
    this.tainted = true
    this.downReason = 'stdin'
    this.recentError = err
    if (this.stopping) return
    this.log(`encoder stdin error: ${err.message}`)
    if (!this.rtmp) this.markFatal(err)
    const child = this.child
    if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL')
    if (child && child.exitCode === null) this.scheduleRestart(generation, `stdin error: ${err.message}`)
  }

  private spawnEncoder(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.stopping) {
        resolve()
        return
      }

      const generation = ++this.generationId
      this.tainted = false
      this.downReason = 'down'
      this.startedAt = this.now()
      let startupSettled = false
      const finish = (err?: Error) => {
        if (startupSettled) return
        startupSettled = true
        this.cancelGrace?.()
        this.cancelGrace = null
        if (err) reject(err)
        else resolve()
      }

      let child: ChildProcess
      try {
        child = this.spawnFn(this.cfg.ffmpeg, this.args(), {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        })
      } catch (err) {
        const error = err as Error
        this.tainted = true
        this.recentError = error
        this.log(`encoder failed to start: ${error.message}`)
        if (!this.rtmp) {
          this.markFatal(error)
          finish(error)
          return
        }
        this.scheduleRestart(generation, `spawn error: ${error.message}`)
        finish()
        return
      }

      // stop() may have run inside the spawn hook before we stored the child.
      this.child = child
      if (this.stopping) {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
        finish()
        return
      }

      let stderr = ''
      child.stdin?.on('error', (err: Error) => this.noteStdinError(generation, err))
      child.stderr?.on('data', (d) => {
        stderr = (stderr + String(d)).slice(-4000)
      })
      child.on('error', (err) => {
        if (generation !== this.generationId) return
        this.tainted = true
        this.recentError = err
        if (this.child === child) this.child = null
        this.log(`encoder failed to start: ${err.message}`)
        if (!this.rtmp) {
          this.markFatal(err)
          finish(err)
          return
        }
        this.scheduleRestart(generation, `spawn error: ${err.message}`)
        finish()
      })
      child.on('close', (code) => {
        const stale = generation !== this.generationId
        if (this.child === child) this.child = null
        if (stale) return
        this.tainted = true
        if (this.stopping) {
          finish()
          return
        }
        const tail = redactSecrets(stderr.trim().split('\n').slice(-5).join(' | '), this.cfg.redact)
        if (!this.rtmp) {
          const detail = tail || '(no ffmpeg stderr)'
          const err = new Error(
            code === 0
              ? `Recording encoder exited unexpectedly (0) before/while writing ${this.cfg.outputTarget}. ${detail}`
              : `Recording encoder exited (${code}) for ${this.cfg.outputTarget}. ${detail}`,
          )
          this.markFatal(err)
          this.log(err.message)
          // Never restart a local file encoder against the same FLV target.
          finish(err)
          return
        }
        this.downReason = 'down'
        this.recentError = new Error(`encoder exited (${code})`)
        this.scheduleRestart(generation, tail ? `exit ${code}; ${tail}` : `exit ${code}`)
      })

      if (this.rtmp) {
        finish()
        return
      }

      // File mode: a failed open exits almost immediately. Do not claim "started" yet.
      this.cancelGrace = this.scheduleFn(() => {
        this.cancelGrace = null
        if (startupSettled || this.stopping) return
        if (this.child === child && child.exitCode === null && !this.fatalError && !this.tainted) finish()
      }, this.fileStartupGraceMs)
    })
  }

  write(frame: Buffer): FrameWriteResult {
    if (this.stopping) return { accepted: false, generation: null, reason: 'stopped' }
    if (this.fatalError) return { accepted: false, generation: null, reason: 'fatal' }
    const generation = this.generationId
    if (!this.generationHealthy(generation)) {
      return { accepted: false, generation: null, reason: this.tainted ? this.downReason : 'down' }
    }
    const stdin = this.child?.stdin
    if (!stdin || !stdin.writable) return { accepted: false, generation: null, reason: 'down' }
    // If the encoder cannot keep up, drop rather than buffer without bound.
    // A dropped frame is not local delivery.
    if (stdin.writableLength > frame.length * 10) {
      if (++this.dropped % 150 === 1) this.log(`encoder is behind; dropped ${this.dropped} frames so far`)
      return { accepted: false, generation, reason: 'backpressure' }
    }
    try {
      stdin.write(frame, (err) => {
        if (err) this.noteStdinError(generation, err)
      })
    } catch (err) {
      this.noteStdinError(generation, err as Error)
      return { accepted: false, generation, reason: 'stdin' }
    }
    if (!this.generationHealthy(generation)) {
      return { accepted: false, generation, reason: 'stdin' }
    }
    return { accepted: true, generation }
  }

  async stop() {
    this.stopping = true
    this.cancelRestart?.()
    this.cancelRestart = null
    this.restartFrom = null
    this.cancelGrace?.()
    this.cancelGrace = null
    const child = this.child
    if (!child) return
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
      child.once('close', () => { clearTimeout(kill); resolve() })
      child.stdin?.end()
    })
  }
}
