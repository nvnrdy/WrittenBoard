/**
 * Operator decisions for a later restore. This module does not read or write production.
 * The same rules are spelled out in docs/broadcast-ops.md.
 */
export const RECOVERY_TOPICS = [
  'database-media-consistency',
  'revocation-audit-preservation',
  'leases',
  'retained-staged-media',
  'rollback-compatibility',
] as const

export type RecoveryTopic = typeof RECOVERY_TOPICS[number]

export interface RecoveryDecision {
  id: RecoveryTopic
  preserve: string[]
  avoid: string[]
  operator: string
}

export function recoveryDecisions(): RecoveryDecision[] {
  return [
    {
      id: 'database-media-consistency',
      preserve: [
        'submission status is the source of truth',
        'only submissions/{id}/original may be purged by cleanup',
        'non-canonical storagePath values are retained for review',
      ],
      avoid: [
        'do not delete the submission document during cleanup',
        'do not null storagePath before the object delete succeeds',
      ],
      operator: 'Run cleanup as a dry-run and compare wouldDelete with retainedNonCanonical before any live delete. A later live run repairs a delete that succeeded but did not clear storagePath, because a missing object is ignored.',
    },
    {
      id: 'revocation-audit-preservation',
      preserve: [
        'revoked submission status',
        'audit_logs entries',
        'queue rows already marked revoked',
      ],
      avoid: [
        'do not restore a revoked submission to approved from a backup',
        'do not delete audit_logs to make a rollback look clean',
      ],
      operator: 'If media is already gone and status is not revoked, leave it off air and have staff review it. If status is revoked and the canonical object remains, purge only that object and keep the audit entry.',
    },
    {
      id: 'leases',
      preserve: [
        'system/broadcast_worker lease fencing',
        'playing rows until recoverOrphans requeues them',
      ],
      avoid: [
        'do not delete the lease document to force a second worker on air',
        'do not mark a recovered row broadcast',
      ],
      operator: 'Stop every worker, wait for BROADCAST_LEASE_TTL_MS, then start one dry-run worker. Crash recovery requeues a playing item or fails it after BROADCAST_MAX_ATTEMPTS. A revoked row stays revoked.',
    },
    {
      id: 'retained-staged-media',
      preserve: [
        'pending-uploads younger than 24 hours',
        'workers/.work recordings whose names start with record-',
        'staged obs files when Holding was not restored',
      ],
      avoid: [
        'do not mark played_obs when Holding was not restored',
        'do not delete pending-uploads that fail the object-name check',
      ],
      operator: 'The next worker start removes item-, txt-, and obs- scratch files only. Abandoned pending uploads wait for the bounded cleanup. Non-canonical objects stay until a person reviews them.',
    },
    {
      id: 'rollback-compatibility',
      preserve: [
        'Firestore rules that deny client writes',
        'revocation fencing in the worker',
        'played_obs versus broadcast status distinction',
      ],
      avoid: [
        'do not deploy rules that allow client writes',
        'do not roll a worker back onto a revision that can mark broadcast without local delivery',
      ],
      operator: 'Roll the app and the worker back separately. Leave indexes and deny-all client rules in place. After either rollback, dry-run one approved text item and confirm a revoked item is not requeued.',
    },
  ]
}

export function recoveryTopicIds(): RecoveryTopic[] {
  return recoveryDecisions().map((decision) => decision.id)
}
