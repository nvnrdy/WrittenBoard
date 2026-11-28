/**
 * Demo-project loopback gate for local emulator transport.
 * Production signing and HTTPS session rules stay in place when this returns ok: false.
 * This is not a GCS signed URL and it does not apply bucket CORS.
 */
export const DEMO_PROJECT_ID = 'demo-writtenboard'
export const DEMO_AUTH_EMULATOR_HOST = '127.0.0.1:9099'
export const DEMO_FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080'
export const DEMO_STORAGE_EMULATOR_HOST = '127.0.0.1:9199'
export const DEMO_STORAGE_BUCKET = 'demo-writtenboard.appspot.com'

/** Public build opt-in. Any other value leaves the client on real Firebase Auth. */
export const DEMO_AUTH_EMULATOR_OPT_IN = 'demo-loopback'

export const EMULATOR_UPLOAD_TRANSPORT = 'emulator-loopback'
export const GCS_V4_TRANSPORT = 'gcs-v4'

export type EmulatorEnv = Record<string, string | undefined>

export type GateResult = { ok: true } | { ok: false; reason: string }

function trim(value: string | undefined): string {
  return value?.trim() || ''
}

/**
 * True only for the isolated demo project on the exact loopback emulator ports,
 * with no service-account material and no production confirm flag.
 */
export function demoLoopbackEmulatorGate(env: EmulatorEnv): GateResult {
  if (trim(env.FIREBASE_PROJECT_ID) !== DEMO_PROJECT_ID) return { ok: false, reason: 'project' }
  if (trim(env.GCLOUD_PROJECT) !== DEMO_PROJECT_ID) return { ok: false, reason: 'gcloud' }
  if (trim(env.GOOGLE_CLOUD_PROJECT) !== DEMO_PROJECT_ID) return { ok: false, reason: 'google-cloud' }
  if (trim(env.NEXT_PUBLIC_FIREBASE_PROJECT_ID) !== DEMO_PROJECT_ID) return { ok: false, reason: 'public-project' }
  if (trim(env.FIRESTORE_EMULATOR_HOST) !== DEMO_FIRESTORE_EMULATOR_HOST) return { ok: false, reason: 'firestore' }
  if (trim(env.FIREBASE_AUTH_EMULATOR_HOST) !== DEMO_AUTH_EMULATOR_HOST) return { ok: false, reason: 'auth' }
  if (trim(env.FIREBASE_STORAGE_EMULATOR_HOST) !== DEMO_STORAGE_EMULATOR_HOST) return { ok: false, reason: 'storage' }
  if (trim(env.FIREBASE_STORAGE_BUCKET) !== DEMO_STORAGE_BUCKET) return { ok: false, reason: 'bucket' }
  if (trim(env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET) !== DEMO_STORAGE_BUCKET) return { ok: false, reason: 'public-bucket' }
  if (trim(env.FIREBASE_PRIVATE_KEY)) return { ok: false, reason: 'private-key' }
  if (trim(env.FIREBASE_CLIENT_EMAIL)) return { ok: false, reason: 'client-email' }
  if (trim(env.GOOGLE_APPLICATION_CREDENTIALS)) return { ok: false, reason: 'adc' }
  if (trim(env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE)) return { ok: false, reason: 'adc-override' }
  if (trim(env.FIREBASE_CONFIG)) return { ok: false, reason: 'firebase-config' }
  if (trim(env.WRITTENBOARD_CONFIRM_PRODUCTION)) return { ok: false, reason: 'confirm' }
  if (trim(env.WRITTENBOARD_ENV).toLowerCase() === 'production') return { ok: false, reason: 'runtime' }
  if (trim(env.WRITTENBOARD_RUNTIME) === 'app-hosting') return { ok: false, reason: 'app-hosting' }
  return { ok: true }
}

/** Browser Auth emulator URL. The host is not configurable. */
export function authEmulatorUrl(input: {
  projectId?: string
  host?: string
  enabled?: string
}): string | null {
  if (input.enabled !== DEMO_AUTH_EMULATOR_OPT_IN) return null
  if (input.projectId !== DEMO_PROJECT_ID) return null
  if (input.host !== DEMO_AUTH_EMULATOR_HOST) return null
  return `http://${DEMO_AUTH_EMULATOR_HOST}`
}

function loopbackHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:') return null
    if (url.username || url.password) return null
    const host = url.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost') return null
    return url.origin
  } catch {
    return null
  }
}

/**
 * Origin for the emulator upload receiver.
 * `next start` reports req.url as localhost even when the browser used 127.0.0.1.
 * Prefer the browser Origin, then Host, and only then req.url. Non-loopback values are ignored.
 */
export function loopbackRequestOrigin(req: {
  url: string
  headers?: { get(name: string): string | null }
}): string | null {
  const originHeader = req.headers?.get('origin')?.split(',')[0]?.trim() || ''
  const fromOrigin = originHeader ? loopbackHttpOrigin(originHeader) : null
  if (fromOrigin) return fromOrigin

  const forwarded = req.headers?.get('x-forwarded-host') || req.headers?.get('host') || ''
  const hostHeader = forwarded.split(',')[0]?.trim() || ''
  const fromHost = hostHeader ? loopbackHttpOrigin(`http://${hostHeader}`) : null
  if (fromHost) return fromHost

  return loopbackHttpOrigin(req.url)
}

/** Plain-HTTP exception for an allowlisted loopback origin. Caller still checks the allowlist. */
export function gatedLoopbackHttpOrigin(origin: string, env: EmulatorEnv): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  if (url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost') return false
  return demoLoopbackEmulatorGate(env).ok
}

export function sessionCookieSecure(
  nodeEnv: string | undefined,
  origin: string | null,
  env: EmulatorEnv,
): boolean {
  if (nodeEnv !== 'production') return false
  if (origin && gatedLoopbackHttpOrigin(origin, env)) return false
  return true
}
