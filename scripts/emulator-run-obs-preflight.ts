/**
 * Preflight for emulator OBS worker launch. Exits non-zero if isolation fails.
 * Does not import lib/firebase/admin, does not start the worker, and never prints the OBS password.
 */
import { assertWorkerObsEmulatorLaunch } from './emulator-run-obs-guard'

try {
  const result = assertWorkerObsEmulatorLaunch(process.env, process.cwd())
  console.log('emulator-run-obs preflight OK')
  console.log(`project=${result.projectId}`)
  console.log(`mode=${result.mode}`)
  console.log(`worker=${result.entryPath}`)
  console.log(`obsWebsocket=${result.websocketUrl}`)
  console.log(`obsPasswordConfigured=${result.passwordConfigured}`)
  console.log(`FIRESTORE_EMULATOR_HOST=${process.env.FIRESTORE_EMULATOR_HOST}`)
  console.log(`FIREBASE_STORAGE_EMULATOR_HOST=${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`)
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
