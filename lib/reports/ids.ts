/**
 * Submission ids are UUID versions 1–5. They are checked before any Firestore
 * document path is built from caller input.
 */
export const SUBMISSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * Firebase Auth UIDs we will interpolate into a document id.
 * Standard Google/email UIDs are URL-safe; `/` and reserved names are rejected.
 */
const ACTOR_UID_RE = /^[A-Za-z0-9_-]{1,128}$/

export function isSubmissionId(id: string): boolean {
  return SUBMISSION_ID_RE.test(id)
}

export function isSafeActorUid(uid: string): boolean {
  if (!ACTOR_UID_RE.test(uid)) return false
  if (/^__.*__$/.test(uid)) return false
  return true
}

function isSafeDocId(id: string): boolean {
  if (id.length < 1 || id.length > 700) return false
  if (id === '.' || id === '..') return false
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return false
  if (/^__.*__$/.test(id)) return false
  return true
}

/** `{uid}_{submissionId}`. Null when either part is unsafe to use as a path. */
export function reportDocId(uid: string, submissionId: string): string | null {
  if (!isSafeActorUid(uid) || !isSubmissionId(submissionId)) return null
  const id = `${uid}_${submissionId}`
  return isSafeDocId(id) ? id : null
}

export function isReportDocId(id: string): boolean {
  if (typeof id !== 'string' || !isSafeDocId(id) || id.length < 38) return false
  if (id.charAt(id.length - 37) !== '_') return false
  const uid = id.slice(0, -37)
  const submissionId = id.slice(-36)
  return reportDocId(uid, submissionId) === id
}

/** Daily report counter document. Separate from the submission rate-limit doc. */
export function rateLimitDocId(uid: string): string | null {
  if (!isSafeActorUid(uid)) return null
  const id = `${uid}_reports`
  return isSafeDocId(id) ? id : null
}

/** Prefill only a real submission id. Anything else becomes an empty field. */
export function sanitizeSubmissionTarget(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return isSubmissionId(trimmed) ? trimmed : ''
}
