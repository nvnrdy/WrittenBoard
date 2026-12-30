/**
 * Emulator-only C3 helper: revoke ONE approved submission only after BOTH:
 *   1) broadcast_queue.status === playing (and submission still approved)
 *   2) OBS program scene is WB Content AND WB Text is enabled
 *      (read-only WebSocket checks; password never logged)
 *
 * Mirrors /api/moderation/review revoke once both gates pass.
 *
 * Isolation: does not import lib/firebase/admin; does not load .env.local.
 * Does not start the worker. Does not modify OBS scenes/settings.
 *
 * Required env:
 *   FIREBASE_PROJECT_ID / GCLOUD_PROJECT = demo-writtenboard
 *   FIRESTORE_EMULATOR_HOST = 127.0.0.1:8080
 *   FIREBASE_STORAGE_EMULATOR_HOST = 127.0.0.1:9199
 *   WB_REVOKE_SUBMISSION_ID = exact submission/queue document id
 *   OBS_WEBSOCKET_PASSWORD = set in process (preferred path; never printed)
 *
 * Optional:
 *   OBS_WEBSOCKET_URL = ws://127.0.0.1:4455 (default)
 *   WB_REVOKE_WAIT_MS = max wait for BOTH gates (default 120000)
 *   WB_REVOKE_OPERATOR_VISIBLE_CONFIRM = YES
 *     Only if OBS auth is unavailable: skip OBS WebSocket gate after queue is
 *     playing. Operator must have already confirmed WB Content + WB Text visible.
 *     Without this flag, missing OBS password aborts with NO mutation.
 */
import { randomUUID } from 'node:crypto'
import { assertEmulatorIsolation, EMULATOR_PROJECT_ID } from './emulator-seed-broadcast-guard'
import { parseObsWebsocketUrl } from '../workers/broadcast/config'
import { DEFAULT_OBS_SCENES, DEFAULT_OBS_SOURCES, DEFAULT_OBS_WEBSOCKET_URL } from '../workers/broadcast/obs/constants'

const isolation = assertEmulatorIsolation(process.env)
const submissionId = (process.env.WB_REVOKE_SUBMISSION_ID || '').trim()
const waitMs = Number(process.env.WB_REVOKE_WAIT_MS || 120_000)
const operatorConfirm = (process.env.WB_REVOKE_OPERATOR_VISIBLE_CONFIRM || '').trim().toUpperCase() === 'YES'
const obsPassword = process.env.OBS_WEBSOCKET_PASSWORD || ''

async function waitForObsContentTextVisible(deadline: number): Promise<void> {
  if (!obsPassword) {
    throw new Error(
      'OBS_WEBSOCKET_PASSWORD is not set. Refusing revoke without OBS visibility confirmation. '
      + 'Set the password in this shell, or (operator-only fallback) set WB_REVOKE_OPERATOR_VISIBLE_CONFIRM=YES '
      + 'after you have visually confirmed WB Content + WB Text are on screen.',
    )
  }

  const url = parseObsWebsocketUrl(process.env.OBS_WEBSOCKET_URL || DEFAULT_OBS_WEBSOCKET_URL)
  const { default: OBSWebSocket } = await import('obs-websocket-js')
  const obs = new OBSWebSocket()

  try {
    // Password passed only to connect(); never logged.
    await obs.connect(url, obsPassword)
    console.log(`OBS connected (read-only) at ${url}; waiting for ${DEFAULT_OBS_SCENES.content} + ${DEFAULT_OBS_SOURCES.text} enabled …`)

    while (Date.now() < deadline) {
      const scene = await obs.call('GetCurrentProgramScene')
      const program = scene.sceneName || scene.currentProgramSceneName
      if (program === DEFAULT_OBS_SCENES.content) {
        const idRes = await obs.call('GetSceneItemId', {
          sceneName: DEFAULT_OBS_SCENES.content,
          sourceName: DEFAULT_OBS_SOURCES.text,
        })
        const enabled = await obs.call('GetSceneItemEnabled', {
          sceneName: DEFAULT_OBS_SCENES.content,
          sceneItemId: idRes.sceneItemId,
        })
        if (enabled.sceneItemEnabled) {
          console.log('OBS_VISIBLE_OK scene=WB Content source=WB Text enabled=true')
          return
        }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    throw new Error(
      `Timed out waiting for OBS program=${DEFAULT_OBS_SCENES.content} with ${DEFAULT_OBS_SOURCES.text} enabled. No Firestore mutation performed.`,
    )
  } finally {
    try { await obs.disconnect() } catch { /* ignore */ }
  }
}

async function main() {
  if (!submissionId) {
    throw new Error('Refusing to run: set WB_REVOKE_SUBMISSION_ID to the exact emulator submission id.')
  }
  if (!Number.isFinite(waitMs) || waitMs < 1_000 || waitMs > 600_000) {
    throw new Error('WB_REVOKE_WAIT_MS must be between 1000 and 600000')
  }

  const { initializeApp, getApps, deleteApp } = await import('firebase-admin/app')
  const { getFirestore, FieldValue } = await import('firebase-admin/firestore')

  for (const app of getApps()) {
    if (app.name === '[DEFAULT]' || app.name.startsWith('emulator-')) {
      await deleteApp(app).catch(() => undefined)
    }
  }

  const app = initializeApp({ projectId: isolation.projectId }, `emulator-revoke-${randomUUID().slice(0, 8)}`)
  const db = getFirestore(app)
  const subRef = db.collection('submissions').doc(submissionId)
  const queueRef = db.collection('broadcast_queue').doc(submissionId)

  const deadline = Date.now() + waitMs
  let sawPlaying = false

  console.log(`C3 revoke wait: project=${EMULATOR_PROJECT_ID} id=${submissionId}`)
  console.log('Gate 1/2: polling until broadcast_queue.status === playing …')

  while (Date.now() < deadline) {
    const [sub, queue] = await Promise.all([subRef.get(), queueRef.get()])
    if (!sub.exists) throw new Error(`Submission ${submissionId} not found in emulator`)
    if (!queue.exists) throw new Error(`Queue row ${submissionId} not found in emulator`)

    const s = sub.data()!
    const q = queue.data()!
    if (s.status === 'revoked') {
      console.log('Already revoked; nothing to do.')
      await deleteApp(app)
      return
    }
    if (q.status === 'playing' && s.status === 'approved') {
      sawPlaying = true
      break
    }
    if (q.status === 'played' || q.status === 'skipped' || q.status === 'cancelled' || q.status === 'failed') {
      throw new Error(`Queue already finished before revoke (status=${q.status}). No mutation. Re-seed and retry.`)
    }
    await new Promise((r) => setTimeout(r, 200))
  }

  if (!sawPlaying) {
    throw new Error(`Timed out after ${waitMs}ms waiting for status=playing. No Firestore mutation performed.`)
  }
  console.log('Gate 1/2 OK: queue status=playing')

  // Gate 2/2: OBS visibility (preferred) or explicit operator confirm.
  console.log('Gate 2/2: confirming WB Content + WB Text visible …')
  if (obsPassword) {
    const remaining = Math.max(1_000, deadline - Date.now())
    await waitForObsContentTextVisible(Date.now() + remaining)
  } else if (operatorConfirm) {
    console.log(
      'OBS_PASSWORD missing; WB_REVOKE_OPERATOR_VISIBLE_CONFIRM=YES accepted. '
      + 'Operator must already see WB Content with WB Text enabled.',
    )
  } else {
    throw new Error(
      'OBS_WEBSOCKET_PASSWORD is not set and WB_REVOKE_OPERATOR_VISIBLE_CONFIRM is not YES. '
      + 'No Firestore mutation performed.',
    )
  }

  // Re-check queue still playing immediately before mutate (fail closed).
  const pre = await queueRef.get()
  const preSub = await subRef.get()
  if (preSub.data()?.status !== 'approved' || pre.data()?.status !== 'playing') {
    throw new Error(
      `State changed before revoke (submission=${preSub.data()?.status}, queue=${pre.data()?.status}). No mutation.`,
    )
  }

  // Mirror moderation review revoke: submission → revoked, queue → cancelled (merge).
  await db.runTransaction(async (tx) => {
    const [sub, queue] = await Promise.all([tx.get(subRef), tx.get(queueRef)])
    const s = sub.data()
    const q = queue.data()
    if (!sub.exists || !s) throw new Error('Submission disappeared')
    if (s.status !== 'approved') throw new Error(`Submission status is ${s.status}, expected approved`)
    if (!queue.exists || q?.status !== 'playing') {
      throw new Error(`Queue status is ${q?.status || 'missing'}, expected playing`)
    }
    tx.update(subRef, {
      status: 'revoked',
      moderatedBy: 'emulator-c3-revoke',
      moderatedAt: FieldValue.serverTimestamp(),
      moderationReason: 'stage2d C3 revoke-while-playing',
      updatedAt: FieldValue.serverTimestamp(),
    })
    tx.set(
      queueRef,
      {
        submissionId,
        status: 'cancelled',
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    )
  })

  const [subAfter, queueAfter] = await Promise.all([subRef.get(), queueRef.get()])
  console.log('REVOKE_OK')
  console.log(`submission.status=${subAfter.data()?.status}`)
  console.log(`queue.status=${queueAfter.data()?.status}`)
  console.log(`queue.claimId=${queueAfter.data()?.claimId ?? null}`)
  console.log(`queue.result=${queueAfter.data()?.result ?? '(unset — worker finish may be fenced)'}`)
  console.log('Worker should abort with outcome=cancelled; queue.finish likely owned=false.')

  await deleteApp(app)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
