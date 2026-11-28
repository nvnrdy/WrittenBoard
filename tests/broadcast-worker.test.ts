import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { layoutText, measureEm, normalizeText, textBlockHeight, wrapText } from '../workers/broadcast/text-layout'
import { planFinish, planRecovery, retryDelayMs, type FinishInput } from '../workers/broadcast/transitions'
import {
  Compositor,
  EncoderSink,
  FfmpegProgressParser,
  NullSink,
  RTMP_HEADROOM_WAIT_MS,
  RTMP_HEADROOM_STALL_MS,
  RTMP_UNDERRUN_WAIT_MS,
  RTMP_DECODER_STALL_MS,
  RTMP_PROGRESS_STALE_MS,
  formatRtmpEncoderDiag,
  isRtmpOutputTarget,
  parseFfmpegProgress,
  progressFreshness,
  type FrameSink,
  type SpawnFn,
} from '../workers/broadcast/output'
import { FrameSplitter, StillSource, type FrameSource } from '../workers/broadcast/frames'
import { loadConfig, redactSecrets, secretsFromEnv, type WorkerConfig } from '../workers/broadcast/config'
import { gateObsCompletion, gateRecordCompletion } from '../workers/broadcast/player'

describe('text layout', () => {
  it('wraps on word boundaries and hard-breaks long words', () => {
    expect(wrapText('aaaa bbbb cc', measureEm('aaaa bbbb'))).toEqual(['aaaa bbbb', 'cc'])
    expect(wrapText('a'.repeat(12), measureEm('aaaaa'))).toEqual(['aaaaa', 'aaaaa', 'aa'])
  })

  it('treats capitals and wide glyphs as wider than lowercase', () => {
    expect(measureEm('WWWW')).toBeGreaterThan(measureEm('iiii') * 2)
    expect(wrapText('AAAA AAAA', 4).length).toBe(2)
  })

  it('keeps paragraph breaks and strips control characters', () => {
    expect(normalizeText('a\r\nb\u0007\n\n\n\nc')).toBe('a\nb\n\nc')
    expect(normalizeText('hi 👋🏽 there ❤️ 🇮🇳')).toBe('hi  there')
    expect(wrapText('one\n\ntwo', 20)).toEqual(['one', '', 'two'])
  })

  it('uses a large font for short text and a smaller one for long text', () => {
    const short = layoutText('Hello WrittenBoard!', 1152, 440)
    const long = layoutText('word '.repeat(100), 1152, 440)
    expect(short.fontSize).toBeGreaterThan(long.fontSize)
    expect(short.truncated).toBe(false)
  })

  it('fits the maximum 500-character submission without truncation', () => {
    const layout = layoutText('lorem ipsum dolor sit amet '.repeat(19).slice(0, 500), 1152, 440)
    expect(layout.truncated).toBe(false)
    expect(textBlockHeight(layout.lines.length, layout.fontSize, layout.lineSpacing)).toBeLessThanOrEqual(440)
    for (const line of layout.lines) expect(measureEm(line) * layout.fontSize).toBeLessThanOrEqual(1152)
  })

  it('fits 500 characters of all-caps text inside the frame width', () => {
    const layout = layoutText('SHOUTING TEXT '.repeat(36).slice(0, 500), 1152, 440)
    for (const line of layout.lines) expect(measureEm(line) * layout.fontSize).toBeLessThanOrEqual(1152)
    expect(textBlockHeight(layout.lines.length, layout.fontSize, layout.lineSpacing)).toBeLessThanOrEqual(440)
  })

  it('truncates with an ellipsis when text cannot fit', () => {
    const layout = layoutText('x'.repeat(5000), 1152, 440)
    expect(layout.truncated).toBe(true)
    expect(layout.lines.at(-1)?.endsWith('…')).toBe(true)
  })
})

const base: FinishInput = {
  outcome: 'completed',
  mode: 'rtmp',
  claimId: 'c1',
  maxAttempts: 3,
  now: 1_000_000,
  queue: { exists: true, status: 'playing', claimId: 'c1', attempts: 1 },
  submission: { exists: true, status: 'approved' },
}

describe('finish transitions', () => {
  it('marks an approved item broadcast only when rtmp delivery is proven', () => {
    const plan = planFinish({ ...base, localDeliveryProven: true })
    expect(plan.owned).toBe(true)
    expect(plan.queueUpdate).toMatchObject({ status: 'played', result: 'broadcast', claimId: null })
    expect(plan.submissionUpdate).toMatchObject({ status: 'broadcast' })
  })

  it('does not broadcast an rtmp item when local delivery is unproven', () => {
    const plan = planFinish(base)
    expect(plan.aired).toBe(false)
    expect(plan.queueUpdate).toMatchObject({
      status: 'queued',
      result: 'retry_scheduled',
      lastError: 'RTMP local delivery unproven',
      notBefore: base.now + retryDelayMs(1),
    })
    expect(plan.submissionUpdate).toBeNull()
  })

  it('never resurrects a submission revoked while on air', () => {
    const plan = planFinish({
      ...base,
      localDeliveryProven: true,
      submission: { exists: true, status: 'revoked' },
    })
    expect(plan.submissionUpdate).toBeNull()
    expect(plan.queueUpdate).toMatchObject({ result: 'broadcast' })
  })

  it('an unproven rtmp finish does not requeue a revoked submission', () => {
    const plan = planFinish({ ...base, submission: { exists: true, status: 'revoked' } })
    expect(plan.queueUpdate).toMatchObject({ status: 'failed', lastError: 'RTMP local delivery unproven' })
    expect(plan.submissionUpdate).toBeNull()
    expect(plan.aired).toBe(false)
  })

  it('writes nothing when the queue entry was cancelled during play', () => {
    const plan = planFinish({ ...base, queue: { ...base.queue, status: 'cancelled' } })
    expect(plan).toMatchObject({ owned: false, queueUpdate: null, submissionUpdate: null })
  })

  it('C3 moderation revoke: worker finish is fenced after queue already cancelled', () => {
    // Mirrors /api/moderation/review revoke: submission revoked + queue cancelled (merge)
    // while the worker still holds a claim. finish(outcome=cancelled) must not overwrite.
    const plan = planFinish({
      ...base,
      mode: 'obs',
      outcome: 'cancelled',
      queue: { exists: true, status: 'cancelled', claimId: 'c1', attempts: 1 },
      submission: { exists: true, status: 'revoked' },
    })
    expect(plan.owned).toBe(false)
    expect(plan.queueUpdate).toBeNull()
    expect(plan.submissionUpdate).toBeNull()
    expect(plan.aired).toBe(false)
  })

  it('writes nothing when another claim owns the item', () => {
    expect(planFinish({ ...base, queue: { ...base.queue, claimId: 'other' } }).owned).toBe(false)
  })

  it('cancels instead of failing when the submission is no longer approved', () => {
    const plan = planFinish({ ...base, outcome: 'cancelled', submission: { exists: true, status: 'rejected' } })
    expect(plan.queueUpdate).toMatchObject({ status: 'cancelled' })
    expect(plan.submissionUpdate).toBeNull()
  })

  it('retries failures with backoff, then gives up', () => {
    const retry = planFinish({ ...base, outcome: 'failed', error: 'boom' })
    expect(retry.queueUpdate).toMatchObject({ status: 'queued', lastError: 'boom', notBefore: base.now + retryDelayMs(1) })
    const final = planFinish({ ...base, outcome: 'failed', queue: { ...base.queue, attempts: 3 } })
    expect(final.queueUpdate).toMatchObject({ status: 'failed' })
    expect(final.submissionUpdate).toMatchObject({ lastBroadcastResult: 'failed' })
    expect(final.submissionUpdate).not.toHaveProperty('status')
  })

  it('does not retry an item whose submission was revoked', () => {
    const plan = planFinish({ ...base, outcome: 'failed', submission: { exists: true, status: 'revoked' } })
    expect(plan.queueUpdate).toMatchObject({ status: 'failed' })
    expect(plan.submissionUpdate).toBeNull()
  })

  it('requeues interrupted items without using up an attempt', () => {
    const plan = planFinish({ ...base, outcome: 'interrupted', queue: { ...base.queue, attempts: 2 } })
    expect(plan.queueUpdate).toMatchObject({ status: 'queued', attempts: 1 })
    expect(plan.aired).toBe(false)
  })

  it('records skips and dry-runs distinctly from real broadcasts', () => {
    expect(planFinish({ ...base, outcome: 'skipped' }).submissionUpdate).toMatchObject({ status: 'skipped' })
    expect(planFinish({ ...base, mode: 'dry-run' }).submissionUpdate).toMatchObject({ status: 'broadcast_dry_run' })
    expect(planFinish({ ...base, mode: 'record', localDeliveryProven: true }).submissionUpdate).not.toHaveProperty('status')
    expect(planFinish({ ...base, mode: 'record', localDeliveryProven: true }).queueUpdate).toMatchObject({ result: 'played_record' })
    expect(planFinish({ ...base, mode: 'record' }).queueUpdate).toMatchObject({ result: 'retry_scheduled', lastError: 'Recording delivery unproven' })
    expect(planFinish({ ...base, mode: 'obs' }).queueUpdate).toMatchObject({ result: 'played_obs' })
    expect(planFinish({ ...base, mode: 'obs' }).submissionUpdate).not.toHaveProperty('status')
  })

  it('failed record outcomes never write played_record', () => {
    const plan = planFinish({ ...base, mode: 'record', outcome: 'failed', error: 'Recording encoder is not available' })
    expect(plan.queueUpdate).not.toMatchObject({ result: 'played_record' })
    expect(plan.queueUpdate?.status).not.toBe('played')
    expect(plan.aired).toBe(false)
  })

  it('recovers crashed items with bounded retries', () => {
    expect(planRecovery(1, 3)).toMatchObject({ status: 'queued', claimId: null })
    expect(planRecovery(3, 3)).toMatchObject({ status: 'failed' })
  })
})

describe('video duration cap wiring', () => {
  it('ffmpeg video decode args include hardcoded maxVideoSeconds cap', () => {
    const src = readFileSync(resolve(process.cwd(), 'workers/broadcast/frames.ts'), 'utf8')
    expect(src).toMatch(/'-t',\s*String\(cfg\.maxVideoSeconds\)/)
    const cfgSrc = readFileSync(resolve(process.cwd(), 'workers/broadcast/config.ts'), 'utf8')
    expect(cfgSrc).toMatch(/maxVideoSeconds:\s*15/)
  })
})

describe('record completion gate', () => {
  it('allows completed outside record mode even when recordingOk is false', () => {
    expect(gateRecordCompletion('dry-run', false, 'down')).toBeNull()
    expect(gateRecordCompletion('rtmp', false, 'down')).toBeNull()
  })

  it('blocks completed in record mode when the encoder is down', () => {
    expect(gateRecordCompletion('record', false, 'Error opening output file')).toEqual({
      outcome: 'failed',
      error: 'Error opening output file',
    })
    expect(gateRecordCompletion('record', true, null)).toBeNull()
  })
})

describe('encoder sink file vs rtmp', () => {
  const silent = () => undefined
  // Portable absolute paths: loadConfig path.resolve()'s record targets; a Windows-only
  // absolute string is treated as relative on Linux CI and breaks exact-path assertions.
  const testWorkDir = path.resolve(tmpdir(), 'wb-encoder-test-work')
  const recordTarget = (name: string) => path.resolve(testWorkDir, name)

  function fakeChild(
    exit?: { code: number | null; afterMs: number; stderr?: string },
    stdio?: { stdout: PassThrough; stderr: PassThrough },
  ) {
    const stdin = new PassThrough()
    const stderr = stdio?.stderr ?? new PassThrough()
    const stdout = stdio?.stdout ?? new PassThrough()
    const state = { exitCode: null as number | null, killed: false, closed: false }
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      exitCode: number | null
      killed: boolean
      kill: () => boolean
    }
    const close = (code: number | null) => {
      if (state.closed) return
      state.closed = true
      state.exitCode = code
      child.emit('close', code)
    }
    stdin.on('finish', () => close(0))
    stdin.on('end', () => close(0))
    child.stdin = stdin
    child.stdout = stdout
    child.stderr = stderr
    Object.defineProperty(child, 'exitCode', { get: () => state.exitCode })
    Object.defineProperty(child, 'killed', { get: () => state.killed })
    child.kill = () => {
      state.killed = true
      close(1)
      return true
    }
    // Ensure EncoderSink.stop() can finish even if PassThrough end/finish ordering varies.
    const endStdin = stdin.end.bind(stdin)
    stdin.end = ((...args: Parameters<PassThrough['end']>) => {
      const result = endStdin(...args)
      close(0)
      return result
    }) as PassThrough['end']
    if (exit) {
      setTimeout(() => {
        if (exit.stderr) stderr.emit('data', Buffer.from(exit.stderr))
        close(exit.code)
      }, exit.afterMs)
    }
    return child as unknown as ReturnType<SpawnFn>
  }

  function cfg(mode: 'record' | 'rtmp', outputTarget: string): WorkerConfig {
    if (mode === 'record') {
      return loadConfig({
        BROADCAST_MODE: 'record',
        BROADCAST_RECORD_FILE: outputTarget,
        BROADCAST_WORK_DIR: testWorkDir,
      })
    }
    return loadConfig({
      BROADCAST_MODE: 'rtmp',
      YOUTUBE_STREAM_KEY: 'test-key',
      BROADCAST_RTMP_URL: 'rtmp://a.rtmp.youtube.com/live2',
      BROADCAST_WORK_DIR: testWorkDir,
    })
  }

  it('detects rtmp vs file targets', () => {
    expect(isRtmpOutputTarget('rtmp://a.rtmp.youtube.com/live2/key')).toBe(true)
    expect(isRtmpOutputTarget('rtmps://example/live/key')).toBe(true)
    expect(isRtmpOutputTarget(recordTarget('emulator-record.flv'))).toBe(false)
  })

  it('file-open failure is detected and does not report a healthy encoder', async () => {
    const existing = recordTarget('emulator-record.flv')
    let spawns = 0
    const sink = new EncoderSink(cfg('record', existing), silent, {
      fileStartupGraceMs: 80,
      spawn: () => {
        spawns++
        return fakeChild({
          code: 1,
          afterMs: 20,
          stderr: `Error opening output file ${existing}.\nError opening output files: No such file or directory`,
        })
      },
    })
    await expect(sink.start()).rejects.toThrow(/Recording encoder exited|Error opening output file/i)
    expect(sink.isUp).toBe(false)
    expect(sink.lastError?.message || '').toMatch(/Error opening output file|exited/i)
    await new Promise((r) => setTimeout(r, 200))
    expect(spawns).toBe(1) // no restart loop against the same FLV
  })

  it('existing output path does not block a new unique record target from starting', async () => {
    const unique = recordTarget('emulator-record-20990101-000000.flv')
    const sink = new EncoderSink(cfg('record', unique), silent, {
      fileStartupGraceMs: 40,
      spawn: (_cmd, args) => {
        expect(args).toContain('-y')
        expect(args[args.length - 1]).toBe(unique)
        return fakeChild() // stays up
      },
    })
    await sink.start()
    expect(sink.isUp).toBe(true)
    await sink.stop()
  })

  it('rtmp mode still restarts after an unexpected exit', async () => {
    let spawns = 0
    const sink = new EncoderSink(cfg('rtmp', 'rtmp://a.rtmp.youtube.com/live2'), silent, {
      spawn: () => {
        spawns++
        // First process dies quickly; restart backoff starts at 1s.
        return fakeChild(spawns === 1 ? { code: 0, afterMs: 20 } : undefined)
      },
    })
    await sink.start()
    expect(sink.args().includes('-y')).toBe(false)
    await new Promise((r) => setTimeout(r, 1300))
    expect(spawns).toBeGreaterThanOrEqual(2)
    await sink.stop()
  })

  it('rtmp ffmpeg args force CBR floor without changing resolution, fps, gop, or audio', () => {
    const rtmpCfg = cfg('rtmp', 'rtmp://a.rtmp.youtube.com/live2/test-key')
    const args = new EncoderSink(rtmpCfg, silent).args()
    const rate = `${rtmpCfg.videoBitrateKbps}k`
    const gop = String(rtmpCfg.fps * 2)

    expect(args).toContain('-s')
    expect(args[args.indexOf('-s') + 1]).toBe(`${rtmpCfg.width}x${rtmpCfg.height}`)
    expect(args).toContain('-r')
    expect(args[args.indexOf('-r') + 1]).toBe(String(rtmpCfg.fps))
    expect(args).toContain('libx264')
    expect(args).toContain('-b:v')
    expect(args[args.indexOf('-b:v') + 1]).toBe(rate)
    expect(args[args.indexOf('-maxrate') + 1]).toBe(rate)
    expect(args[args.indexOf('-bufsize') + 1]).toBe(`${rtmpCfg.videoBitrateKbps * 2}k`)
    expect(args).toContain('-minrate')
    expect(args[args.indexOf('-minrate') + 1]).toBe(rate)
    expect(args).toContain('-x264-params')
    expect(args[args.indexOf('-x264-params') + 1]).toBe('nal-hrd=cbr')
    expect(args).toContain('-tune')
    expect(args[args.indexOf('-tune') + 1]).toBe('zerolatency')
    // -tune must sit on the libx264 video encoder path (after -c:v libx264).
    expect(args.indexOf('-tune')).toBeGreaterThan(args.indexOf('libx264'))
    expect(args[args.indexOf('-g') + 1]).toBe(gop)
    expect(args[args.indexOf('-keyint_min') + 1]).toBe(gop)
    expect(args).toContain('-c:a')
    expect(args[args.indexOf('-c:a') + 1]).toBe('aac')
    expect(args[args.indexOf('-b:a') + 1]).toBe('128k')
    expect(args).not.toContain('-y')
    expect(args).toContain('-loglevel')
    expect(args[args.indexOf('-loglevel') + 1]).toBe('warning')
    expect(args).toContain('-progress')
    expect(args[args.indexOf('-progress') + 1]).toBe('pipe:1')
    expect(rtmpCfg.videoBitrateKbps).toBe(2500)

    const recordArgs = new EncoderSink(
      cfg('record', recordTarget('cbr-check.flv')),
      silent,
    ).args()
    expect(recordArgs).not.toContain('-minrate')
    expect(recordArgs).not.toContain('-x264-params')
    expect(recordArgs).not.toContain('-progress')
    expect(recordArgs).not.toContain('-tune')
    expect(recordArgs).not.toContain('zerolatency')
    expect(recordArgs).toContain('-y')
  })

  it('parses structured -progress records across partial chunks and CRLF', () => {
    const parser = new FfmpegProgressParser()
    expect(parser.push('frame=12\nfps=29.97\nspeed=0.98x\nbitra', 1000)).toBeNull()
    const first = parser.push('te=2500.1kbits/s\rout_time_ms=400000\r\nprogress=continue\n', 1000)
    expect(first).toEqual({
      frame: 12,
      fps: 29.97,
      speed: 0.98,
      outTimeMs: 400,
      bitrateKbps: 2500.1,
      updatedAtMs: 1000,
    })

    // Second record arrives split; missing bitrate stays null.
    expect(parser.push('frame=30\nfps=30.0\nspeed=1.00x\nout_time_us=1000000\n', 2000)).toBeNull()
    const second = parser.push('progress=continue\n', 2000)
    expect(second).toEqual({
      frame: 30,
      fps: 30,
      speed: 1,
      outTimeMs: 1000,
      bitrateKbps: null,
      updatedAtMs: 2000,
    })
  })

  it('handles missing progress values and marks freshness unavailable/stale', () => {
    const parser = new FfmpegProgressParser()
    const sparse = parser.push(
      'frame=N/A\nfps=N/A\nspeed=N/A\nbitrate=N/A\nout_time=N/A\nprogress=continue\n',
      500,
    )
    expect(sparse).toEqual({
      frame: null,
      fps: null,
      speed: null,
      outTimeMs: null,
      bitrateKbps: null,
      updatedAtMs: 500,
    })
    expect(progressFreshness(null, 1000)).toBe('unavailable')
    expect(progressFreshness(sparse, 500)).toBe('ok')
    expect(progressFreshness(sparse, 500 + RTMP_PROGRESS_STALE_MS + 1)).toBe('stale')

    // Human stderr-style lines still parse via compatibility helper; URLs yield nothing.
    expect(parseFfmpegProgress(
      'frame= 300 fps= 29.8 q=23.0 size= 1024kB time=00:00:10.00 bitrate= 2500.0kbits/s speed=0.99x\n',
    )).toEqual({ fps: 29.8, speed: 0.99 })
    expect(parseFfmpegProgress(
      'Opening rtmp://a.rtmp.youtube.com/live2/secret-stream-key for output\n',
    )).toEqual({ fps: null, speed: null })
  })

  it('formats encoder diag with progress freshness and never retains secrets', () => {
    const ok = formatRtmpEncoderDiag({
      elapsedSec: 10,
      attempted: 300,
      accepted: 298,
      dropped: 2,
      backlogBytes: 4096,
      progress: 'ok',
      ffmpegFrame: 298,
      ffmpegFps: 29.5,
      ffmpegSpeed: 0.97,
      ffmpegOutTimeMs: 9933,
      ffmpegBitrateKbps: 2498.5,
    })
    expect(ok).toBe(
      'encoder diag: elapsed=10.0s attempted=300 accepted=298 dropped=2 acceptedFps=29.80 backlogBytes=4096 progress=ok ffmpegFrame=298 ffmpegFps=29.50 ffmpegSpeed=0.97x ffmpegOutTimeMs=9933 ffmpegBitrateKbps=2498.5',
    )
    expect(formatRtmpEncoderDiag({
      elapsedSec: 10,
      attempted: 0,
      accepted: 0,
      dropped: 0,
      backlogBytes: 0,
      progress: 'unavailable',
      ffmpegFrame: null,
      ffmpegFps: null,
      ffmpegSpeed: null,
      ffmpegOutTimeMs: null,
      ffmpegBitrateKbps: null,
    })).toContain('progress=unavailable')
    expect(ok).not.toMatch(/rtmp|secret|password|firebase|youtube\.com/i)
  })

  it('emits RTMP-only periodic encoder diag from stdout progress, never the stream key', async () => {
    const secret = 'diag-secret-stream-key'
    const logs: string[] = []
    // Keep PassThrough handles outside SpawnFn's ChildProcess return type (Readable | null).
    const progressOut = new PassThrough()
    const progressErr = new PassThrough()
    let spawnStdio: unknown = null
    const rtmpCfg = loadConfig({
      BROADCAST_MODE: 'rtmp',
      YOUTUBE_STREAM_KEY: secret,
      BROADCAST_RTMP_URL: 'rtmp://a.rtmp.youtube.com/live2',
      BROADCAST_WORK_DIR: testWorkDir,
    })
    expect(rtmpCfg.outputTarget).toContain(secret)
    expect(rtmpCfg.redact).toContain(secret)
    const sink = new EncoderSink(
      rtmpCfg,
      (m) => logs.push(m),
      {
        diagIntervalMs: 40,
        progressStaleMs: 10_000,
        spawn: (_cmd, _args, opts) => {
          spawnStdio = opts?.stdio
          return fakeChild(undefined, { stdout: progressOut, stderr: progressErr })
        },
      },
    )
    await sink.start()
    expect(spawnStdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(sink.args()).toContain('-progress')
    expect(sink.args()[sink.args().indexOf('-progress') + 1]).toBe('pipe:1')
    const frame = Buffer.alloc(1280 * 720 * 1.5, 1)
    expect(sink.write(frame).accepted).toBe(true)
    expect(sink.write(frame).accepted).toBe(true)
    // Structured progress on stdout (not human stderr stats).
    // write() through PassThrough (avoids Node stream emit overload → never under tsc).
    progressOut.write(Buffer.from(
      'frame=2\nfps=30.00\nspeed=1.00x\nout_time_us=66666\nbitrate=2500.0kbits/s\nprogress=continue\n',
    ))
    // Secrets on stderr must never appear in logs or diag.
    progressErr.write(Buffer.from(`Destination rtmp://a.rtmp.youtube.com/live2/${secret}\n`))
    await new Promise((r) => setTimeout(r, 90))
    const diag = logs.filter((l) => l.startsWith('encoder diag:'))
    expect(diag.length).toBeGreaterThanOrEqual(1)
    expect(diag[0]).toMatch(/elapsed=\d+\.\ds/)
    expect(diag[0]).toMatch(/attempted=2/)
    expect(diag[0]).toMatch(/accepted=2/)
    expect(diag[0]).toMatch(/dropped=0/)
    expect(diag[0]).toMatch(/acceptedFps=/)
    expect(diag[0]).toMatch(/backlogBytes=\d+/)
    expect(diag[0]).toMatch(/progress=ok/)
    expect(diag[0]).toMatch(/ffmpegFrame=2/)
    expect(diag[0]).toMatch(/ffmpegFps=30\.00/)
    expect(diag[0]).toMatch(/ffmpegSpeed=1\.00x/)
    expect(diag[0]).toMatch(/ffmpegOutTimeMs=66/)
    expect(diag[0]).toMatch(/ffmpegBitrateKbps=2500\.0/)
    expect(logs.join('\n')).not.toContain(secret)
    expect(logs.join('\n')).not.toMatch(/rtmp:\/\/a\.rtmp\.youtube\.com/)
    expect(logs.join('\n')).not.toMatch(/progress=continue/)
    expect(logs.join('\n')).not.toMatch(/Destination /)
    await sink.stop()

    const recordLogs: string[] = []
    let recordStdio: unknown = null
    const record = new EncoderSink(
      cfg('record', recordTarget('diag-record.flv')),
      (m) => recordLogs.push(m),
      {
        diagIntervalMs: 40,
        fileStartupGraceMs: 30,
        spawn: (_cmd, _args, opts) => {
          recordStdio = opts?.stdio
          return fakeChild()
        },
      },
    )
    await record.start()
    expect(recordStdio).toEqual(['pipe', 'ignore', 'pipe'])
    record.write(frame)
    await new Promise((r) => setTimeout(r, 90))
    expect(recordLogs.some((l) => l.startsWith('encoder diag:'))).toBe(false)
    await record.stop()
  }, 15_000)

  it('reports progress=unavailable then stale when stdout progress stops', async () => {
    const logs: string[] = []
    const progressOut = new PassThrough()
    let now = 1_000
    const timers: Array<{ due: number; cb: () => void }> = []
    const sink = new EncoderSink(
      cfg('rtmp', 'rtmp://a.rtmp.youtube.com/live2/stale-key'),
      (m) => logs.push(m),
      {
        diagIntervalMs: 50,
        progressStaleMs: 80,
        clock: {
          now: () => now,
          schedule: (cb, ms) => {
            const entry = { due: now + ms, cb }
            timers.push(entry)
            return () => {
              const i = timers.indexOf(entry)
              if (i >= 0) timers.splice(i, 1)
            }
          },
        },
        spawn: () => fakeChild(undefined, { stdout: progressOut, stderr: new PassThrough() }),
      },
    )
    await sink.start()
    // First tick: no progress yet.
    now = 1_050
    for (const t of [...timers]) {
      if (t.due <= now) {
        const i = timers.indexOf(t)
        if (i >= 0) timers.splice(i, 1)
        t.cb()
      }
    }
    expect(logs.some((l) => /progress=unavailable/.test(l))).toBe(true)

    progressOut.write(Buffer.from('frame=10\nfps=30\nspeed=1.0x\nout_time_ms=333333\nprogress=continue\n'))
    now = 1_100
    for (const t of [...timers]) {
      if (t.due <= now) {
        const i = timers.indexOf(t)
        if (i >= 0) timers.splice(i, 1)
        t.cb()
      }
    }
    expect(logs.some((l) => /progress=ok/.test(l))).toBe(true)

    // Advance past stale threshold without new progress.
    now = 1_200
    for (const t of [...timers]) {
      if (t.due <= now) {
        const i = timers.indexOf(t)
        if (i >= 0) timers.splice(i, 1)
        t.cb()
      }
    }
    expect(logs.some((l) => /progress=stale/.test(l))).toBe(true)
    expect(logs.join('\n')).not.toContain('stale-key')
    await sink.stop()
  }, 15_000)
})

describe('compositor', () => {
  const slate = Buffer.from('slate')

  it('airs the source, then returns to the slate and resolves ended', async () => {
    const c = new Compositor(30, new NullSink(), slate)
    const frame = Buffer.from('item')
    const done = c.play(new StillSource(frame, 2), new AbortController().signal)
    expect(c.produceFrame()).toBe(frame)
    expect(c.produceFrame()).toBe(frame)
    expect(c.produceFrame()).toBe(slate)
    await expect(done).resolves.toBe('ended')
    expect(c.onAir).toBe(false)
  })

  it('takes an item off air immediately on abort and stops its source', async () => {
    const c = new Compositor(30, new NullSink(), slate)
    let stopped = false
    const source: FrameSource = { error: null, nextFrame: () => Buffer.from('v'), stop: () => { stopped = true } }
    const ac = new AbortController()
    const done = c.play(source, ac.signal)
    c.produceFrame()
    ac.abort('skipped')
    await expect(done).resolves.toBe('aborted')
    expect(stopped).toBe(true)
    expect(c.produceFrame()).toBe(slate)
  })

  it('keeps emitting frames at the configured rate', async () => {
    const sink = new NullSink()
    const c = new Compositor(50, sink, slate)
    c.start()
    await new Promise((r) => setTimeout(r, 400))
    c.stop()
    // ~20 expected at 50fps; loose bounds so slow CI runners do not flake
    expect(sink.frames).toBeGreaterThanOrEqual(10)
    expect(sink.frames).toBeLessThanOrEqual(30)
  })

  function fakeClock() {
    let now = 0
    const timers: Array<{ due: number; cb: () => void }> = []
    return {
      get now() { return now },
      set now(v: number) { now = v },
      timers,
      clock: {
        now: () => now,
        schedule: (cb: () => void, ms: number) => {
          const entry = { due: now + ms, cb }
          timers.push(entry)
          return () => {
            const idx = timers.indexOf(entry)
            if (idx >= 0) timers.splice(idx, 1)
          }
        },
      },
      fireDue() {
        for (const t of [...timers]) {
          if (t.due <= now) {
            const idx = timers.indexOf(t)
            if (idx >= 0) timers.splice(idx, 1)
            t.cb()
          }
        }
      },
      /** Advance to the next timer due time (if any) and fire all due callbacks. */
      stepNext() {
        if (!timers.length) return false
        now = Math.min(...timers.map((t) => t.due))
        this.fireDue()
        return true
      },
    }
  }

  it('realtime pacing emits at most one frame per wake after delayed scheduler wakes', () => {
    const fx = fakeClock()
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const frames = [Buffer.from('a'), Buffer.from('b'), Buffer.from('c'), Buffer.from('d')]
    let i = 0
    const source: FrameSource = {
      error: null,
      nextFrame: () => (i < frames.length ? frames[i++]! : null),
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()

    // Ordinary timer lateness: first deadline is 100ms; fire 12ms late.
    fx.now = 112
    fx.fireDue()
    expect(writes).toEqual([frames[0]])

    // Large delayed wake: catch-up would burst; realtime must emit exactly one.
    fx.now = 112 + 500
    fx.fireDue()
    expect(writes).toEqual([frames[0], frames[1]])
    // Still behind absolute deadlines → yield with delay 0 (no timeline rebase).
    expect(fx.timers.length).toBe(1)
    expect(fx.timers[0]!.due - fx.now).toBe(0)

    fx.stepNext()
    expect(writes).toEqual([frames[0], frames[1], frames[2]])
    fx.stepNext()
    expect(writes).toEqual([frames[0], frames[1], frames[2], frames[3]])
    fx.stepNext()
    return expect(done).resolves.toBe('ended')
  })

  it('realtime pacing keeps fractional absolute frame deadlines (no rebase)', () => {
    const fx = fakeClock()
    let writes = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: () => {
        writes++
        return { accepted: true, generation: 1 }
      },
    }
    // 30 fps → frameMs = 1000/30 = 33.333...
    const c = new Compositor(30, sink, slate, { pacing: 'realtime', clock: fx.clock })
    c.start()
    expect(fx.timers.length).toBe(1)
    expect(fx.timers[0]!.due).toBeCloseTo(1000 / 30, 8)

    fx.now = 1000 / 30
    fx.fireDue()
    expect(writes).toBe(1)
    // Next absolute deadline is 2 * frameMs from fixed t0 — not "now + frameMs" after rebase.
    expect(fx.timers[0]!.due).toBeCloseTo(2 * (1000 / 30), 8)
  })

  it('realtime pacing waits on encoder headroom without consuming source frames', () => {
    const fx = fakeClock()
    let headroom = false
    let nextCalls = 0
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => headroom,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const frames = [Buffer.from('a'), Buffer.from('b')]
    let i = 0
    const source: FrameSource = {
      error: null,
      nextFrame: () => {
        nextCalls++
        return i < frames.length ? frames[i++]! : null
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()

    fx.now = 100
    fx.fireDue()
    expect(nextCalls).toBe(0)
    expect(writes).toEqual([])
    expect(fx.timers[0]!.due - fx.now).toBe(RTMP_HEADROOM_WAIT_MS)

    fx.now = fx.timers[0]!.due
    fx.fireDue()
    expect(nextCalls).toBe(0)

    headroom = true
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    expect(nextCalls).toBe(1)
    expect(writes).toEqual([frames[0]])

    fx.stepNext()
    expect(writes).toEqual([frames[0], frames[1]])
    fx.stepNext()
    return expect(done).resolves.toBe('ended')
  })

  it('realtime pacing fails delivery when encoder generation dies while waiting for headroom', async () => {
    const fx = fakeClock()
    let healthy = true
    let gen = 1
    let allowHeadroom = true
    const sink: FrameSink = {
      get isUp() { return healthy },
      get generation() { return gen },
      generationHealthy: (g) => healthy && g === gen,
      hasEncodeHeadroom: () => allowHeadroom,
      write: () => {
        if (!healthy) return { accepted: false, generation: null, reason: 'down' }
        return { accepted: true, generation: gen }
      },
    }
    const frames = [Buffer.from('a'), Buffer.from('b'), Buffer.from('c')]
    let i = 0
    const source: FrameSource = {
      error: null,
      nextFrame: () => (i < frames.length ? frames[i++]! : null),
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    expect(c.deliveryReport().accepted).toBe(1)

    allowHeadroom = false
    fx.now = 200
    fx.fireDue()
    expect(fx.timers[0]!.due - fx.now).toBe(RTMP_HEADROOM_WAIT_MS)

    // Generation lost while waiting — must not keep deferring; fail via existing path.
    healthy = false
    gen = 2
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    await expect(done).resolves.toBe('undelivered')
    expect(c.deliveryReport().status).toBe('unproven')
    expect(i).toBe(1) // second source frame was never consumed
  })

  it('realtime pacing defers brief headroom denial without failing before stall timeout', () => {
    const fx = fakeClock()
    let nextCalls = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => false,
      write: () => ({ accepted: true, generation: 1 }),
    }
    const source: FrameSource = {
      error: null,
      nextFrame: () => {
        nextCalls++
        return Buffer.from('x')
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    void c.play(source, new AbortController().signal)
    c.start()
    // Well under RTMP_HEADROOM_STALL_MS: only positive headroom waits, never consume.
    for (let n = 0; n < 12; n++) {
      fx.now = 100 + n * RTMP_HEADROOM_WAIT_MS
      fx.fireDue()
    }
    expect(nextCalls).toBe(0)
    expect(fx.timers.length).toBe(1)
    expect(fx.timers[0]!.due - fx.now).toBe(RTMP_HEADROOM_WAIT_MS)
    c.stop()
  })

  it('realtime pacing recovers temporary decoder underrun without failure', async () => {
    const fx = fakeClock()
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const a = Buffer.from('a')
    const b = Buffer.from('b')
    let queue: Buffer[] = [a]
    let ended = false
    const source: FrameSource = {
      error: null,
      hasDecodableFrame: () => queue.length > 0 || ended,
      nextFrame: () => {
        if (queue.length) return queue.shift()!
        if (ended) return null
        return a
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    expect(writes).toEqual([a])

    // Starve for ~1s (< RTMP_DECODER_STALL_MS), then resume.
    fx.now = 200
    fx.fireDue()
    expect(fx.timers[0]!.due - fx.now).toBe(RTMP_UNDERRUN_WAIT_MS)
    for (let n = 0; n < 250; n++) {
      fx.now = fx.timers[0]!.due
      fx.fireDue()
    }
    expect(writes).toEqual([a])
    expect(c.onAir).toBe(true)

    queue.push(b)
    ended = true
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    expect(writes).toEqual([a, b])
    fx.stepNext()
    await expect(done).resolves.toBe('ended')
    expect(c.deliveryReport()).toMatchObject({ produced: 2, accepted: 2, status: 'proven' })
    c.stop()
  })

  it('realtime pacing fails zombie decoder after stall and resumes holding slate', async () => {
    const fx = fakeClock()
    const writes: Buffer[] = []
    let stopped = false
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: (frame) => {
        writes.push(Buffer.from(frame))
        return { accepted: true, generation: 1 }
      },
    }
    const first = Buffer.from('first')
    let queue: Buffer[] = [first]
    const source: FrameSource = {
      error: null,
      hasDecodableFrame: () => queue.length > 0,
      nextFrame: () => (queue.length ? queue.shift()! : first),
      stop: () => { stopped = true },
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    expect(writes).toEqual([first])

    fx.now = 200
    fx.fireDue()
    // Advance continuous starvation past decoder stall.
    fx.now = 200 + RTMP_DECODER_STALL_MS
    fx.fireDue()
    await expect(done).resolves.toBe('undelivered')
    expect(stopped).toBe(true)
    expect(c.deliveryReport().status).toBe('unproven')
    expect(c.deliveryReport().reason).toMatch(/decoder stalled/i)
    expect(c.onAir).toBe(false)

    // Holding slate resumes on subsequent absolute slots.
    const before = writes.length
    fx.stepNext()
    expect(writes.length).toBeGreaterThan(before)
    expect(writes[writes.length - 1]!.equals(slate)).toBe(true)
    c.stop()
  })

  it('realtime pacing recovers temporary headroom denial without failure', async () => {
    const fx = fakeClock()
    let headroom = false
    let nextCalls = 0
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => headroom,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const frames = [Buffer.from('a'), Buffer.from('b')]
    let i = 0
    const source: FrameSource = {
      error: null,
      nextFrame: () => {
        nextCalls++
        return i < frames.length ? frames[i++]! : null
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    // Starve headroom for ~1s (< RTMP_HEADROOM_STALL_MS).
    for (let n = 0; n < 250; n++) {
      fx.now = fx.timers[0]!.due
      fx.fireDue()
    }
    expect(nextCalls).toBe(0)
    expect(c.onAir).toBe(true)

    headroom = true
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    expect(writes).toEqual([frames[0]])
    fx.stepNext()
    expect(writes).toEqual([frames[0], frames[1]])
    fx.stepNext()
    await expect(done).resolves.toBe('ended')
    expect(c.deliveryReport().status).toBe('proven')
    c.stop()
  })

  it('realtime pacing fails active item on headroom stall without consuming another source frame', async () => {
    const fx = fakeClock()
    let nextCalls = 0
    let stopped = false
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => false,
      write: (frame) => {
        writes.push(Buffer.from(frame))
        // Permanent BP: even slate attempts are rejected (mirrors full stdin).
        return { accepted: false, generation: 1, reason: 'backpressure' }
      },
    }
    const source: FrameSource = {
      error: null,
      nextFrame: () => {
        nextCalls++
        return Buffer.from('x')
      },
      stop: () => { stopped = true },
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    fx.now = 100 + RTMP_HEADROOM_STALL_MS
    fx.fireDue()
    await expect(done).resolves.toBe('undelivered')
    expect(nextCalls).toBe(0)
    expect(stopped).toBe(true)
    expect(c.deliveryReport().status).toBe('unproven')
    expect(c.deliveryReport().reason).toMatch(/headroom stalled/i)
    expect(c.deliveryReport().produced).toBe(0)
    c.stop()
  })

  it('realtime pacing requests encoder recovery on idle headroom stall timeout', () => {
    const fx = fakeClock()
    let restarts = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => false,
      requestRestart: () => { restarts++ },
      write: () => ({ accepted: true, generation: 1 }),
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    c.start()
    fx.now = 100
    fx.fireDue()
    expect(restarts).toBe(0)
    fx.now = 100 + RTMP_HEADROOM_STALL_MS
    fx.fireDue()
    expect(restarts).toBe(1)
    c.stop()
  })

  it('realtime pacing aborts cleanly during decoder or headroom waits', async () => {
    const fx = fakeClock()
    let stopped = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => false,
      write: () => ({ accepted: true, generation: 1 }),
    }
    const source: FrameSource = {
      error: null,
      hasDecodableFrame: () => false,
      nextFrame: () => Buffer.from('pad'),
      stop: () => { stopped++ },
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const ac = new AbortController()
    const done = c.play(source, ac.signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    ac.abort('skipped')
    await expect(done).resolves.toBe('aborted')
    expect(stopped).toBe(1)
    c.stop()
    expect(fx.timers.length).toBe(0)
  })

  it('realtime pacing resets stall timers between submissions', async () => {
    const fx = fakeClock()
    let headroom = false
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => headroom,
      write: () => ({ accepted: true, generation: 1 }),
    }
    const mkSource = (): FrameSource => {
      let i = 0
      const frames = [Buffer.from('a'), Buffer.from('b')]
      return {
        error: null,
        nextFrame: () => (i < frames.length ? frames[i++]! : null),
        stop: () => undefined,
      }
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    c.start()

    // First item waits near the stall threshold, then is aborted.
    const ac1 = new AbortController()
    const d1 = c.play(mkSource(), ac1.signal)
    fx.now = 100
    fx.fireDue()
    fx.now = 100 + RTMP_HEADROOM_STALL_MS - 50
    fx.fireDue()
    ac1.abort()
    await expect(d1).resolves.toBe('aborted')

    // New submission must not immediately fail from inherited wait time.
    headroom = true
    const d2 = c.play(mkSource(), new AbortController().signal)
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    while (c.onAir && fx.timers.length) {
      fx.stepNext()
    }
    await expect(d2).resolves.toBe('ended')
    expect(c.deliveryReport().status).toBe('proven')
    c.stop()
  })

  it('catch-up pacing ignores decoder stall timeout (record unchanged)', () => {
    const fx = fakeClock()
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const hold = Buffer.from('hold')
    const source: FrameSource = {
      error: null,
      hasDecodableFrame: () => false,
      nextFrame: () => hold,
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'catch-up', clock: fx.clock })
    void c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    fx.now = 100 + RTMP_DECODER_STALL_MS + 500
    fx.fireDue()
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.every((w) => w.equals(hold))).toBe(true)
    expect(c.onAir).toBe(true)
    c.stop()
  })

  it('realtime pacing waits for decoded video frames instead of encoding underrun pads', async () => {
    const fx = fakeClock()
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const a = Buffer.from('a')
    const b = Buffer.from('b')
    const cFrame = Buffer.from('c')
    let queue: Buffer[] = [a]
    let ended = false
    let nextCalls = 0
    const source: FrameSource = {
      error: null,
      hasDecodableFrame: () => queue.length > 0 || ended,
      nextFrame: () => {
        nextCalls++
        if (queue.length) return queue.shift()!
        if (ended) return null
        return a // would-be underrun hold — must not be reached under realtime deferral
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()

    fx.now = 100
    fx.fireDue()
    expect(writes).toEqual([a])
    expect(nextCalls).toBe(1)

    // Behind schedule but decoder empty → defer; do not encode pad or advance media sent.
    fx.now = 500
    fx.fireDue()
    expect(writes).toEqual([a])
    expect(nextCalls).toBe(1)
    expect(fx.timers[0]!.due - fx.now).toBe(RTMP_UNDERRUN_WAIT_MS)

    // Still empty after another wait tick.
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    expect(writes).toEqual([a])
    expect(nextCalls).toBe(1)

    // Frames arrive; catch-up emits each once, in order, no pads.
    queue.push(b, cFrame)
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    expect(writes).toEqual([a, b])
    fx.stepNext()
    expect(writes).toEqual([a, b, cFrame])

    ended = true
    fx.stepNext()
    await expect(done).resolves.toBe('ended')
    expect(c.deliveryReport()).toMatchObject({ produced: 3, accepted: 3, status: 'proven' })
    expect(writes.slice(0, 3)).toEqual([a, b, cFrame])
    expect(nextCalls).toBe(4) // 3 frames + EOF null
    c.stop()
  })

  it('realtime pacing ends cleanly when decoder hits EOF while awaiting a frame', async () => {
    const fx = fakeClock()
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const only = Buffer.from('only')
    let queue: Buffer[] = [only]
    let ended = false
    const source: FrameSource = {
      error: null,
      hasDecodableFrame: () => queue.length > 0 || ended,
      nextFrame: () => {
        if (queue.length) return queue.shift()!
        if (ended) return null
        return only
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    expect(writes).toEqual([only])

    fx.now = 200
    fx.fireDue()
    expect(fx.timers[0]!.due - fx.now).toBe(RTMP_UNDERRUN_WAIT_MS)

    ended = true
    fx.now = fx.timers[0]!.due
    fx.fireDue()
    await expect(done).resolves.toBe('ended')
    expect(c.deliveryReport()).toMatchObject({ produced: 1, accepted: 1, status: 'proven' })
    expect(writes.filter((w) => w.equals(only))).toHaveLength(1)
  })

  it('catch-up pacing still emits underrun holds (record behaviour unchanged)', () => {
    const fx = fakeClock()
    const writes: Buffer[] = []
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: (frame) => {
        writes.push(frame)
        return { accepted: true, generation: 1 }
      },
    }
    const hold = Buffer.from('hold')
    let calls = 0
    const source: FrameSource = {
      error: null,
      // Advertise underrun so realtime would wait; catch-up must ignore and emit.
      hasDecodableFrame: () => false,
      nextFrame: () => {
        calls++
        return hold
      },
      stop: () => undefined,
    }
    const c = new Compositor(10, sink, slate, { pacing: 'catch-up', clock: fx.clock })
    void c.play(source, new AbortController().signal)
    c.start()
    fx.now = 100
    fx.fireDue()
    expect(calls).toBeGreaterThanOrEqual(1)
    expect(writes[0]).toEqual(hold)
    c.stop()
  })

  it('realtime pacing stops scheduling after cancellation', () => {
    const fx = fakeClock()
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: () => ({ accepted: true, generation: 1 }),
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    c.start()
    expect(fx.timers.length).toBe(1)
    c.stop()
    expect(fx.timers.length).toBe(0)
    fx.now = 1000
    fx.fireDue()
    expect(fx.timers.length).toBe(0)
  })

  it('realtime pacing recovers ordinary timer lateness without permanent timeline stretch', () => {
    const fx = fakeClock()
    let writes = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: () => {
        writes++
        return { accepted: true, generation: 1 }
      },
    }
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    c.start()
    // Fire each of the first 5 frames 15ms late (ordinary Windows-like lateness).
    for (let n = 1; n <= 5; n++) {
      fx.now = n * 100 + 15
      fx.fireDue()
      // Drain yielded catch-up wakes at delay 0 without advancing the ideal epoch.
      while (fx.timers.some((t) => t.due <= fx.now)) fx.fireDue()
    }
    expect(writes).toBe(5)
    // Next absolute deadline remains on the fixed epoch (6*100), not stretched by 5*15ms.
    expect(fx.timers[0]!.due).toBe(600)
  })

  it('realtime pacing preserves still frame count under a clock stall and catches up', async () => {
    const fx = fakeClock()
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: () => ({ accepted: true, generation: 1 }),
    }
    const hold = 5
    const c = new Compositor(10, sink, slate, { pacing: 'realtime', clock: fx.clock })
    const done = c.play(new StillSource(Buffer.from('card'), hold), new AbortController().signal)
    c.start()
    let ticks = 0
    while (ticks < 40 && fx.timers.length) {
      fx.now = fx.timers[0]!.due
      if (ticks === 2) fx.now += 250
      fx.fireDue()
      ticks++
      // Item finished: stop before slate ticks inflate wall time.
      if (c.deliveryReport().produced >= hold && !c.onAir) break
    }
    await expect(done).resolves.toBe('ended')
    expect(c.deliveryReport()).toMatchObject({ produced: hold, accepted: hold, status: 'proven' })
    c.stop()
  })

  it('catch-up pacing still bursts multiple frames after a stall (record default)', () => {
    const fx = fakeClock()
    let writes = 0
    const sink: FrameSink = {
      isUp: true,
      generation: 1,
      generationHealthy: () => true,
      hasEncodeHeadroom: () => true,
      write: () => {
        writes++
        return { accepted: true, generation: 1 }
      },
    }
    const c = new Compositor(10, sink, slate, {
      pacing: 'catch-up',
      clock: fx.clock,
    })
    c.start()
    fx.now = 100
    fx.fireDue()
    expect(writes).toBe(1)
    writes = 0
    // 400ms stall at 10fps → behind ≈ 4 → one tick emits 4 frames.
    fx.now = 500
    fx.fireDue()
    expect(writes).toBeGreaterThanOrEqual(3)
  })
})

describe('frame splitter', () => {
  it('reassembles frames across arbitrary chunk boundaries', () => {
    const s = new FrameSplitter(4)
    expect(s.push(Buffer.from('ab'))).toEqual([])
    const frames = s.push(Buffer.from('cdefghij'))
    expect(frames.map(String)).toEqual(['abcd', 'efgh'])
    expect(s.push(Buffer.from('kl')).map(String)).toEqual(['ijkl'])
  })
})

describe('config', () => {
  it('defaults to dry-run and requires a stream key for rtmp', () => {
    expect(loadConfig({}).mode).toBe('dry-run')
    expect(() => loadConfig({ BROADCAST_MODE: 'rtmp' })).toThrow(/YOUTUBE_STREAM_KEY/)
    expect(() => loadConfig({ BROADCAST_MODE: 'live' })).toThrow(/Unknown/)
  })

  it('keeps the stream key out of logs', () => {
    const cfg = loadConfig({ BROADCAST_MODE: 'rtmp', YOUTUBE_STREAM_KEY: 'abcd-1234' })
    expect(cfg.outputTarget).toBe('rtmp://a.rtmp.youtube.com/live2/abcd-1234')
    expect(redactSecrets(`failed to connect ${cfg.outputTarget}`, cfg.redact)).not.toContain('abcd-1234')
  })

  it('accepts obs mode without an output target and without YouTube env', () => {
    const cfg = loadConfig({ BROADCAST_MODE: 'obs', OBS_WEBSOCKET_PASSWORD: 'pw' })
    expect(cfg.mode).toBe('obs')
    expect(cfg.outputTarget).toBeNull()
    expect(cfg.obs?.websocketUrl).toBe('ws://127.0.0.1:4455')
    expect(gateObsCompletion('obs', true)).toBeNull()
  })
})

describe('broadcast worker secret redaction gaps', () => {
  const streamKey = 'yt-secret-key-aabb'
  const obsPassword = 'obs-ws-secret-zz'

  it('secretsFromEnv collects OBS password and YouTube stream key before loadConfig', () => {
    expect(secretsFromEnv({
      YOUTUBE_STREAM_KEY: streamKey,
      OBS_WEBSOCKET_PASSWORD: obsPassword,
    })).toEqual([streamKey, obsPassword])
    expect(secretsFromEnv({})).toEqual([])
  })

  it('redacts secret-containing fatal and shutdown-style messages via env secrets', () => {
    const secrets = secretsFromEnv({
      YOUTUBE_STREAM_KEY: streamKey,
      OBS_WEBSOCKET_PASSWORD: obsPassword,
    })
    const fatal = redactSecrets(
      `fatal: OBS auth failed with password ${obsPassword} toward rtmp://a.rtmp.youtube.com/live2/${streamKey}`,
      secrets,
    )
    const stopping = redactSecrets(
      `stopping: lease lost (encoder died: key=${streamKey} pw=${obsPassword})`,
      secrets,
    )
    expect(fatal).not.toContain(streamKey)
    expect(fatal).not.toContain(obsPassword)
    expect(fatal).toContain('***')
    expect(stopping).not.toContain(streamKey)
    expect(stopping).not.toContain(obsPassword)
  })

  it('redacts secrets in early startup failures that happen before loadConfig', () => {
    // Simulate loadConfig throwing with a message that accidentally embeds env secrets
    // (e.g. validation echoing an env value) — env-derived list must still scrub them.
    const secrets = secretsFromEnv({
      YOUTUBE_STREAM_KEY: streamKey,
      OBS_WEBSOCKET_PASSWORD: obsPassword,
    })
    const early = redactSecrets(
      `Unknown BROADCAST_MODE=obs leaked=${obsPassword} key=${streamKey}`,
      secrets,
    )
    expect(early).not.toContain(streamKey)
    expect(early).not.toContain(obsPassword)
  })

  it('worker stop/fatal paths no longer call redactSecrets with an empty list', () => {
    const src = readFileSync(resolve(process.cwd(), 'workers/broadcast-worker.ts'), 'utf8')
    expect(src).toContain('secretsFromEnv')
    expect(src).toContain('safeLog')
    expect(src).not.toMatch(/redactSecrets\([^)]*,\s*\[\]\s*\)/)
  })

  it('RTMP worker enables realtime compositor pacing; record keeps catch-up', () => {
    const src = readFileSync(resolve(process.cwd(), 'workers/broadcast-worker.ts'), 'utf8')
    expect(src).toMatch(/pacing:\s*cfg\.mode\s*===\s*['"]rtmp['"]\s*\?\s*['"]realtime['"]\s*:\s*['"]catch-up['"]/)
  })
})
