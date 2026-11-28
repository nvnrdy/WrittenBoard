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
  /**
   * True when a write of `frameBytes` would not be rejected for stdin backpressure.
   * Unhealthy/down sinks return true so write() can apply existing failure paths
   * (do not spin waiting on a dead encoder).
   */
  hasEncodeHeadroom(frameBytes: number): boolean
  /**
   * RTMP EncoderSink: request a generation-aware recovery (stdin error / headroom wedge).
   * Optional on other sinks.
   */
  requestRestart?(detail: string): void
}

/** Stdin backlog (in frames) above which EncoderSink rejects writes. Do not raise casually. */
export const ENCODER_STDIN_BACKPRESSURE_FRAMES = 10

/** Brief wait when RTMP pacing defers a frame for stdin headroom (avoids busy-polling). */
export const RTMP_HEADROOM_WAIT_MS = 4

/** Brief wait when RTMP pacing defers until the video decoder has a real frame or EOF. */
export const RTMP_UNDERRUN_WAIT_MS = 4

/**
 * Continuous decoder starvation (no decodable frame / EOF) beyond this → fail the
 * item, stop the source, and resume holding slate. RTMP realtime only.
 */
export const RTMP_DECODER_STALL_MS = 3000

/**
 * Continuous encoder stdin headroom denial beyond this → fail the active item
 * without consuming another source frame, then request EncoderSink recovery. RTMP only.
 */
export const RTMP_HEADROOM_STALL_MS = 5000

/** Max wait for SIGKILL'd ffmpeg to emit close before refusing to spawn a replacement. */
export const RTMP_ENCODER_EXIT_CONFIRM_MS = 5_000

/** Cap consecutive RTMP automatic restarts across exit/stdin/wedge/spawn failures. */
export const RTMP_ENCODER_MAX_CONSECUTIVE_RESTARTS = 5

/** Consecutive restart counter resets only after this verified healthy window. */
export const RTMP_ENCODER_HEALTHY_WINDOW_MS = 60_000

/** Accepted stdin frames required (with advancing progress) before RTMP claims reopen. */
export const RTMP_ENCODER_READY_ACCEPTED_FRAMES = 15

/** If a replacement never becomes claim-ready, request another recovery (counts toward cap). */
export const RTMP_ENCODER_READY_TIMEOUT_MS = 20_000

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
  hasEncodeHeadroom() { return true }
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

/**
 * Compositor output pacing.
 * - catch-up (default): after a stall, emit multiple frames in one tick (record-oriented).
 * - realtime (RTMP): fixed monotonic epoch + absolute frame deadlines; at most one frame
 *   per scheduler wake; yield when behind; wait briefly on stdin backpressure without
 *   consuming source frames. Never rebases the timeline and never skips source frames.
 */
export type CompositorPacing = 'catch-up' | 'realtime'

export interface CompositorOptions {
  clock?: PacedClock
  pacing?: CompositorPacing
}

function isPacedClock(value: PacedClock | CompositorOptions | undefined): value is PacedClock {
  return Boolean(value && typeof (value as PacedClock).now === 'function' && typeof (value as PacedClock).schedule === 'function')
}

export class Compositor {
  private current: Current | null = null
  private cancelTimer: (() => void) | null = null
  private t0 = 0
  private sent = 0
  private readonly frameMs: number
  private readonly clock: PacedClock
  private readonly pacing: CompositorPacing
  private delivery: ItemDelivery = emptyDelivery()
  /** Monotonic clock when continuous decoder starvation began; null when not starving. */
  private decoderStarveSince: number | null = null
  /** Monotonic clock when continuous headroom denial began; null when headroom is available. */
  private headroomDeniedSince: number | null = null

  constructor(
    fps: number,
    private readonly sink: FrameSink,
    private slate: Buffer,
    clockOrOptions?: PacedClock | CompositorOptions,
  ) {
    this.frameMs = 1000 / fps
    if (isPacedClock(clockOrOptions)) {
      this.clock = clockOrOptions
      this.pacing = 'catch-up'
    } else {
      this.clock = clockOrOptions?.clock ?? wallClock
      this.pacing = clockOrOptions?.pacing ?? 'catch-up'
    }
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
    this.clearStallTimers()
    this.finishCurrent('aborted')
  }

  /** Puts a source on air; resolves when it ends, delivery fails, or the signal aborts. */
  play(source: FrameSource, signal: AbortSignal): Promise<PlayResult> {
    this.finishCurrent('aborted')
    this.delivery = emptyDelivery()
    // Stall clocks are per submission; a new play must not inherit prior wait time.
    this.clearStallTimers()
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
    // Decoder wait ends with the item; headroom denial may continue into idle holding.
    this.decoderStarveSince = null
    current.source.stop()
    current.resolve(result)
  }

  private clearStallTimers() {
    this.decoderStarveSince = null
    this.headroomDeniedSince = null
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

  /** Absolute media deadline for the next frame index (fractional ms from fixed t0). */
  private nextDeadlineMs(): number {
    return this.t0 + (this.sent + 1) * this.frameMs
  }

  private armTimer(delayMs: number) {
    this.cancelTimer = this.clock.schedule(() => this.tick(), Math.max(0, delayMs))
  }

  private schedule() {
    const delay = Math.max(0, this.nextDeadlineMs() - this.clock.now())
    this.armTimer(delay)
  }

  private rescheduleRealtime(delayMs: number) {
    // stop() nulls cancelTimer; never resurrect the loop after cancellation.
    if (!this.cancelTimer) return
    this.armTimer(delayMs)
  }

  private tick() {
    if (this.pacing === 'realtime') {
      this.tickRealtime()
      return
    }

    const due = Math.floor((this.clock.now() - this.t0) / this.frameMs)
    let behind = due - this.sent
    if (behind > 15) {
      // Record/default: event loop stalled badly; skip ahead instead of bursting frames.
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

  /**
   * True when the current source would only yield an underrun hold (repeat last
   * frame) rather than a newly decoded frame or EOF. Still sources omit the hook.
   */
  private awaitingDecodedFrame(): boolean {
    const source = this.current?.source
    if (!source || typeof source.hasDecodableFrame !== 'function') return false
    return !source.hasDecodableFrame()
  }

  /**
   * After a stall timeout, advance one media slot (same as emitOne path) so the
   * absolute timeline keeps holding-slate ticks instead of busy-reentering.
   */
  private afterStallAction() {
    this.sent++
    if (!this.cancelTimer) return
    this.rescheduleRealtime(Math.max(0, this.nextDeadlineMs() - this.clock.now()))
  }

  /**
   * RTMP pacing: fixed epoch, one frame per wake, yield when behind, defer on
   * backpressure / decoder underrun without pulling or encoding a pad frame.
   * Continuous waits are bounded by RTMP_*_STALL_MS so zombie decoders / wedged
   * stdin cannot freeze the holding screen indefinitely.
   */
  private tickRealtime() {
    // stop() clears cancelTimer; a cancelled wake must not re-arm.
    if (!this.cancelTimer) return

    const now = this.clock.now()
    const deadline = this.nextDeadlineMs()
    if (now < deadline) {
      this.rescheduleRealtime(deadline - now)
      return
    }

    // Generation died mid-item or encoder is down: do not spin on headroom — emitOne
    // applies the existing undelivered / slate failure paths.
    const deliveryGen = this.delivery.generation
    const generationLost = deliveryGen !== null && !this.sink.generationHealthy(deliveryGen)
    if (generationLost) {
      // New encoder generation: prior headroom wait time must not carry over.
      this.headroomDeniedSince = null
      this.decoderStarveSince = null
    }

    if (!generationLost && this.sink.isUp && !this.sink.hasEncodeHeadroom(this.slate.length)) {
      if (this.headroomDeniedSince === null) this.headroomDeniedSince = now
      if (now - this.headroomDeniedSince >= RTMP_HEADROOM_STALL_MS) {
        this.headroomDeniedSince = null
        if (this.current) {
          // Fail without nextFrame(): do not consume another source frame into a dead stdin.
          this.failDelivery('encoder headroom stalled; stdin backpressure exceeded timeout')
        }
        // Active or idle: request EncoderSink recovery (confirmed-exit restart). Do not
        // keep poking a wedged stdin with rejected slate writes.
        if (typeof this.sink.requestRestart === 'function') {
          this.sink.requestRestart('stdin headroom stalled')
        }
        this.afterStallAction()
        return
      }
      this.rescheduleRealtime(RTMP_HEADROOM_WAIT_MS)
      return
    }
    this.headroomDeniedSince = null

    // Never encode VideoSource underrun holds. Wait for a queued frame or EOF.
    // Bounded by RTMP_DECODER_STALL_MS, decoder end/error, play abort, or stop.
    if (!generationLost && this.awaitingDecodedFrame()) {
      if (this.decoderStarveSince === null) this.decoderStarveSince = now
      if (now - this.decoderStarveSince >= RTMP_DECODER_STALL_MS) {
        this.decoderStarveSince = null
        this.failDelivery('video decoder stalled; no frames before timeout')
        this.afterStallAction()
        return
      }
      this.rescheduleRealtime(RTMP_UNDERRUN_WAIT_MS)
      return
    }
    this.decoderStarveSince = null

    this.emitOne()
    this.sent++
    if (!this.cancelTimer) return
    // Behind absolute time → delay 0 (yield). On time → sleep until fractional deadline.
    this.rescheduleRealtime(Math.max(0, this.nextDeadlineMs() - this.clock.now()))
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
  /** RTMP-only diag interval; override in tests. Default RTMP_ENCODER_DIAG_INTERVAL_MS. */
  diagIntervalMs?: number
  /** RTMP progress staleness threshold; override in tests. Default RTMP_PROGRESS_STALE_MS. */
  progressStaleMs?: number
}

/** True when the encoder target is a live RTMP(S) URL rather than a local file. */
export function isRtmpOutputTarget(target: string): boolean {
  return /^rtmps?:\/\//i.test(target.trim())
}

/** Periodic RTMP-only encoder health logs (stdin backlog vs feed rate). */
export const RTMP_ENCODER_DIAG_INTERVAL_MS = 10_000

/** Progress older than this is reported as stale in encoder diag. */
export const RTMP_PROGRESS_STALE_MS = 5_000

export type FfmpegProgressMetrics = {
  frame: number | null
  fps: number | null
  speed: number | null
  outTimeMs: number | null
  bitrateKbps: number | null
  updatedAtMs: number
}

export type RtmpProgressFreshness = 'ok' | 'stale' | 'unavailable'

function parseFiniteNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed || /^n\/?a$/i.test(trimmed)) return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

function parseSpeedValue(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim().replace(/x$/i, '')
  return parseFiniteNumber(trimmed)
}

function parseBitrateKbps(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed || /^n\/?a$/i.test(trimmed)) return null
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*kbits\/s$/i.exec(trimmed)
  if (match) return parseFiniteNumber(match[1])
  // Some builds omit the unit; treat bare numbers as kbits/s.
  return parseFiniteNumber(trimmed)
}

function parseOutTimeMs(fields: Record<string, string>): number | null {
  // FFmpeg reports both out_time_us and legacy out_time_ms in microseconds.
  const us = parseFiniteNumber(fields.out_time_us) ?? parseFiniteNumber(fields.out_time_ms)
  if (us !== null) return us / 1000
  const clock = fields.out_time?.trim()
  if (!clock || /^n\/?a$/i.test(clock)) return null
  const m = /^(?:(\d+):)?(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(clock)
  if (!m) return null
  const hours = m[1] ? Number(m[1]) : 0
  const minutes = Number(m[2])
  const seconds = Number(m[3])
  if (![hours, minutes, seconds].every(Number.isFinite)) return null
  return ((hours * 60 + minutes) * 60 + seconds) * 1000
}

/**
 * Incremental parser for `ffmpeg -progress pipe:1` key=value records.
 * Never retains or returns raw log text beyond numeric metrics.
 */
export class FfmpegProgressParser {
  private buffer = ''
  private pending: Record<string, string> = {}

  push(chunk: string, nowMs: number): FfmpegProgressMetrics | null {
    // Normalize CRLF and bare CR so partial Windows/ffmpeg chunks still assemble.
    this.buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    let latest: FfmpegProgressMetrics | null = null
    while (true) {
      const nl = this.buffer.indexOf('\n')
      if (nl < 0) break
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq)
      const value = line.slice(eq + 1)
      // Reject anything that is not a plain progress key (defense against stray text).
      if (!/^[a-z0-9_]+$/i.test(key)) continue
      this.pending[key] = value
      if (key === 'progress') {
        latest = this.finalize(nowMs)
      }
    }
    return latest
  }

  private finalize(nowMs: number): FfmpegProgressMetrics {
    const fields = this.pending
    this.pending = {}
    return {
      frame: parseFiniteNumber(fields.frame),
      fps: parseFiniteNumber(fields.fps),
      speed: parseSpeedValue(fields.speed),
      outTimeMs: parseOutTimeMs(fields),
      bitrateKbps: parseBitrateKbps(fields.bitrate),
      updatedAtMs: nowMs,
    }
  }
}

/** @deprecated Prefer FfmpegProgressParser for -progress pipe:1 output. */
export function parseFfmpegProgress(chunk: string): { fps: number | null; speed: number | null } {
  const parser = new FfmpegProgressParser()
  // Accept a single human stats line for backward-compatible unit tests.
  const fpsMatch = /\bfps=\s*([0-9]+(?:\.[0-9]+)?)/.exec(chunk)
  const speedMatch = /\bspeed=\s*([0-9]+(?:\.[0-9]+)?)x/.exec(chunk)
  const fromHuman = {
    fps: fpsMatch ? Number(fpsMatch[1]) : null,
    speed: speedMatch ? Number(speedMatch[1]) : null,
  }
  if (fromHuman.fps !== null || fromHuman.speed !== null) {
    return {
      fps: fromHuman.fps !== null && Number.isFinite(fromHuman.fps) ? fromHuman.fps : null,
      speed: fromHuman.speed !== null && Number.isFinite(fromHuman.speed) ? fromHuman.speed : null,
    }
  }
  const metrics = parser.push(chunk.endsWith('\n') ? chunk : `${chunk}\nprogress=continue\n`, 0)
  return { fps: metrics?.fps ?? null, speed: metrics?.speed ?? null }
}

export function progressFreshness(
  metrics: FfmpegProgressMetrics | null,
  nowMs: number,
  staleAfterMs: number = RTMP_PROGRESS_STALE_MS,
): RtmpProgressFreshness {
  if (!metrics) return 'unavailable'
  if (nowMs - metrics.updatedAtMs > staleAfterMs) return 'stale'
  return 'ok'
}

/** Secret-free RTMP diagnostic line (numbers / freshness only). */
export function formatRtmpEncoderDiag(input: {
  elapsedSec: number
  attempted: number
  accepted: number
  dropped: number
  backlogBytes: number
  progress: RtmpProgressFreshness
  ffmpegFrame: number | null
  ffmpegFps: number | null
  ffmpegSpeed: number | null
  ffmpegOutTimeMs: number | null
  ffmpegBitrateKbps: number | null
}): string {
  const acceptedFps = input.elapsedSec > 0 ? input.accepted / input.elapsedSec : 0
  let line =
    `encoder diag: elapsed=${input.elapsedSec.toFixed(1)}s`
    + ` attempted=${input.attempted}`
    + ` accepted=${input.accepted}`
    + ` dropped=${input.dropped}`
    + ` acceptedFps=${acceptedFps.toFixed(2)}`
    + ` backlogBytes=${Math.max(0, Math.floor(input.backlogBytes))}`
    + ` progress=${input.progress}`
  if (input.ffmpegFrame !== null) line += ` ffmpegFrame=${Math.floor(input.ffmpegFrame)}`
  if (input.ffmpegFps !== null) line += ` ffmpegFps=${input.ffmpegFps.toFixed(2)}`
  if (input.ffmpegSpeed !== null) line += ` ffmpegSpeed=${input.ffmpegSpeed.toFixed(2)}x`
  if (input.ffmpegOutTimeMs !== null) line += ` ffmpegOutTimeMs=${Math.floor(input.ffmpegOutTimeMs)}`
  if (input.ffmpegBitrateKbps !== null) line += ` ffmpegBitrateKbps=${input.ffmpegBitrateKbps.toFixed(1)}`
  return line
}

/**
 * Long-lived ffmpeg encoder. RTMP reconnects with capped backoff after confirmed
 * process exit; file recording fails closed. Claims reopen only after accepted
 * frames plus advancing -progress output (readyForClaims).
 */
export class EncoderSink implements FrameSink {
  private child: ChildProcess | null = null
  private stopping = false
  private backoffMs = 1000
  private startedAt = 0
  private cancelRestart: (() => void) | null = null
  private cancelGrace: (() => void) | null = null
  private cancelDiag: (() => void) | null = null
  private cancelExitConfirm: (() => void) | null = null
  private cancelReadyWatch: (() => void) | null = null
  /** Generation whose restart timer is already queued (dedupe). */
  private restartFrom: number | null = null
  /** Generation waiting for confirmed close after SIGKILL before any respawn. */
  private awaitingExitGen: number | null = null
  private consecutiveRestarts = 0
  private claimsReady = false
  private genAcceptedWrites = 0
  private progressBaselineMs: number | null = null
  private progressAdvanced = false
  private healthyWindowStart: number | null = null
  private dropped = 0
  private writeAttempted = 0
  private writeAccepted = 0
  private diagSessionStartedAt = 0
  private progressParser = new FfmpegProgressParser()
  private lastProgress: FfmpegProgressMetrics | null = null
  private generationId = 0
  private tainted = false
  private downReason: FrameDropReason = 'down'
  private fatalError: Error | null = null
  private recentError: Error | null = null
  private readonly spawnFn: SpawnFn
  private readonly fileStartupGraceMs: number
  private readonly diagIntervalMs: number
  private readonly progressStaleMs: number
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
    this.diagIntervalMs = opts.diagIntervalMs ?? RTMP_ENCODER_DIAG_INTERVAL_MS
    this.progressStaleMs = opts.progressStaleMs ?? RTMP_PROGRESS_STALE_MS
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

  /**
   * RTMP: process healthy AND verified holding output (accepted frames + advancing
   * progress). Record: same as isUp. Used to gate queue claims.
   */
  get readyForClaims(): boolean {
    if (this.fatalError || this.stopping) return false
    if (!this.rtmp) return this.isUp
    this.maybeResetConsecutiveAfterHealthyWindow()
    return this.isUp && this.claimsReady
  }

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

  hasEncodeHeadroom(frameBytes: number): boolean {
    // Unhealthy/down: report headroom so the compositor calls write() and existing
    // down/stdin/fatal paths run instead of waiting forever.
    if (!this.generationHealthy(this.generationId)) return true
    const stdin = this.child?.stdin
    if (!stdin || !stdin.writable) return true
    return stdin.writableLength <= frameBytes * ENCODER_STDIN_BACKPRESSURE_FRAMES
  }

  get lastError() {
    return this.fatalError ?? this.recentError
  }

  get consecutiveRestartCount() {
    this.maybeResetConsecutiveAfterHealthyWindow()
    return this.consecutiveRestarts
  }

  args() {
    const { cfg } = this
    const gop = String(cfg.fps * 2) // 2s keyframes, as YouTube recommends
    const rate = `${cfg.videoBitrateKbps}k`
    const out = cfg.outputTarget!
    // RTMP: CBR floor + -tune zerolatency + structured -progress on stdout (pipe:1).
    // Record keeps prior ABR/VBV shape (no zerolatency / minrate / progress).
    // -y only for local files (unique per-run paths). Never used for RTMP URLs.
    // Keep -loglevel warning; do not rely on human stderr stats lines.
    return [
      '-hide_banner', '-loglevel', 'warning', '-nostdin',
      ...(this.rtmp ? ['-progress', 'pipe:1'] : []),
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${cfg.width}x${cfg.height}`, '-r', String(cfg.fps), '-i', 'pipe:0',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-map', '0:v', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'veryfast',
      ...(this.rtmp ? ['-tune', 'zerolatency'] : []),
      '-pix_fmt', 'yuv420p',
      '-b:v', rate, '-maxrate', rate, '-bufsize', `${cfg.videoBitrateKbps * 2}k`,
      ...(this.rtmp ? ['-minrate', rate, '-x264-params', 'nal-hrd=cbr'] : []),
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
    this.awaitingExitGen = null
    this.consecutiveRestarts = 0
    this.clearExitConfirm()
    this.clearReadyWatch()
    this.resetGenerationReadiness()
    this.writeAttempted = 0
    this.writeAccepted = 0
    this.dropped = 0
    this.progressParser = new FfmpegProgressParser()
    this.lastProgress = null
    this.diagSessionStartedAt = this.now()
    this.stopDiagTimer()
    if (this.rtmp && this.diagIntervalMs > 0) this.startDiagTimer()
    await this.spawnEncoder()
  }

  /**
   * Generation-aware recovery entry point (stdin errors and permanent headroom stalls).
   * Marks the generation unhealthy immediately, SIGKILLs, and only schedules a
   * replacement after confirmed process exit.
   */
  requestRestart(detail: string): void {
    if (this.stopping || !this.rtmp || this.fatalError) return
    const generation = this.generationId
    if (generation < 1) return
    if (this.restartFrom === generation || this.awaitingExitGen === generation) return

    this.tainted = true
    this.downReason = 'down'
    this.claimsReady = false
    this.healthyWindowStart = null
    this.recentError = new Error(detail)
    this.log(`encoder recovery requested (${detail})`)

    const child = this.child
    if (!child || child.exitCode !== null) {
      // Already exited (or never spawned): safe to arm backoff restart.
      this.scheduleRestartAfterConfirmedExit(generation, detail)
      return
    }

    this.awaitingExitGen = generation
    this.clearExitConfirm()
    this.cancelExitConfirm = this.scheduleFn(() => {
      this.cancelExitConfirm = null
      if (this.awaitingExitGen !== generation) return
      this.awaitingExitGen = null
      this.markFatal(new Error('encoder termination not confirmed; refusing to spawn a replacement'))
      this.log('encoder fatal: termination not confirmed within bound')
    }, RTMP_ENCODER_EXIT_CONFIRM_MS)

    if (!child.killed) {
      try { child.kill('SIGKILL') } catch { /* close path still owns lifecycle */ }
    }
  }

  private startDiagTimer() {
    this.stopDiagTimer()
    const tick = () => {
      if (this.stopping || !this.rtmp) {
        this.cancelDiag = null
        return
      }
      this.logDiag()
      this.cancelDiag = this.scheduleFn(tick, this.diagIntervalMs)
    }
    this.cancelDiag = this.scheduleFn(tick, this.diagIntervalMs)
  }

  private stopDiagTimer() {
    this.cancelDiag?.()
    this.cancelDiag = null
  }

  private clearExitConfirm() {
    this.cancelExitConfirm?.()
    this.cancelExitConfirm = null
  }

  private clearReadyWatch() {
    this.cancelReadyWatch?.()
    this.cancelReadyWatch = null
  }

  private resetGenerationReadiness() {
    this.claimsReady = false
    this.genAcceptedWrites = 0
    this.progressBaselineMs = null
    this.progressAdvanced = false
    this.healthyWindowStart = null
  }

  private logDiag() {
    const nowMs = this.now()
    const elapsedMs = Math.max(0, nowMs - this.diagSessionStartedAt)
    const elapsedSec = elapsedMs / 1000
    const freshness = progressFreshness(this.lastProgress, nowMs, this.progressStaleMs)
    const metrics = this.lastProgress
    const line = formatRtmpEncoderDiag({
      elapsedSec,
      attempted: this.writeAttempted,
      accepted: this.writeAccepted,
      dropped: this.dropped,
      backlogBytes: this.child?.stdin?.writableLength ?? 0,
      progress: freshness,
      ffmpegFrame: metrics?.frame ?? null,
      ffmpegFps: metrics?.fps ?? null,
      ffmpegSpeed: metrics?.speed ?? null,
      ffmpegOutTimeMs: metrics?.outTimeMs ?? null,
      ffmpegBitrateKbps: metrics?.bitrateKbps ?? null,
    })
    // Defense in depth: never echo destinations/secrets even if a future field drifts.
    this.log(redactSecrets(line, this.cfg.redact))
  }

  private markFatal(err: Error) {
    if (!this.fatalError) this.fatalError = err
    this.downReason = 'fatal'
    this.claimsReady = false
    this.clearReadyWatch()
    this.clearExitConfirm()
    this.cancelRestart?.()
    this.cancelRestart = null
    this.restartFrom = null
    this.awaitingExitGen = null
  }

  private armReadyWatch(generation: number) {
    this.clearReadyWatch()
    if (!this.rtmp || this.stopping) return
    this.cancelReadyWatch = this.scheduleFn(() => {
      this.cancelReadyWatch = null
      if (this.stopping || this.fatalError) return
      if (generation !== this.generationId) return
      if (this.claimsReady) return
      this.requestRestart('replacement encoder readiness timed out')
    }, RTMP_ENCODER_READY_TIMEOUT_MS)
  }

  private noteProgressMetrics(metrics: FfmpegProgressMetrics) {
    this.lastProgress = metrics
    if (metrics.outTimeMs == null) return
    if (this.progressBaselineMs == null) {
      this.progressBaselineMs = metrics.outTimeMs
      return
    }
    if (metrics.outTimeMs > this.progressBaselineMs) {
      this.progressAdvanced = true
      this.maybeUpdateReadiness()
    }
  }

  private maybeResetConsecutiveAfterHealthyWindow() {
    if (!this.claimsReady || !this.isUp || this.healthyWindowStart == null) return
    if (this.now() - this.healthyWindowStart < RTMP_ENCODER_HEALTHY_WINDOW_MS) return
    if (this.consecutiveRestarts === 0) return
    this.consecutiveRestarts = 0
    this.log('encoder consecutive restart count reset after healthy window')
  }

  private maybeUpdateReadiness() {
    if (!this.rtmp || this.fatalError || this.stopping || !this.isUp) {
      this.claimsReady = false
      this.healthyWindowStart = null
      return
    }
    if (
      this.genAcceptedWrites >= RTMP_ENCODER_READY_ACCEPTED_FRAMES
      && this.progressAdvanced
    ) {
      if (!this.claimsReady) {
        this.claimsReady = true
        this.clearReadyWatch()
        this.log('encoder ready for claims (accepted frames + advancing progress)')
      }
      if (this.healthyWindowStart == null) this.healthyWindowStart = this.now()
      this.maybeResetConsecutiveAfterHealthyWindow()
    } else {
      this.claimsReady = false
      this.healthyWindowStart = null
    }
  }

  /**
   * Arm backoff respawn only after the failing generation is confirmed gone
   * (or never had a live child). Never overlaps a still-alive process.
   */
  private scheduleRestartAfterConfirmedExit(generation: number, detail: string) {
    if (this.stopping || !this.rtmp || this.fatalError) return
    if (generation !== this.generationId) return
    if (this.restartFrom === generation) return
    if (this.child && this.child.exitCode === null) {
      this.log('encoder restart blocked: prior process still alive')
      return
    }
    if (this.consecutiveRestarts >= RTMP_ENCODER_MAX_CONSECUTIVE_RESTARTS) {
      this.markFatal(new Error(
        `encoder restart budget exhausted after ${RTMP_ENCODER_MAX_CONSECUTIVE_RESTARTS} consecutive failures`,
      ))
      this.log('encoder fatal: restart budget exhausted')
      return
    }
    this.consecutiveRestarts++
    // Backoff floor reset when the previous generation lived a long wall time.
    if (this.now() - this.startedAt > 60_000) this.backoffMs = 1000
    const delay = this.backoffMs
    this.backoffMs = Math.min(30_000, this.backoffMs * 2)
    this.restartFrom = generation
    this.log(`encoder restart in ${delay}ms (${detail})`)
    this.cancelRestart?.()
    this.cancelRestart = this.scheduleFn(() => {
      this.cancelRestart = null
      this.restartFrom = null
      if (this.stopping || this.fatalError) return
      if (generation !== this.generationId) return
      if (this.child && this.child.exitCode === null) {
        this.log('encoder restart aborted: prior process still alive')
        return
      }
      void this.spawnEncoder().catch((err) => {
        this.log(`encoder restart failed: ${(err as Error).message}`)
      })
    }, delay)
  }

  private noteStdinError(generation: number, err: Error) {
    if (generation !== this.generationId) return
    if (this.stopping) {
      this.tainted = true
      this.downReason = 'stdin'
      this.recentError = err
      return
    }
    this.log(`encoder stdin error: ${err.message}`)
    if (!this.rtmp) {
      this.tainted = true
      this.downReason = 'stdin'
      this.recentError = err
      this.markFatal(err)
      const child = this.child
      if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL')
      return
    }
    this.requestRestart(`stdin error: ${err.message}`)
  }

  private spawnEncoder(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.stopping) {
        resolve()
        return
      }
      if (this.child && this.child.exitCode === null) {
        const err = new Error('refusing to spawn encoder while prior process is still alive')
        this.markFatal(err)
        this.log('encoder fatal: overlapping spawn refused')
        reject(err)
        return
      }

      const generation = ++this.generationId
      this.tainted = false
      this.downReason = 'down'
      this.startedAt = this.now()
      this.resetGenerationReadiness()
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
        // RTMP: capture stdout for `-progress pipe:1`. Record: stdout unused.
        child = this.spawnFn(this.cfg.ffmpeg, this.args(), {
          stdio: this.rtmp ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'ignore', 'pipe'],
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
        // No live child — confirmed-absent; may schedule restart.
        this.scheduleRestartAfterConfirmedExit(generation, `spawn error: ${error.message}`)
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

      // Fresh parser per encoder generation so reconnects do not mix progress.
      this.progressParser = new FfmpegProgressParser()
      this.lastProgress = null
      if (this.rtmp) this.armReadyWatch(generation)

      let stderr = ''
      child.stdin?.on('error', (err: Error) => this.noteStdinError(generation, err))
      if (this.rtmp) {
        child.stdout?.on('data', (d) => {
          if (generation !== this.generationId) return
          // Structured metrics only — never log raw progress text (could include paths).
          const metrics = this.progressParser.push(String(d), this.now())
          if (metrics) this.noteProgressMetrics(metrics)
        })
      }
      child.stderr?.on('data', (d) => {
        // Keep a redacted tail for exit diagnostics only; never parse/log raw stderr for metrics.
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
        this.clearReadyWatch()
        this.scheduleRestartAfterConfirmedExit(generation, `spawn error: ${err.message}`)
        finish()
      })
      child.on('close', (code) => {
        const stale = generation !== this.generationId
        if (this.child === child) this.child = null
        if (this.awaitingExitGen === generation) {
          this.awaitingExitGen = null
          this.clearExitConfirm()
        }
        if (stale) return
        this.tainted = true
        this.claimsReady = false
        this.clearReadyWatch()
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
        if (this.fatalError) {
          finish()
          return
        }
        this.downReason = 'down'
        this.recentError = new Error(`encoder exited (${code})`)
        this.scheduleRestartAfterConfirmedExit(
          generation,
          tail ? `exit ${code}; ${tail}` : `exit ${code}`,
        )
        finish()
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
    this.writeAttempted++
    if (this.stopping) return { accepted: false, generation: null, reason: 'stopped' }
    if (this.fatalError) return { accepted: false, generation: null, reason: 'fatal' }
    const generation = this.generationId
    if (!this.generationHealthy(generation)) {
      return { accepted: false, generation: null, reason: this.tainted ? this.downReason : 'down' }
    }
    const stdin = this.child?.stdin
    if (!stdin || !stdin.writable) return { accepted: false, generation: null, reason: 'down' }
    // If the encoder cannot keep up, drop rather than buffer without bound.
    // A dropped frame is not local delivery. Threshold is unchanged (see ENCODER_STDIN_BACKPRESSURE_FRAMES).
    if (stdin.writableLength > frame.length * ENCODER_STDIN_BACKPRESSURE_FRAMES) {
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
    this.writeAccepted++
    this.genAcceptedWrites++
    this.maybeUpdateReadiness()
    return { accepted: true, generation }
  }

  async stop() {
    this.stopping = true
    this.claimsReady = false
    this.stopDiagTimer()
    this.clearReadyWatch()
    this.clearExitConfirm()
    this.cancelRestart?.()
    this.cancelRestart = null
    this.restartFrom = null
    this.awaitingExitGen = null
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
