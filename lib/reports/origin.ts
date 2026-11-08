import { assertSameOrigin } from '@/lib/firebase/server-auth'

/**
 * Report mutations accept a bearer ID token or the HttpOnly session cookie.
 * A bearer token is not attached to cross-site requests by the browser.
 * Cookie-authenticated calls use the same allowlisted Origin check as
 * POST /api/auth/session. Do not compare Origin to req.url: on App Hosting
 * that URL is an internal host.
 */
export function assertReportOrigin(req: Request) {
  const header = req.headers.get('authorization') || ''
  if (/^Bearer\s+\S/i.test(header)) return
  assertSameOrigin(req)
}
