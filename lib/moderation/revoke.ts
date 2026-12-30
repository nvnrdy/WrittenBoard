/**
 * Shared rules for permanent revocation (takedown) of submissions.
 *
 * Kept free of Firestore so the admin UI, the moderation API and tests agree on
 * which states can be revoked and what happens to the broadcast queue entry.
 */

/**
 * Submission statuses that can be revoked. These are every status an approved or
 * previously aired item can be in:
 * - approved          - queued, playing, failed, or aired in `record` / `obs` mode
 *                       (those modes keep the submission `approved` and only set lastBroadcastResult)
 * - broadcast         - aired in `rtmp` mode
 * - broadcast_dry_run - played in `dry-run` mode
 * - skipped           - was on air when a moderator pressed Skip
 */
export const REVOCABLE_STATUSES = ['approved', 'broadcast', 'broadcast_dry_run', 'skipped'] as const

export function isRevocableStatus(status: unknown): boolean {
  return typeof status === 'string' && (REVOCABLE_STATUSES as readonly string[]).includes(status)
}

/**
 * Queue statuses that record history and must be preserved on revoke. Anything
 * else (`queued`, `playing`, or an unknown status) is cancelled so it can never
 * be claimed, and so a worker playing it aborts and its completion write is fenced.
 */
const QUEUE_HISTORY_STATUSES = ['played', 'skipped', 'cancelled', 'failed']

/** Returns the queue update a revoke must apply, or null if the entry should be left alone. */
export function planRevokeQueueUpdate(queue: { exists: boolean; status?: unknown }): Record<string, unknown> | null {
  if (!queue.exists) return null
  if (typeof queue.status === 'string' && QUEUE_HISTORY_STATUSES.includes(queue.status)) return null
  return { status: 'cancelled', result: 'revoked' }
}

/** Admin label for a live broadcast queue entry, distinguishing what is on air from what is waiting. */
export function queueStatusLabel(status: unknown): string {
  if (status === 'playing') return 'On air now'
  if (status === 'queued') return 'Queued'
  return typeof status === 'string' && status ? status : 'unknown'
}
