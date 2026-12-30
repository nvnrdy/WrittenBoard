/**
 * Controls WB Holding / WB Content presentation over OBS WebSocket v5.
 *
 * Command ack ≠ verified on-screen presentation: after scene/source changes we
 * re-read program scene / media state. That still is not YouTube broadcast proof.
 *
 * Generation tokens: each present() bumps a token; late MediaInputPlaybackEnded
 * from a prior claim cannot complete a later item.
 */
import type { WorkerConfig } from '../config'
import type { ClaimedItem } from '../queue'
import type { PlayOutcome } from '../transitions'
import type { ObsClient } from './client'
import { DEFAULT_OBS_SCENES, DEFAULT_OBS_SOURCES, ObsMediaInputAction, ObsMediaState } from './constants'
import { cleanupFiles, prepareObsMedia, type ObsPreparedMedia } from './media'
import { blankImageSettings, blankMediaSettings, imageFileSettings, mediaFileSettings } from './settings'

/** Brief pause so OBS releases Windows file handles after STOP / path clear. */
const FILE_LOCK_SETTLE_MS = 150

/**
 * How often mid-playback checks GetStreamStatus / GetRecordStatus.
 * Worst-case detection lag is one interval after OBS reports outputActive.
 */
export const OBS_OUTPUT_IDLE_POLL_MS = 250

const OUTPUTS_ACTIVE_ERROR = 'ObsOutputsActiveError'

export type ObsPresentResult =
  | { outcome: 'completed'; error: null; holdingRestored: boolean }
  | { outcome: Exclude<PlayOutcome, 'completed'>; error: string | null; holdingRestored: boolean }

export interface HoldingAttempt {
  /** True only when OBS confirmed the Holding program scene after cleanup. */
  restored: boolean
  /** False when OBS was disconnected or confirmation failed. */
  ok: boolean
  reason?: string
}

type SceneItem = { sceneItemId: number; sourceName: string; sceneItemEnabled?: boolean }

function asSceneItems(raw: unknown): SceneItem[] {
  if (!Array.isArray(raw)) return []
  const out: SceneItem[] = []
  for (const row of raw) {
    const r = row as Record<string, unknown>
    const sceneItemId = Number(r.sceneItemId)
    const sourceName = String(r.sourceName || '')
    if (!Number.isFinite(sceneItemId) || !sourceName) continue
    out.push({ sceneItemId, sourceName, sceneItemEnabled: Boolean(r.sceneItemEnabled) })
  }
  return out
}

function abortOutcome(reason: unknown): Exclude<PlayOutcome, 'completed'> {
  if (reason === 'skipped' || reason === 'cancelled' || reason === 'interrupted' || reason === 'failed') {
    return reason
  }
  return 'interrupted'
}

export class ObsPresenter {
  private generation = 0
  private activeGeneration = 0
  private contentItems = new Map<string, number>()
  private holdingItems = new Map<string, number>()
  private disconnectHandler: ((err?: Error) => void) | null = null
  private lastError: string | null = null
  private started = false

  constructor(
    private readonly client: ObsClient,
    private readonly cfg: WorkerConfig,
    private readonly log: (msg: string) => void,
  ) {}

  get connected() {
    return this.client.connected
  }

  get lastObsError() {
    return this.lastError
  }

  /**
   * True when OBS is connected and startup verification succeeded.
   * Holding-restore warnings after a verified presentation do not flip this false
   * (those are surfaced via holdingRestored / lastObsError instead).
   */
  ok() {
    return this.client.connected && this.started
  }

  private sceneNames() {
    return {
      holding: this.cfg.obs?.sceneHolding || DEFAULT_OBS_SCENES.holding,
      content: this.cfg.obs?.sceneContent || DEFAULT_OBS_SCENES.content,
    }
  }

  private sourceNames() {
    return {
      holdingBg: this.cfg.obs?.sourceHoldingBg || DEFAULT_OBS_SOURCES.holdingBg,
      contentBg: this.cfg.obs?.sourceContentBg || DEFAULT_OBS_SOURCES.contentBg,
      text: this.cfg.obs?.sourceText || DEFAULT_OBS_SOURCES.text,
      image: this.cfg.obs?.sourceImage || DEFAULT_OBS_SOURCES.image,
      video: this.cfg.obs?.sourceVideo || DEFAULT_OBS_SOURCES.video,
    }
  }

  private requireConnected() {
    if (!this.client.connected) {
      this.lastError = 'OBS WebSocket is not connected'
      throw new Error(this.lastError)
    }
  }

  private bumpGeneration() {
    this.generation += 1
    this.activeGeneration = this.generation
    return this.activeGeneration
  }

  /** Invalidate in-flight playback so late media events cannot complete. */
  invalidatePlayback() {
    this.generation += 1
    this.activeGeneration = this.generation
  }

  isCurrentGeneration(token: number) {
    return token === this.activeGeneration && this.client.connected
  }

  async startup(): Promise<void> {
    this.requireConnected()
    const scenes = this.sceneNames()
    const sources = this.sourceNames()

    const list = await this.client.call('GetSceneList')
    const names = new Set(
      (Array.isArray(list.scenes) ? list.scenes : []).map((s) => String((s as { sceneName?: string }).sceneName || '')),
    )
    for (const required of [scenes.holding, scenes.content]) {
      if (!names.has(required)) {
        throw new Error(`OBS scene "${required}" is missing. Create the WrittenBoard scene contract before starting obs mode.`)
      }
    }

    this.holdingItems = await this.loadSceneItems(scenes.holding)
    this.contentItems = await this.loadSceneItems(scenes.content)

    for (const name of [sources.holdingBg]) {
      if (!this.holdingItems.has(name)) {
        throw new Error(`OBS source "${name}" missing from scene "${scenes.holding}"`)
      }
    }
    for (const name of [sources.contentBg, sources.text, sources.image, sources.video]) {
      if (!this.contentItems.has(name)) {
        throw new Error(`OBS source "${name}" missing from scene "${scenes.content}"`)
      }
    }

    this.disconnectHandler = () => {
      this.lastError = 'OBS WebSocket disconnected'
      this.invalidatePlayback()
      this.log('OBS WebSocket disconnected')
    }
    this.client.on('ConnectionClosed', this.disconnectHandler)

    // Audio policy: content video is always muted (parity with compositor -an).
    await this.client.call('SetInputMute', { inputName: sources.video, inputMuted: true })
    const mute = await this.client.call('GetInputMute', { inputName: sources.video })
    if (!mute.inputMuted) {
      throw new Error(`OBS source "${sources.video}" must be muted (audio policy)`)
    }

    await this.assertOutputsIdle('startup')

    const holding = await this.attemptHolding('startup')
    if (!holding.restored) {
      throw new Error(holding.reason || 'Could not confirm Holding scene at startup')
    }
    await this.assertContentSourcesSafe('startup')

    this.started = true
    this.lastError = null
    this.log(`OBS presenter ready (Holding="${scenes.holding}", Content="${scenes.content}")`)
  }

  /**
   * Fail closed if OBS is streaming or recording. Worker must never claim while
   * a YouTube/local capture session is already owned outside this process.
   */
  async assertOutputsIdle(reason: string): Promise<void> {
    this.requireConnected()
    const stream = await this.client.call('GetStreamStatus')
    if (stream.outputActive) {
      throw new Error(`OBS streaming is ON (${reason}). Turn streaming OFF before the WrittenBoard OBS worker may claim.`)
    }
    const record = await this.client.call('GetRecordStatus')
    if (record.outputActive) {
      throw new Error(`OBS recording is ON (${reason}). Turn recording OFF before the WrittenBoard OBS worker may claim.`)
    }
  }

  /**
   * Mid-playback / post-presentation check. Does not start or stop OBS outputs.
   * Throws ObsOutputsActiveError so present() interrupts without completing.
   */
  private async throwIfOutputsActive(reason: string): Promise<void> {
    this.requireConnected()
    const stream = await this.client.call('GetStreamStatus')
    if (stream.outputActive) {
      throw Object.assign(
        new Error(
          `OBS streaming became ON during playback (${reason}). Hiding content and refusing completion.`,
        ),
        { name: OUTPUTS_ACTIVE_ERROR },
      )
    }
    const record = await this.client.call('GetRecordStatus')
    if (record.outputActive) {
      throw Object.assign(
        new Error(
          `OBS recording became ON during playback (${reason}). Hiding content and refusing completion.`,
        ),
        { name: OUTPUTS_ACTIVE_ERROR },
      )
    }
  }

  /** Content media sources must be hidden with blank paths (no stale paint). */
  async assertContentSourcesSafe(reason: string): Promise<void> {
    const scenes = this.sceneNames()
    const sources = this.sourceNames()
    for (const name of [sources.text, sources.image, sources.video]) {
      const id = this.contentItems.get(name)
      if (id === undefined) throw new Error(`Missing content source ${name}`)
      const enabled = await this.client.call('GetSceneItemEnabled', {
        sceneName: scenes.content,
        sceneItemId: id,
      })
      if (enabled.sceneItemEnabled) {
        throw new Error(`OBS source "${name}" is still visible (${reason}); expected hidden on Holding`)
      }
    }
    const text = await this.client.call('GetInputSettings', { inputName: sources.text })
    const image = await this.client.call('GetInputSettings', { inputName: sources.image })
    const video = await this.client.call('GetInputSettings', { inputName: sources.video })
    const textFile = String((text.inputSettings as { file?: string })?.file || '')
    const imageFile = String((image.inputSettings as { file?: string })?.file || '')
    const videoFile = String((video.inputSettings as { local_file?: string })?.local_file || '')
    if (textFile || imageFile || videoFile) {
      throw new Error(
        `OBS content paths not blank (${reason}): text="${textFile ? 'set' : ''}" image="${imageFile ? 'set' : ''}" video="${videoFile ? 'set' : ''}"`,
      )
    }
  }

  async shutdown(): Promise<HoldingAttempt> {
    this.invalidatePlayback()
    const holding = await this.attemptHolding('shutdown')
    if (this.disconnectHandler) {
      this.client.off('ConnectionClosed', this.disconnectHandler)
      this.disconnectHandler = null
    }
    this.started = false
    return holding
  }

  /**
   * Switch to Holding, stop media, clear content file paths.
   * Never reports restored=true when OBS is disconnected.
   */
  async attemptHolding(reason: string): Promise<HoldingAttempt> {
    if (!this.client.connected) {
      return { ok: false, restored: false, reason: `OBS disconnected; Holding not restored (${reason})` }
    }
    try {
      await this.stopAndClearContent()
      const scenes = this.sceneNames()
      const sources = this.sourceNames()
      await this.setEnabled(scenes.holding, sources.holdingBg, true)
      await this.client.call('SetCurrentProgramScene', { sceneName: scenes.holding })
      const current = await this.client.call('GetCurrentProgramScene')
      const name = current.sceneName || current.currentProgramSceneName
      if (name !== scenes.holding) {
        return { ok: false, restored: false, reason: `Holding scene not confirmed (program="${name}")` }
      }
      return { ok: true, restored: true }
    } catch (err) {
      const message = (err as Error).message
      this.lastError = message
      return { ok: false, restored: false, reason: message }
    }
  }

  private async loadSceneItems(sceneName: string) {
    const res = await this.client.call('GetSceneItemList', { sceneName })
    const map = new Map<string, number>()
    for (const item of asSceneItems(res.sceneItems)) {
      map.set(item.sourceName, item.sceneItemId)
    }
    return map
  }

  private async setEnabled(sceneName: string, sourceName: string, enabled: boolean) {
    const id = (sceneName === this.sceneNames().holding ? this.holdingItems : this.contentItems).get(sourceName)
    if (id === undefined) throw new Error(`Unknown scene item ${sourceName} in ${sceneName}`)
    await this.client.call('SetSceneItemEnabled', {
      sceneName,
      sceneItemId: id,
      sceneItemEnabled: enabled,
    })
  }

  private async stopAndClearContent() {
    const scenes = this.sceneNames()
    const sources = this.sourceNames()
    // Stop video first so OBS releases file locks before we blank paths.
    try {
      await this.client.call('TriggerMediaInputAction', {
        inputName: sources.video,
        mediaAction: ObsMediaInputAction.STOP,
      })
    } catch {
      // source may already be stopped
    }
    await new Promise((r) => setTimeout(r, FILE_LOCK_SETTLE_MS))

    // Hide media layers; keep Content BG enabled for correct layering when Content is shown next.
    await this.setEnabled(scenes.content, sources.text, false)
    await this.setEnabled(scenes.content, sources.image, false)
    await this.setEnabled(scenes.content, sources.video, false)
    await this.setEnabled(scenes.content, sources.contentBg, true)

    // Blank file paths so a restart cannot show stale/revoked media.
    await this.client.call('SetInputSettings', {
      inputName: sources.text,
      overlay: true,
      inputSettings: blankImageSettings(),
    })
    await this.client.call('SetInputSettings', {
      inputName: sources.image,
      overlay: true,
      inputSettings: blankImageSettings(),
    })
    await this.client.call('SetInputSettings', {
      inputName: sources.video,
      overlay: true,
      inputSettings: blankMediaSettings(),
    })
    await this.client.call('SetInputMute', { inputName: sources.video, inputMuted: true })
    await new Promise((r) => setTimeout(r, FILE_LOCK_SETTLE_MS))
  }

  /**
   * Unlink local staging files only after OBS has released paths (Holding restored).
   * If OBS is disconnected, leave files for cleanWorkDir on the next worker start
   * rather than racing Windows locks against an open Media Source.
   */
  private async safeCleanupFiles(paths: string[], holdingRestored: boolean) {
    if (!holdingRestored || paths.length === 0) return
    await cleanupFiles(paths)
  }

  /**
   * Present one claimed item.
   * outcome=completed (played_obs eligible) requires verified Content presentation
   * AND confirmed Holding restore with blanked content sources. Command ack alone
   * never implies YouTube broadcast.
   */
  async present(
    item: ClaimedItem,
    bucket: { file(path: string): { createReadStream(): NodeJS.ReadableStream } },
    signal: AbortSignal,
  ): Promise<ObsPresentResult> {
    const token = this.bumpGeneration()
    const cleanupPaths: string[] = []
    let holdingRestored = false

    const finishAbort = async (outcome: Exclude<PlayOutcome, 'completed'>, error: string | null): Promise<ObsPresentResult> => {
      this.invalidatePlayback()
      const holding = await this.attemptHolding(`abort:${outcome}`)
      holdingRestored = holding.restored
      await this.safeCleanupFiles(cleanupPaths, holding.restored)
      return { outcome, error, holdingRestored }
    }

    try {
      this.requireConnected()
      if (signal.aborted) return finishAbort(abortOutcome(signal.reason), null)

      const prepared = await prepareObsMedia(this.cfg, item, bucket, signal)
      cleanupPaths.push(...prepared.cleanupPaths)
      if (!this.isCurrentGeneration(token) || signal.aborted) {
        return finishAbort(abortOutcome(signal.reason), null)
      }

      await this.showMedia(prepared.media, token)
      if (!this.isCurrentGeneration(token) || signal.aborted) {
        return finishAbort(abortOutcome(signal.reason), null)
      }

      // Verified presentation gate: program scene must be Content after switch.
      const scenes = this.sceneNames()
      await this.client.call('SetCurrentProgramScene', { sceneName: scenes.content })
      const current = await this.client.call('GetCurrentProgramScene')
      const program = current.sceneName || current.currentProgramSceneName
      if (program !== scenes.content) {
        throw new Error(`Content scene not confirmed (program="${program}")`)
      }
      if (!this.isCurrentGeneration(token)) {
        return finishAbort('interrupted', 'playback generation invalidated')
      }

      await this.waitForPresentation(prepared.media, token, signal)
      if (!this.isCurrentGeneration(token)) {
        return finishAbort(abortOutcome(signal.reason), null)
      }
      if (!this.client.connected) {
        return finishAbort('failed', 'OBS disconnected before presentation completed')
      }

      // Close the race between wait end and Holding restore.
      await this.throwIfOutputsActive('post-presentation')

      const holding = await this.attemptHolding('completed')
      holdingRestored = holding.restored
      await this.safeCleanupFiles(cleanupPaths, holding.restored)
      if (!holding.restored) {
        // Do NOT report completed / played_obs — Holding restore is required.
        this.lastError = holding.reason || 'Holding not restored after presentation'
        return {
          outcome: 'failed',
          error: this.lastError.slice(0, 500),
          holdingRestored: false,
        }
      }
      this.lastError = null
      return { outcome: 'completed', error: null, holdingRestored: true }
    } catch (err) {
      if (signal.aborted) return finishAbort(abortOutcome(signal.reason), null)
      const message = (err as Error).message || 'OBS presentation failed'
      this.lastError = message
      // Mid-playback stream/record → interrupt (requeue), hide content, never completed.
      if ((err as Error).name === OUTPUTS_ACTIVE_ERROR) {
        return finishAbort('interrupted', message.slice(0, 500))
      }
      this.invalidatePlayback()
      const holding = await this.attemptHolding('failed')
      holdingRestored = holding.restored
      await this.safeCleanupFiles(cleanupPaths, holding.restored)
      return { outcome: 'failed', error: message.slice(0, 500), holdingRestored }
    }
  }

  private async showMedia(media: ObsPreparedMedia, token: number) {
    const scenes = this.sceneNames()
    const sources = this.sourceNames()
    await this.stopAndClearContent()
    if (!this.isCurrentGeneration(token)) return

    // Background stays visible; only one of text/image/video is enabled.
    await this.setEnabled(scenes.content, sources.contentBg, true)
    await this.setEnabled(scenes.content, sources.text, false)
    await this.setEnabled(scenes.content, sources.image, false)
    await this.setEnabled(scenes.content, sources.video, false)

    if (media.kind === 'text' || media.kind === 'image') {
      const inputName = media.kind === 'text' ? sources.text : sources.image
      await this.client.call('SetInputSettings', {
        inputName,
        overlay: true,
        inputSettings: imageFileSettings(media.filePath),
      })
      await this.setEnabled(scenes.content, inputName, true)
      return
    }

    // Video: preload path, mute, restart, wait until PLAYING (readiness) before scene switch.
    await this.client.call('SetInputMute', { inputName: sources.video, inputMuted: true })
    await this.client.call('SetInputSettings', {
      inputName: sources.video,
      overlay: true,
      inputSettings: mediaFileSettings(media.filePath),
    })
    await this.setEnabled(scenes.content, sources.video, true)
    await this.client.call('TriggerMediaInputAction', {
      inputName: sources.video,
      mediaAction: ObsMediaInputAction.RESTART,
    })
    await this.waitUntilMediaPlaying(sources.video, token)
  }

  private async waitUntilMediaPlaying(inputName: string, token: number) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (!this.isCurrentGeneration(token)) return
      const status = await this.client.call('GetMediaInputStatus', { inputName })
      if (status.mediaState === ObsMediaState.ERROR) {
        throw new Error('OBS media input entered OBS_MEDIA_STATE_ERROR during preload')
      }
      if (status.mediaState === ObsMediaState.PLAYING) return
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('OBS media input did not reach OBS_MEDIA_STATE_PLAYING in time')
  }

  private waitForPresentation(media: ObsPreparedMedia, token: number, signal: AbortSignal): Promise<void> {
    if (media.kind === 'text' || media.kind === 'image') {
      return this.waitHoldWithOutputGuard(media.holdMs, token, signal)
    }
    return this.waitForVideoEnd(media.maxMs, token, signal)
  }

  /**
   * Hold timer for text/image with mid-playback stream/record detection.
   * Detection lag is up to OBS_OUTPUT_IDLE_POLL_MS after outputActive flips true.
   */
  private waitHoldWithOutputGuard(holdMs: number, token: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      let checking = false
      let wantFinal = false
      const deadline = Date.now() + holdMs

      const cleanup = () => {
        clearInterval(pollTimer)
        clearTimeout(deadlineTimer)
        signal.removeEventListener('abort', onAbort)
      }

      const settleOk = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }

      const settleErr = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      const abortErr = () => settleErr(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      const onAbort = () => abortErr()

      const tick = () => {
        if (settled) return
        if (!this.isCurrentGeneration(token) || signal.aborted) {
          abortErr()
          return
        }
        if (checking) return
        checking = true
        this.throwIfOutputsActive('mid-playback')
          .then(() => {
            checking = false
            if (settled) return
            if (wantFinal || Date.now() >= deadline) settleOk()
          })
          .catch((err) => {
            checking = false
            settleErr(err instanceof Error ? err : new Error(String(err)))
          })
      }

      signal.addEventListener('abort', onAbort, { once: true })
      const pollTimer = setInterval(tick, OBS_OUTPUT_IDLE_POLL_MS)
      const deadlineTimer = setTimeout(() => {
        wantFinal = true
        tick()
      }, Math.max(0, holdMs))
      tick()
      if (signal.aborted) onAbort()
    })
  }

  private waitForVideoEnd(maxMs: number, token: number, signal: AbortSignal): Promise<void> {
    const sources = this.sourceNames()
    return new Promise((resolve, reject) => {
      let settled = false
      let checking = false
      const hardenMs = Math.min(maxMs, this.cfg.maxVideoSeconds * 1000)

      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
        this.client.off('MediaInputPlaybackEnded', onEnded)
        clearTimeout(hardTimer)
        clearInterval(pollTimer)
      }

      const settleOk = () => {
        if (settled) return
        if (!this.isCurrentGeneration(token)) {
          settleErr(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          return
        }
        settled = true
        cleanup()
        resolve()
      }

      const settleErr = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      const onAbort = () => settleErr(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      const onEnded = (payload: { inputName: string }) => {
        if (payload.inputName !== sources.video) return
        // Late events from a previous claim are ignored via generation token.
        if (!this.isCurrentGeneration(token)) return
        settleOk()
      }

      signal.addEventListener('abort', onAbort, { once: true })
      this.client.on('MediaInputPlaybackEnded', onEnded)

      // Hard cap even when MediaInputPlaybackEnded is missing.
      const hardTimer = setTimeout(() => settleOk(), hardenMs)

      // Poll media state and mid-playback stream/record (same interval).
      const pollTimer = setInterval(() => {
        if (!this.isCurrentGeneration(token)) {
          settleErr(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          return
        }
        if (checking) return
        checking = true
        this.throwIfOutputsActive('mid-playback')
          .then(() => this.client.call('GetMediaInputStatus', { inputName: sources.video }))
          .then((status) => {
            checking = false
            if (settled) return
            if (status.mediaState === ObsMediaState.ERROR) {
              settleErr(new Error('OBS media input entered OBS_MEDIA_STATE_ERROR during playback'))
            } else if (status.mediaState === ObsMediaState.ENDED || status.mediaState === ObsMediaState.STOPPED) {
              settleOk()
            }
          })
          .catch((err) => {
            checking = false
            if (settled) return
            if ((err as Error)?.name === OUTPUTS_ACTIVE_ERROR) {
              settleErr(err instanceof Error ? err : new Error(String(err)))
              return
            }
            // ignore transient media poll errors; hard timer still applies
          })
      }, OBS_OUTPUT_IDLE_POLL_MS)

      if (signal.aborted) onAbort()
    })
  }
}
