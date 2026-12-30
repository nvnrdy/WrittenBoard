/**
 * Hard isolation checks for emulator-only broadcast seeding.
 * Does not load .env.local and must never be pointed at production.
 */

export const EMULATOR_PROJECT_ID = 'demo-writtenboard'
export const EMULATOR_FIRESTORE_HOST = '127.0.0.1:8080'
export const EMULATOR_STORAGE_HOST = '127.0.0.1:9199'
/** Default Storage emulator bucket for the demo project. */
export const EMULATOR_STORAGE_BUCKET = 'demo-writtenboard.appspot.com'

export type GuardEnv = Record<string, string | undefined>

export function assertEmulatorIsolation(env: GuardEnv = process.env): {
  projectId: string
  firestoreHost: string
  storageHost: string
  bucket: string
} {
  const projectId = (env.GCLOUD_PROJECT || env.FIREBASE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || '').trim()
  const firestoreHost = (env.FIRESTORE_EMULATOR_HOST || '').trim()
  const storageHost = (env.FIREBASE_STORAGE_EMULATOR_HOST || '').trim()
  const bucket = (env.FIREBASE_STORAGE_BUCKET || env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || EMULATOR_STORAGE_BUCKET).trim()

  if (!projectId) {
    throw new Error('Refusing to run: set GCLOUD_PROJECT / FIREBASE_PROJECT_ID to demo-writtenboard.')
  }
  if (projectId !== EMULATOR_PROJECT_ID) {
    throw new Error(
      `Refusing to run: project is "${projectId}", expected "${EMULATOR_PROJECT_ID}". Production access blocked.`,
    )
  }

  if (firestoreHost !== EMULATOR_FIRESTORE_HOST) {
    throw new Error(
      `Refusing to run: FIRESTORE_EMULATOR_HOST must be exactly "${EMULATOR_FIRESTORE_HOST}" (got "${firestoreHost || '(empty)'}").`,
    )
  }
  if (storageHost !== EMULATOR_STORAGE_HOST) {
    throw new Error(
      `Refusing to run: FIREBASE_STORAGE_EMULATOR_HOST must be exactly "${EMULATOR_STORAGE_HOST}" (got "${storageHost || '(empty)'}").`,
    )
  }

  // Never allow real service-account material in this process.
  if (env.FIREBASE_PRIVATE_KEY?.trim() || env.FIREBASE_CLIENT_EMAIL?.trim()) {
    throw new Error(
      'Refusing to run: FIREBASE_PRIVATE_KEY / FIREBASE_CLIENT_EMAIL are set. Unset them so this script cannot use production credentials.',
    )
  }
  if (env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) {
    throw new Error(
      'Refusing to run: GOOGLE_APPLICATION_CREDENTIALS is set. Unset it for emulator-only seeding.',
    )
  }

  if (!bucket.includes('demo-writtenboard') && bucket !== EMULATOR_STORAGE_BUCKET) {
    throw new Error(
      `Refusing to run: storage bucket "${bucket}" does not look like the emulator demo bucket.`,
    )
  }

  return { projectId, firestoreHost, storageHost, bucket }
}
