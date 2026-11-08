import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { layoutText, measureEm, normalizeText, textBlockHeight, wrapText } from '../workers/broadcast/text-layout'
import { planFinish, planRecovery, retryDelayMs, type FinishInput } from '../workers/broadcast/transitions'
import { Compositor, EncoderSink, NullSink, isRtmpOutputTarget, type SpawnFn } from '../workers/broadcast/output'
import { FrameSplitter, StillSource, type FrameSource } from '../workers/broadcast/frames'
import { loadConfig, redactSecrets, type WorkerConfig } from '../workers/broadcast/config'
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

  function fakeChild(exit?: { code: number | null; afterMs: number; stderr?: string }) {
    const stdin = new PassThrough()
    const stderr = new PassThrough()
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
    child.stdin = stdin
    child.stdout = new PassThrough()
    child.stderr = stderr
    Object.defineProperty(child, 'exitCode', { get: () => state.exitCode })
    Object.defineProperty(child, 'killed', { get: () => state.killed })
    child.kill = () => {
      state.killed = true
      close(1)
      return true
    }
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
        BROADCAST_WORK_DIR: 'D:\\tmp\\wb-work',
      })
    }
    return loadConfig({
      BROADCAST_MODE: 'rtmp',
      YOUTUBE_STREAM_KEY: 'test-key',
      BROADCAST_RTMP_URL: 'rtmp://a.rtmp.youtube.com/live2',
      BROADCAST_WORK_DIR: 'D:\\tmp\\wb-work',
    })
  }

  it('detects rtmp vs file targets', () => {
    expect(isRtmpOutputTarget('rtmp://a.rtmp.youtube.com/live2/key')).toBe(true)
    expect(isRtmpOutputTarget('rtmps://example/live/key')).toBe(true)
    expect(isRtmpOutputTarget('D:\\PROJECTS\\writtenboard\\workers\\.work\\emulator-record.flv')).toBe(false)
  })

  it('file-open failure is detected and does not report a healthy encoder', async () => {
    const existing = 'D:\\PROJECTS\\writtenboard\\workers\\.work\\emulator-record.flv'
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
    const unique = 'D:\\PROJECTS\\writtenboard\\workers\\.work\\emulator-record-20990101-000000.flv'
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
