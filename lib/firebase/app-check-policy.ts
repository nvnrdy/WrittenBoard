/**
 * Server App Check policy.
 *
 * `off` (default) keeps local, emulator, and current deploys working before a
 * reCAPTCHA site key exists. `monitor` logs missing or invalid tokens and
 * still allows the request. `enforce` rejects them. Any other value fails
 * closed as `enforce` so a typo cannot turn the check off.
 *
 * Public launch should set APP_CHECK_MODE=enforce after
 * NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY is live. Tokens are never logged.
 */
export type AppCheckMode = 'off' | 'monitor' | 'enforce'

type Env = Record<string, string | undefined>

export function appCheckMode(env: Env = process.env): AppCheckMode {
  const raw = (env.APP_CHECK_MODE ?? 'off').trim().toLowerCase()
  if (raw === 'off' || raw === 'monitor' || raw === 'enforce') return raw
  return 'enforce'
}

async function verifyWithAdmin(token: string): Promise<void> {
  const { getAppCheck } = await import('firebase-admin/app-check')
  const { getAdminApp } = await import('./admin')
  await getAppCheck(getAdminApp()).verifyToken(token)
}

export async function assertAppCheck(
  req: Request,
  deps?: {
    mode?: AppCheckMode
    verify?: (token: string) => Promise<void>
  },
): Promise<void> {
  const mode = deps?.mode ?? appCheckMode()
  if (mode === 'off') return
  const token = (req.headers.get('x-firebase-appcheck') || '').trim()
  const verify = deps?.verify ?? verifyWithAdmin
  if (!token || token.length > 4096) {
    if (mode === 'enforce') throw Object.assign(new Error('App Check required'), { status: 401 })
    console.warn('[app-check]', JSON.stringify({ result: 'missing' }))
    return
  }
  try {
    await verify(token)
  } catch {
    if (mode === 'enforce') throw Object.assign(new Error('App Check required'), { status: 401 })
    console.warn('[app-check]', JSON.stringify({ result: 'invalid' }))
  }
}
