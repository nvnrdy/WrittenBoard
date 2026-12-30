/**
 * Isolation checks for launching the broadcast worker against emulators only.
 * Complements emulator-seed-broadcast-guard: also locks mode to `record` and
 * mirrors lib/firebase/admin.ts project/bucket selection order.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assertEmulatorIsolation,
  EMULATOR_PROJECT_ID,
  EMULATOR_STORAGE_BUCKET,
  type GuardEnv,
} from './emulator-seed-broadcast-guard'

export const EMULATOR_RECORD_MODE = 'record'

/** Same precedence as lib/firebase/admin.ts getAdminApp(). */
export function effectiveAdminProjectId(env: GuardEnv = process.env): string | undefined {
  const id = (env.FIREBASE_PROJECT_ID || env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim()
  return id || undefined
}

/** Same precedence as lib/firebase/admin.ts getBucket(). */
export function effectiveAdminBucket(env: GuardEnv = process.env): string | undefined {
  const name = (env.FIREBASE_STORAGE_BUCKET || env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || '').trim()
  return name || undefined
}

/**
 * admin.ts credential path: cert(FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY + projectId)
 * else applicationDefault(). Emulator hosts must already be set; ADC must not be pointed at prod.
 */
export function assertNoProductionCredentials(env: GuardEnv = process.env): void {
  if (env.FIREBASE_PRIVATE_KEY?.trim() || env.FIREBASE_CLIENT_EMAIL?.trim()) {
    throw new Error(
      'Refusing to run: FIREBASE_PRIVATE_KEY / FIREBASE_CLIENT_EMAIL are set. admin.ts would prefer cert() over emulator-safe ADC fallback.',
    )
  }
  if (env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) {
    throw new Error(
      'Refusing to run: GOOGLE_APPLICATION_CREDENTIALS is set. Unset it so Admin cannot select a production service account.',
    )
  }
  if (env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE?.trim()) {
    throw new Error(
      'Refusing to run: CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE is set. Unset it for emulator-only launch.',
    )
  }
  const firebaseConfig = env.FIREBASE_CONFIG?.trim()
  if (firebaseConfig) {
    try {
      const parsed = JSON.parse(firebaseConfig) as { projectId?: string; storageBucket?: string }
      if (parsed.projectId && parsed.projectId !== EMULATOR_PROJECT_ID) {
        throw new Error(
          `Refusing to run: FIREBASE_CONFIG.projectId="${parsed.projectId}" is not "${EMULATOR_PROJECT_ID}".`,
        )
      }
      if (parsed.storageBucket && parsed.storageBucket !== EMULATOR_STORAGE_BUCKET && !parsed.storageBucket.includes('demo-writtenboard')) {
        throw new Error(
          `Refusing to run: FIREBASE_CONFIG.storageBucket="${parsed.storageBucket}" is not emulator-safe.`,
        )
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Refusing to run:')) throw err
      throw new Error('Refusing to run: FIREBASE_CONFIG is set but is not valid JSON. Unset it for emulator launch.')
    }
  }
}

export function assertAdminSelectionIsEmulator(env: GuardEnv = process.env): {
  projectId: string
  bucket: string
} {
  const isolation = assertEmulatorIsolation(env)
  assertNoProductionCredentials(env)

  // admin.ts prefers FIREBASE_* then NEXT_PUBLIC_*. Both must be exact demo when present.
  // Worker wrapper also forces both keys so NEXT_PUBLIC_* from a parent shell cannot win.
  for (const key of ['FIREBASE_PROJECT_ID', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT'] as const) {
    const value = env[key]?.trim()
    if (!value) {
      throw new Error(
        `Refusing to run: ${key} must be set to "${EMULATOR_PROJECT_ID}" before Admin import (got empty).`,
      )
    }
    if (value !== EMULATOR_PROJECT_ID) {
      throw new Error(
        `Refusing to run: ${key}="${value}" would allow non-emulator project selection. Expected "${EMULATOR_PROJECT_ID}".`,
      )
    }
  }

  const projectId = effectiveAdminProjectId(env)
  if (projectId !== EMULATOR_PROJECT_ID) {
    throw new Error(
      `Refusing to run: effective Admin project is "${projectId || '(empty)'}" (FIREBASE_PROJECT_ID || NEXT_PUBLIC_FIREBASE_PROJECT_ID).`,
    )
  }

  for (const key of ['FIREBASE_STORAGE_BUCKET', 'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET'] as const) {
    const value = env[key]?.trim()
    if (!value) {
      throw new Error(`Refusing to run: ${key} must be set to "${EMULATOR_STORAGE_BUCKET}" before Admin import.`)
    }
    if (value !== EMULATOR_STORAGE_BUCKET) {
      throw new Error(`Refusing to run: ${key}="${value}" is not the emulator demo bucket.`)
    }
  }

  const bucket = effectiveAdminBucket(env) || isolation.bucket
  if (bucket !== EMULATOR_STORAGE_BUCKET) {
    throw new Error(`Refusing to run: effective Admin bucket "${bucket}" is not emulator-safe.`)
  }

  return { projectId, bucket }
}

export function assertRecordModeOnly(env: GuardEnv = process.env): string {
  const mode = (env.BROADCAST_MODE || '').trim().toLowerCase()
  if (mode !== EMULATOR_RECORD_MODE) {
    throw new Error(
      `Refusing to run: BROADCAST_MODE must be exactly "${EMULATOR_RECORD_MODE}" for the emulator wrapper (got "${mode || '(empty)'}"). RTMP/YouTube are blocked.`,
    )
  }
  if (env.YOUTUBE_STREAM_KEY?.trim()) {
    throw new Error(
      'Refusing to run: YOUTUBE_STREAM_KEY is set. Unset it — the emulator wrapper never streams to YouTube.',
    )
  }
  if (env.BROADCAST_RTMP_URL?.trim()) {
    throw new Error('Refusing to run: BROADCAST_RTMP_URL is set. Unset it for emulator record mode.')
  }
  return mode
}

/** Rebuild-branch modular worker must be present (record mode lives there). */
export function assertModularWorkerCheckout(cwd: string = process.cwd()): string {
  const configPath = resolve(cwd, 'workers/broadcast/config.ts')
  const entryPath = resolve(cwd, 'workers/broadcast-worker.ts')
  if (!existsSync(configPath) || !existsSync(entryPath)) {
    throw new Error(
      'Refusing to run: modular worker files are missing. Check out branch broadcast-worker-rebuild (need workers/broadcast/config.ts).',
    )
  }
  const configSrc = readFileSync(configPath, 'utf8')
  if (!configSrc.includes("'record'") && !configSrc.includes('"record"')) {
    throw new Error('Refusing to run: workers/broadcast/config.ts does not declare record mode.')
  }
  const entrySrc = readFileSync(entryPath, 'utf8')
  const staticImport = entrySrc.includes("from '../lib/firebase/admin'") || entrySrc.includes('from "../lib/firebase/admin"')
  const runtimeImport = entrySrc.indexOf("await import('../lib/firebase/admin')")
  if (!staticImport && runtimeImport < 0) {
    throw new Error('Refusing to run: unexpected worker entry — expected import of lib/firebase/admin.')
  }
  // A dynamic import must stay after the fail-closed env check so a bad project cannot open a client.
  if (runtimeImport >= 0) {
    const gate = entrySrc.indexOf('assertWorkerMayStart(')
    if (gate < 0 || gate > runtimeImport) {
      throw new Error('Refusing to run: worker must validate the environment before importing lib/firebase/admin.')
    }
  }
  return entryPath
}

export function assertWorkerEmulatorLaunch(env: GuardEnv = process.env, cwd: string = process.cwd()) {
  assertAdminSelectionIsEmulator(env)
  const mode = assertRecordModeOnly(env)
  const entryPath = assertModularWorkerCheckout(cwd)
  const recordFile = (env.BROADCAST_RECORD_FILE || '').trim()
  if (!recordFile) {
    throw new Error('Refusing to run: BROADCAST_RECORD_FILE must be set to a local .flv path by the wrapper.')
  }
  if (!recordFile.toLowerCase().endsWith('.flv')) {
    throw new Error('Refusing to run: BROADCAST_RECORD_FILE must end with .flv')
  }
  return { mode, entryPath, recordFile, projectId: EMULATOR_PROJECT_ID }
}
