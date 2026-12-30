/**
 * Plays one claimed item: downloads/renders it, puts it on air, and watches
 * Firestore live so a revoke, reject, skip or UGC pause takes it off air
 * immediately instead of after it finishes.
 */
import { createWriteStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'
import type { Firestore } from 'firebase-admin/firestore'
import type { WorkerConfig } from './config'
import type { Compositor, DeliveryReport, PlayResult } from './output'
import type { ClaimedItem } from './queue'
import type { PlayOutcome } from './transitions'
import type { ObsPresenter } from './obs/presenter'
import {
  StillSource,
  VideoSource,
  VIDEO_DEMUXERS,
  renderImageFrame,
  renderTextFrame,
  type FrameSource,
} from './frames'

type Bucket = { file(path: string): { createReadStream(): NodeJS.ReadableStream } }

export interface PlayerDeps {
  cfg: WorkerConfig
  db: Firestore
  bucket: () => Bucket
  compositor: Compositor
  log: (msg: string) => void
  onAir: (item: ClaimedItem) => Promise<void>
  /**
   * Record mode only: when false, playItem refuses `completed` / played_record.
   * RTMP and dry-run leave this unset.
   */
  recordingOk?: () => boolean
  recordingError?: () => string | null
  /**
   * Optional source factory. Production renders via ffmpeg.
   * Tests supply a StillSource so delivery rules run without ffmpeg or a real RTMP endpoint.
   */
  createSource?: (item: ClaimedItem, signal: AbortSignal) => Promise<FrameSource>
}

export interface ObsPlayerDeps {
  cfg: WorkerConfig
  db: Firestore
  bucket: () => Bucket
  presenter: ObsPresenter
  log: (msg: string) => void
  onAir: (item: ClaimedItem) => Promise<void>
  /** When false, playItemObs refuses `completed` / played_obs. */
  obsOk?: () => boolean
  obsError?: () => string | null
}

export const EMPTY_FRAME = Buffer.alloc(0)

/**
 * Record mode must not report completed unless frames are landing in the encoder.
 * Returns a failed outcome, or null when completion is allowed.
 */
export function gateRecordCompletion(
  mode: string,
  recordingOk: boolean | undefined,
  recordingError?: string | null,
): { outcome: 'failed'; error: string } | null {
  if (mode !== 'record') return null
  if (recordingOk === undefined || recordingOk) return null
  return {
    outcome: 'failed',
    error: (recordingError || 'Recording encoder is not available').slice(0, 500),
  }
}

/**
 * RTMP must not claim a queue item while the encoder is down, recovering, or not
 * yet claim-ready (accepted holding frames + advancing progress). Claiming would
 * burn an attempt on frames that cannot be delivered.
 * `encoderReady === null` means this mode has no encoder gate (dry-run / obs).
 * Pass EncoderSink.readyForClaims for RTMP (not merely isUp).
 * Record mode stops the worker instead of waiting, so it is not blocked here.
 */
export function claimBlockedByEncoder(mode: string, encoderReady: boolean | null): boolean {
  return mode === 'rtmp' && encoderReady === false
}

/**
 * Local delivery evidence, for rtmp and record:
 * every item frame was accepted by one encoder generation that was still
 * healthy when this gate ran. That is ffmpeg stdin acceptance. It is not an
 * acknowledgement from YouTube or from a viewer.
 * Dry-run has no encoder: an ended play stays completed. An undelivered play
 * still fails so a rejecting sink cannot be stored as broadcast_dry_run.
 * Obs does not use the compositor; a normal ended result is left to gateObsCompletion.
 */
export function formatLocalDeliveryError(mode: string, delivery: DeliveryReport, fallback?: string): string {
  const prefix = mode === 'record' ? 'Recording delivery unproven' : 'RTMP local delivery unproven'
  const detail = fallback || delivery.reason || 'the encoder did not accept every frame on one generation'
  return `${prefix}: ${detail} (${delivery.accepted}/${delivery.produced} item frames accepted by one encoder generation)`.slice(0, 500)
}

export function gateLocalDelivery(
  mode: string,
  playResult: PlayResult,
  delivery: DeliveryReport,
): { outcome: 'failed'; error: string } | null {
  if (playResult === 'aborted') return null
  if (mode === 'dry-run' || mode === 'obs') {
    if (playResult === 'undelivered') {
      return { outcome: 'failed', error: (delivery.reason || 'playback delivery was not proven').slice(0, 500) }
    }
    return null
  }
  if (playResult === 'ended' && delivery.status === 'proven') return null
  return { outcome: 'failed', error: formatLocalDeliveryError(mode, delivery) }
}

/**
 * Second check immediately before the Firestore write. Catches an encoder
 * generation that died after playItem decided the item had ended.
 * Dry-run and obs are unchanged.
 */
export function demoteUnprovenCompletion(
  mode: string,
  outcome: PlayOutcome,
  delivery: DeliveryReport,
  generationHealthy: boolean,
): { outcome: 'failed'; error: string } | null {
  if (outcome !== 'completed') return null
  if (mode !== 'rtmp' && mode !== 'record') return null
  if (delivery.status === 'proven' && generationHealthy) return null
  const fallback = delivery.status === 'proven'
    ? 'encoder generation was not healthy before the result was saved'
    : undefined
  return { outcome: 'failed', error: formatLocalDeliveryError(mode, delivery, fallback) }
}

/**
 * OBS mode must not report completed / played_obs unless the presenter is still healthy.
 * Scene-switch ack alone is not enough — caller also requires present() completed.
 */
export function gateObsCompletion(
  mode: string,
  obsOk: boolean | undefined,
  obsError?: string | null,
): { outcome: 'failed'; error: string } | null {
  if (mode !== 'obs') return null
  if (obsOk === undefined || obsOk) return null
  return {
    outcome: 'failed',
    error: (obsError || 'OBS presenter is not available').slice(0, 500),
  }
}

/**
 * Subscribes to the queue entry, submission and settings; aborts with the matching outcome.
 * A listener error fails closed: playback is interrupted so it cannot complete once
 * revocation and skip are no longer visible. Callbacks after unsubscribe are ignored,
 * including a late snapshot or error from a listener that already failed.
 */
export function watchItem(db: Firestore, item: ClaimedItem, baselineSkipToken: unknown, abort: (o: PlayOutcome) => void, log: (m: string) => void) {
  let closed = false
  const onError = (what: string) => (err: unknown) => {
    if (closed) return
    const message = err instanceof Error ? err.message : String(err)
    log(`watch ${what} failed for ${item.id}: ${message}`)
    abort('interrupted')
  }
  const unsubs = [
    db.collection('broadcast_queue').doc(item.id).onSnapshot((snap) => {
      if (closed) return
      const d = snap.data()
      if (!snap.exists || d?.status !== 'playing' || d?.claimId !== item.claimId) abort('cancelled')
    }, onError('queue')),
    db.collection('submissions').doc(item.submissionId).onSnapshot((snap) => {
      if (closed) return
      if (!snap.exists || snap.data()?.status !== 'approved') abort('cancelled')
    }, onError('submission')),
    db.collection('system').doc('settings').onSnapshot((snap) => {
      if (closed) return
      const d = snap.data() || {}
      if (d.skipToken && d.skipToken !== baselineSkipToken) abort('skipped')
      else if (d.ugcPaused === true) abort('interrupted')
    }, onError('settings')),
  ]
  return () => {
    closed = true
    for (const unsub of unsubs) unsub()
  }
}

async function download(deps: PlayerDeps, storagePath: string, signal: AbortSignal) {
  const dest = path.join(deps.cfg.workDir, `item-${randomUUID()}.bin`)
  try {
    await pipeline(deps.bucket().file(storagePath).createReadStream(), createWriteStream(dest), { signal })
  } catch (err) {
    await fs.rm(dest, { force: true }).catch(() => undefined)
    throw err
  }
  return dest
}

async function buildSource(deps: PlayerDeps, item: ClaimedItem, files: string[], signal: AbortSignal): Promise<FrameSource> {
  const { cfg } = deps
  const holdFrames = Math.round((cfg.holdMs / 1000) * cfg.fps)
  const dryRun = cfg.mode === 'dry-run'

  if (item.type === 'text') {
    if (!item.contentText) throw new Error('Text item has no content')
    if (dryRun) return new StillSource(EMPTY_FRAME, holdFrames)
    return new StillSource(await renderTextFrame(cfg, item.contentText, item.displayName, signal), holdFrames)
  }

  if (!item.storagePath) throw new Error('Media item has no storagePath (media may have been purged)')
  if (!item.mimeType) throw new Error('Media item has no mimeType')
  // Downloading in dry-run too verifies the object exists and is readable.
  const file = await download(deps, item.storagePath, signal)
  files.push(file)

  if (item.type === 'image') {
    if (dryRun) return new StillSource(EMPTY_FRAME, holdFrames)
    return new StillSource(await renderImageFrame(cfg, file, item.mimeType, signal), holdFrames)
  }

  const demuxer = VIDEO_DEMUXERS[item.mimeType]
  if (!demuxer) throw new Error(`Unsupported video type ${item.mimeType}`)
  if (dryRun) {
    const seconds = Math.min(cfg.maxVideoSeconds, item.durationSeconds ?? cfg.holdMs / 1000)
    return new StillSource(EMPTY_FRAME, Math.max(1, Math.round(seconds * cfg.fps)))
  }
  return VideoSource.start(cfg, file, demuxer, signal)
}

/**
 * Plays an item to completion or until aborted. Never throws.
 * `externalSignal` aborts for worker shutdown / lease loss.
 */
export async function playItem(
  deps: PlayerDeps,
  item: ClaimedItem,
  baselineSkipToken: unknown,
  externalSignal: AbortSignal,
): Promise<{ outcome: PlayOutcome; error: string | null }> {
  const ac = new AbortController()
  const abort = (outcome: PlayOutcome) => { if (!ac.signal.aborted) ac.abort(outcome) }
  const onExternal = () => abort('interrupted')
  if (externalSignal.aborted) return { outcome: 'interrupted', error: null }
  externalSignal.addEventListener('abort', onExternal, { once: true })

  const unwatch = watchItem(deps.db, item, baselineSkipToken, abort, deps.log)
  const files: string[] = []
  let source: FrameSource | null = null
  const aborted = () => ({ outcome: ac.signal.reason as PlayOutcome, error: null })

  try {
    const blockedBefore = gateRecordCompletion(
      deps.cfg.mode,
      deps.recordingOk?.(),
      deps.recordingError?.() ?? null,
    )
    if (blockedBefore) return blockedBefore

    source = deps.createSource
      ? await deps.createSource(item, ac.signal)
      : await buildSource(deps, item, files, ac.signal)
    if (ac.signal.aborted) return aborted()
    await deps.onAir(item).catch((err) => deps.log(`could not publish now-showing: ${(err as Error).message}`))
    const result = await deps.compositor.play(source, ac.signal)
    // Let a watch error queued alongside the last frame abort before success.
    await Promise.resolve()
    // Revoke, skip, pause, shutdown, lease loss and a dead watch win over delivery.
    if (ac.signal.aborted || result === 'aborted') return aborted()
    const blockedDelivery = gateLocalDelivery(deps.cfg.mode, result, deps.compositor.deliveryReport())
    if (blockedDelivery) return blockedDelivery
    if (source.error && source instanceof VideoSource && source.emitted < deps.cfg.fps) {
      return { outcome: 'failed', error: source.error.message }
    }
    const blockedAfter = gateRecordCompletion(
      deps.cfg.mode,
      deps.recordingOk?.(),
      deps.recordingError?.() ?? null,
    )
    if (blockedAfter) return blockedAfter
    return { outcome: 'completed', error: null }
  } catch (err) {
    if (ac.signal.aborted) return aborted()
    return { outcome: 'failed', error: (err as Error).message }
  } finally {
    externalSignal.removeEventListener('abort', onExternal)
    unwatch()
    source?.stop()
    await Promise.all(files.map((f) => fs.rm(f, { force: true }).catch(() => undefined)))
  }
}

/**
 * OBS-mode playback: same Firestore watches as playItem; presentation via ObsPresenter.
 * Never throws. Completion is gated so played_obs is not written when OBS is unhealthy
 * or Holding was not restored.
 */
export async function playItemObs(
  deps: ObsPlayerDeps,
  item: ClaimedItem,
  baselineSkipToken: unknown,
  externalSignal: AbortSignal,
): Promise<{ outcome: PlayOutcome; error: string | null; holdingRestored?: boolean }> {
  const ac = new AbortController()
  const abort = (outcome: PlayOutcome) => { if (!ac.signal.aborted) ac.abort(outcome) }
  const onExternal = () => abort('interrupted')
  if (externalSignal.aborted) return { outcome: 'interrupted', error: null }
  externalSignal.addEventListener('abort', onExternal, { once: true })

  const unwatch = watchItem(deps.db, item, baselineSkipToken, abort, deps.log)
  const aborted = () => ({ outcome: ac.signal.reason as PlayOutcome, error: null as string | null })

  try {
    const blockedBefore = gateObsCompletion(
      deps.cfg.mode,
      deps.obsOk?.(),
      deps.obsError?.() ?? null,
    )
    if (blockedBefore) return blockedBefore

    await deps.onAir(item).catch((err) => deps.log(`could not publish now-showing: ${(err as Error).message}`))
    if (ac.signal.aborted) return aborted()

    const result = await deps.presenter.present(item, deps.bucket(), ac.signal)
    // A watch error can land in the same turn the presenter resolved.
    await Promise.resolve()
    if (ac.signal.aborted && result.outcome === 'completed') {
      return {
        outcome: ac.signal.reason as PlayOutcome,
        error: null,
        holdingRestored: result.holdingRestored,
      }
    }
    if (result.outcome !== 'completed') {
      return { outcome: result.outcome, error: result.error, holdingRestored: result.holdingRestored }
    }

    // Holding restore is mandatory before played_obs (prevents stale Content after claim finish).
    if (!result.holdingRestored) {
      return {
        outcome: 'failed',
        error: 'Holding was not restored; refusing played_obs',
        holdingRestored: false,
      }
    }

    const blockedAfter = gateObsCompletion(
      deps.cfg.mode,
      deps.obsOk?.(),
      deps.obsError?.() ?? null,
    )
    if (blockedAfter) return { ...blockedAfter, holdingRestored: result.holdingRestored }

    // Healthy presenter + present() completed + Holding restored → played_obs eligible.
    // Still not verified YouTube broadcast. A watch that died in the meantime is not.
    if (ac.signal.aborted) {
      return {
        outcome: ac.signal.reason as PlayOutcome,
        error: null,
        holdingRestored: result.holdingRestored,
      }
    }
    return { outcome: 'completed', error: null, holdingRestored: true }
  } catch (err) {
    if (ac.signal.aborted) return aborted()
    return { outcome: 'failed', error: (err as Error).message }
  } finally {
    externalSignal.removeEventListener('abort', onExternal)
    unwatch()
  }
}
