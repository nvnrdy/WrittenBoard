import { assertAppCheck } from './app-check-policy'
import { assertCookieAuthenticatedOrigin } from './server-auth'

/**
 * Cookie-authenticated calls must come from an allowlisted Origin.
 * Bearer tokens are not attached to cross-site browser requests.
 * App Check runs after the Origin check so a missing Origin stays a 403.
 */
export async function guardUserRequest(req: Request): Promise<void> {
  assertCookieAuthenticatedOrigin(req)
  await assertAppCheck(req)
}
