/**
 * CSP for the Next response.
 * The Auth emulator origin is added only for the public demo-loopback build.
 * Production builds keep upgrade-insecure-requests and do not allow that origin.
 */
const DEMO_PROJECT_ID = 'demo-writtenboard'
const DEMO_AUTH_EMULATOR_HOST = '127.0.0.1:9099'
const DEMO_AUTH_EMULATOR_OPT_IN = 'demo-loopback'

function demoAuthEmulatorBuild(env) {
  return env.NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR === DEMO_AUTH_EMULATOR_OPT_IN
    && env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === DEMO_PROJECT_ID
    && env.NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST === DEMO_AUTH_EMULATOR_HOST
}

/**
 * @param {Record<string, string | undefined>} [env]
 */
export function contentSecurityPolicy(env = process.env) {
  const demoAuth = demoAuthEmulatorBuild(env)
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

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]
  if (!demoAuth) directives.push('upgrade-insecure-requests')
  directives.push(
    "script-src 'self' 'unsafe-inline' https://www.youtube.com https://www.youtube-nocookie.com https://apis.google.com https://www.gstatic.com https://www.google.com/recaptcha/",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.googleusercontent.com https://storage.googleapis.com",
    "media-src 'self' blob: https://storage.googleapis.com",
    'frame-src https://www.youtube-nocookie.com https://www.youtube.com https://accounts.google.com https://www.google.com/recaptcha/ https://writtenboard.firebaseapp.com https://writtenboard.web.app',
    `connect-src ${connect.join(' ')}`,
  )
  return directives.join('; ')
}
