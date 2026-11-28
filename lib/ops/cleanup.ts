/**
 * Bounded media cleanup planner. Deletes nothing by itself.
 * Submission documents, audit logs, reports, and non-canonical objects stay.
 */
import { timingSafeEqual } from 'node:crypto'
import { isCanonicalSubmissionMediaPath, isPendingUploadObjectName } from '../media/upload-policy'

export const REJECTED_MEDIA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const PENDING_UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000
export const CLEANUP_SUBMISSION_LIMIT = 100
export const CLEANUP_PENDING_LIMIT = 200

const ELIGIBLE_STATUS = new Set(['rejected', 'revoked'])

export interface CleanupSubmission {
  id: string
  status: unknown
  updatedAtMs: number
  storagePath: unknown
}

export interface CleanupPendingObject {
  name: string
  timeCreatedMs: number
}

export interface CleanupPlan {
  deleteSubmissions: Array<{ id: string; path: string }>
  retainSubmissions: Array<{ id: string; reason: string }>
  deletePending: string[]
  retainPending: Array<{ name: string; reason: string }>
  truncated: boolean
  scannedRejected: number
}

export function cleanupSecretMatches(secret: string | undefined, header: string | null): boolean {
  if (!secret || !header) return false
  const left = Buffer.from(secret)
  const right = Buffer.from(header)
  if (left.length === 0 || left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** Job secret wins. Otherwise only a moderator may proceed. */
export function cleanupActor(input: { secretOk: boolean; moderator: boolean }): 'job' | 'staff' | null {
  if (input.secretOk) return 'job'
  if (input.moderator) return 'staff'
  return null
}

export function parseCleanupDryRun(rawBody: string, search: string): boolean {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const flag = params.get('dryRun')
  if (flag === '1' || flag === 'true') return true
  if (!rawBody.trim()) return false
  if (rawBody.length > 4096) throw Object.assign(new Error('Invalid JSON'), { status: 400 })
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  return (parsed as { dryRun?: unknown }).dryRun === true
}

export function planMediaCleanup(input: {
  submissions: CleanupSubmission[]
  pending: CleanupPendingObject[]
  nowMs: number
}): CleanupPlan {
  const truncated = input.submissions.length > CLEANUP_SUBMISSION_LIMIT
    || input.pending.length > CLEANUP_PENDING_LIMIT
  const submissions = input.submissions.slice(0, CLEANUP_SUBMISSION_LIMIT)
  const pending = input.pending.slice(0, CLEANUP_PENDING_LIMIT)
  const deleteSubmissions: Array<{ id: string; path: string }> = []
  const retainSubmissions: Array<{ id: string; reason: string }> = []
  let scannedRejected = 0

  for (const extra of input.submissions.slice(CLEANUP_SUBMISSION_LIMIT)) {
    retainSubmissions.push({ id: extra.id, reason: 'over_limit' })
  }
  for (const row of submissions) {
    if (typeof row.status !== 'string' || !ELIGIBLE_STATUS.has(row.status)) {
      retainSubmissions.push({ id: row.id, reason: 'status_not_eligible' })
      continue
    }
    scannedRejected++
    if (!Number.isFinite(row.updatedAtMs)) {
      retainSubmissions.push({ id: row.id, reason: 'missing_timestamp' })
      continue
    }
    if (row.updatedAtMs > input.nowMs - REJECTED_MEDIA_RETENTION_MS) {
      retainSubmissions.push({ id: row.id, reason: 'too_recent' })
      continue
    }
    if (!isCanonicalSubmissionMediaPath(row.storagePath, row.id)) {
      retainSubmissions.push({ id: row.id, reason: 'non_canonical_path' })
      continue
    }
    deleteSubmissions.push({ id: row.id, path: row.storagePath })
  }

  const deletePending: string[] = []
  const retainPending: Array<{ name: string; reason: string }> = []
  for (const extra of input.pending.slice(CLEANUP_PENDING_LIMIT)) {
    retainPending.push({ name: extra.name, reason: 'over_limit' })
  }
  for (const file of pending) {
    if (!isPendingUploadObjectName(file.name)) {
      retainPending.push({ name: file.name, reason: 'invalid_name' })
      continue
    }
    if (!Number.isFinite(file.timeCreatedMs) || file.timeCreatedMs <= 0) {
      retainPending.push({ name: file.name, reason: 'missing_timestamp' })
      continue
    }
    if (file.timeCreatedMs > input.nowMs - PENDING_UPLOAD_RETENTION_MS) {
      retainPending.push({ name: file.name, reason: 'too_recent' })
      continue
    }
    deletePending.push(file.name)
  }

  return {
    deleteSubmissions,
    retainSubmissions,
    deletePending,
    retainPending,
    truncated,
    scannedRejected,
  }
}

export interface CleanupResult {
  ok: true
  dryRun: boolean
  deletedObjects: number
  wouldDelete: number
  scannedRejected: number
  retainedNonCanonical: number
  truncated: boolean
}

/**
 * Dry-run returns the plan and calls no dependency.
 * A live run deletes the object before clearing storagePath, and writes one audit record at the end.
 * It never changes submission status, so a revoke and its audit history stay in place.
 */
export async function executeMediaCleanup(
  plan: CleanupPlan,
  deps: {
    deleteObject: (path: string) => Promise<void>
    markPurged: (id: string) => Promise<void>
    writeAudit: (meta: Record<string, unknown>) => Promise<void>
  },
  opts: { dryRun: boolean },
): Promise<CleanupResult> {
  const wouldDelete = plan.deleteSubmissions.length + plan.deletePending.length
  const retainedNonCanonical = plan.retainSubmissions.filter((row) => row.reason === 'non_canonical_path').length
  const summary = {
    ok: true as const,
    dryRun: opts.dryRun,
    deletedObjects: 0,
    wouldDelete,
    scannedRejected: plan.scannedRejected,
    retainedNonCanonical,
    truncated: plan.truncated,
  }
  if (opts.dryRun) return summary

  let deletedObjects = 0
  for (const item of plan.deleteSubmissions) {
    await deps.deleteObject(item.path)
    await deps.markPurged(item.id)
    deletedObjects++
  }
  for (const name of plan.deletePending) {
    await deps.deleteObject(name)
    deletedObjects++
  }
  await deps.writeAudit({
    action: 'media_cleanup',
    deletedObjects,
    scannedRejected: plan.scannedRejected,
    retainedNonCanonical,
    dryRun: false,
  })
  return { ...summary, dryRun: false, deletedObjects }
}
