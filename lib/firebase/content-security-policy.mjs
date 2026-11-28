/**
 * CSP for the Next response.
 * The Auth emulator origin is added only for the public demo-loopback build.
 * Staging Auth helper framing is added only for writtenboard-staging.
 * Production builds keep upgrade-insecure-requests and do not allow those origins.
 */
const DEMO_PROJECT_ID = 'demo-writtenboard'
const DEMO_AUTH_EMULATOR_HOST = '127.0.0.1:9099'
const DEMO_AUTH_EMULATOR_OPT_IN = 'demo-loopback'
const STAGING_PROJECT_ID = 'writtenboard-staging'
const STAGING_AUTH_ORIGIN = 'https://writtenboard-staging.firebaseapp.com'

function demoAuthEmulatorBuild(env) {
  return env.NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR === DEMO_AUTH_EMULATOR_OPT_IN
    && env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === DEMO_PROJECT_ID
    && env.NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST === DEMO_AUTH_EMULATOR_HOST
}

function stagingFirebaseBuild(env) {
  return env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === STAGING_PROJECT_ID
    || env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN === 'writtenboard-staging.firebaseapp.com'
}

/**
 * @param {Record<string, string | undefined>} [env]
 */
export function contentSecurityPolicy(env = process.env) {
  const demoAuth = demoAuthEmulatorBuild(env)
  const stagingAuth = stagingFirebaseBuild(env)
  const connect = [
    "'self'",
    'https://identitytoolkit.googleapis.com',
    'https://securetoken.googleapis.com',
    'https://firestore.googleapis.com',
    'https://firebasestorage.googleapis.com',
    'https://storage.googleapis.com',
    'https://firebaseinstallations.googleapis.com',
    'https://firebaseappcheck.googleapis.com',
    'https://content-firebaseappcheck.googleapis.com',
    'https://www.googleapis.com',
    'https://www.google.com/recaptcha/',
    'https://accounts.google.com',
    'https://writtenboard.firebaseapp.com',
    'https://writtenboard.web.app',
  ]
  if (demoAuth) connect.push(`http://${DEMO_AUTH_EMULATOR_HOST}`)
  if (stagingAuth) connect.push(STAGING_AUTH_ORIGIN)

  const frame = [
    'https://www.youtube-nocookie.com',
    'https://www.youtube.com',
    'https://accounts.google.com',
    'https://www.google.com/recaptcha/',
    'https://writtenboard.firebaseapp.com',
    'https://writtenboard.web.app',
  ]
  if (stagingAuth) frame.push(STAGING_AUTH_ORIGIN)

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]
  if (!demoAuth) directives.push('upgrade-insecure-requests')
  // Next.js / React Refresh eval in `next dev` needs unsafe-eval; keep it out of production.
  const scriptSrc = env.NODE_ENV === 'development'
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.youtube.com https://www.youtube-nocookie.com https://apis.google.com https://www.gstatic.com https://www.google.com/recaptcha/"
    : "script-src 'self' 'unsafe-inline' https://www.youtube.com https://www.youtube-nocookie.com https://apis.google.com https://www.gstatic.com https://www.google.com/recaptcha/"
  directives.push(
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.googleusercontent.com https://storage.googleapis.com",
    "media-src 'self' blob: https://storage.googleapis.com",
    `frame-src ${frame.join(' ')}`,
    `connect-src ${connect.join(' ')}`,
  )
  return directives.join('; ')
}
