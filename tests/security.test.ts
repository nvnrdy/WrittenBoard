import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

describe('Firebase security regression checks', () => {
  it('moderation route verifies bearer/session auth and role claim', () => {
    const s = read('app/api/moderation/review/route.ts')
    expect(s).toContain('requireUser')
    expect(s).toContain('isModerator')
    expect(s).not.toContain('x-user-id')
  })

  it('emergency route verifies auth and role claim', () => {
    const s = read('app/api/broadcast/emergency/route.ts')
    expect(s).toContain('requireUser')
    expect(s).toContain('isModerator')
    expect(s).not.toContain('x-user-id')
  })

  it('Firestore rules deny direct writes to protected collections including broadcast_queue', () => {
    const s = read('firestore.rules')
    expect(s).toContain('match /submissions/{id}')
    expect(s).toContain('match /broadcast_queue/{id}')
    expect(s).toMatch(/match \/broadcast_queue\/\{id\}[\s\S]*allow write: if false/)
    expect(s).toContain('match /rate_limits/{uid}')
  })

  it('Storage rules deny all client reads and writes', () => {
    const s = read('storage.rules')
    expect(s).toContain('allow read, write: if false')
    expect(s).not.toContain('request.auth.uid == uid')
  })

  it('uploads are prepared by the server before a signed write URL is issued', () => {
    expect(existsSync(resolve(process.cwd(), 'app/api/uploads/prepare/route.ts'))).toBe(true)
    const s = read('app/api/uploads/prepare/route.ts')
    expect(s).toContain('getSignedUrl')
    expect(s).toContain('signedUploadRequest')
    expect(s).toContain('displayName')
    expect(s).toContain('count >= 3')
    expect(s).toContain('guardUserRequest')
  })

  it('signed uploads pin an exact content-length because Storage rules do not see them', () => {
    const policy = read('lib/media/upload-policy.ts')
    expect(policy).toContain('x-goog-content-length-range')
    expect(policy).toContain('Admin-signed URLs bypass Storage security rules')
    const client = read('app/submit/client.tsx')
    expect(client).toContain('headers: prepared.headers')
    expect(read('storage.cors.json')).toContain('x-goog-content-length-range')
  })

  it('finalization and preview refuse paths the signer did not issue', () => {
    const submissions = read('app/api/submissions/route.ts')
    expect(submissions).toContain('assertOwnedPendingPath')
    expect(submissions).toContain('assertFinalizedUpload')
    expect(submissions).toContain('canonicalSubmissionMediaPath')
    const preview = read('app/api/moderation/preview/route.ts')
    expect(preview).toContain('isCanonicalSubmissionMediaPath')
    expect(preview).toContain('responseType')
    expect(read('app/api/moderation/review/route.ts')).toContain('isCanonicalSubmissionMediaPath')
    expect(read('lib/ops/cleanup.ts')).toContain('isCanonicalSubmissionMediaPath')
    expect(read('lib/ops/cleanup.ts')).toContain('timingSafeEqual')
    expect(read('lib/ops/cleanup-handler.ts')).toContain('assertCleanupHandler')
    expect(read('lib/ops/cleanup-handler.ts')).toContain('cleanupSecretMatches')
    expect(read('app/api/cleanup/media/route.ts')).toContain('handleCleanup')
  })

  it('submission route reserves the rate limit before calling moderation', () => {
    const s = read('app/api/submissions/route.ts')
    const rateIdx = s.indexOf('count >= 3')
    const modIdx = s.indexOf('await moderateText')
    expect(rateIdx).toBeGreaterThan(-1)
    expect(modIdx).toBeGreaterThan(rateIdx)
    expect(s).toContain("status: 'pending_moderation'")
  })

  it('moderation provider fails closed on non-success HTTP responses', () => {
    const s = read('lib/moderation/provider.ts')
    expect(s).toContain('if (!res.ok)')
    expect(s).toContain('pass: false')
  })

  it('session logout revokes refresh tokens', () => {
    const s = read('app/api/auth/session/route.ts')
    expect(s).toContain('revokeRefreshTokens')
    expect(s).toContain('assertSameOrigin')
  })

  it('assertSameOrigin does not trust req.url origin (App Hosting proxy mismatch)', () => {
    const s = read('lib/firebase/server-auth.ts')
    expect(s).toContain('getAllowedOrigins')
    expect(s).toContain('https://writtenboard.com')
    expect(s).toContain('writtenboard--writtenboard.asia-southeast1.hosted.app')
    expect(s).not.toMatch(/origin\s*!==\s*new URL\(req\.url\)\.origin/)
  })

  it('contains no Supabase SDK references in application source', () => {
    const files = [
      'package.json',
      'app/page.tsx',
      'app/admin/page.tsx',
      'app/profile/page.tsx',
      'app/submit/page.tsx',
      'workers/broadcast-worker.ts',
    ]
    for (const f of files) expect(read(f).toLowerCase()).not.toContain('supabase')
    expect(existsSync(resolve(process.cwd(), 'lib/supabase'))).toBe(false)
  })

  it('broadcast worker uses Firebase and never defaults to claiming RTMP success', () => {
    // Behaviour is covered in tests/broadcast-worker.test.ts (config + finish transitions).
    expect(read('workers/broadcast-worker.ts')).toContain('firebase/admin')
    expect(read('workers/broadcast-worker.ts')).toContain('assertWorkerMayStart')
    expect(read('workers/broadcast/config.ts')).toContain("BROADCAST_MODE || 'dry-run'")
    const t = read('workers/broadcast/transitions.ts')
    expect(t).toContain('played_dry_run')
    expect(t).toContain('played_obs')
    expect(t).toContain("if (mode === 'rtmp') return { queueResult: 'broadcast'")
    expect(t).toMatch(/mode === 'obs'[\s\S]*played_obs/)
  })

  it('CSP allows Firebase Auth helper iframes without wildcards or disabling CSP', () => {
    const s = read('next.config.mjs')
    expect(s).toContain("key: 'Content-Security-Policy'")
    expect(s).toContain('https://writtenboard.firebaseapp.com')
    expect(s).toContain('https://writtenboard.web.app')
    expect(s).toContain('https://accounts.google.com')
    expect(s).toMatch(/frame-src[^']*writtenboard\.firebaseapp\.com/)
    expect(s).toContain('https://www.google.com/recaptcha/')
    expect(s).toContain('https://firebaseappcheck.googleapis.com')
    expect(s).not.toContain("frame-src *")
    expect(s).not.toContain("Content-Security-Policy', value: ''")
  })
})
