/**
 * Preflight for emulator worker launch. Exits non-zero if isolation fails.
 * Does not import lib/firebase/admin or start the worker.
 */
import { assertWorkerEmulatorLaunch } from './emulator-run-broadcast-guard'

try {
  const result = assertWorkerEmulatorLaunch(process.env, process.cwd())
  console.log('emulator-run-broadcast preflight OK')
  console.log(`project=${result.projectId}`)
  console.log(`mode=${result.mode}`)
  console.log(`worker=${result.entryPath}`)
  console.log(`recordFile=${result.recordFile}`)
  console.log(`FIRESTORE_EMULATOR_HOST=${process.env.FIRESTORE_EMULATOR_HOST}`)
  console.log(`FIREBASE_STORAGE_EMULATOR_HOST=${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`)
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
