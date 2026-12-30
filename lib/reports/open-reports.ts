import type { Firestore } from 'firebase-admin/firestore'
import { isSubmissionId } from '@/lib/reports/ids'
import type { OpenReport, ReportSubmissionContext } from '@/lib/reports/types'

const EMPTY_SUBMISSION: ReportSubmissionContext = {
  found: false,
  type: null,
  status: null,
  displayName: null,
  contentText: null,
}

function clip(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, max)
}

function isoTime(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as { toDate: unknown }).toDate === 'function') {
    try {
      return (value as { toDate: () => Date }).toDate().toISOString()
    } catch {
      return null
    }
  }
  return null
}

function submissionContext(data: Record<string, unknown> | undefined): ReportSubmissionContext {
  if (!data) return EMPTY_SUBMISSION
  return {
    found: true,
    type: clip(data.type, 32),
    status: clip(data.status, 64),
    displayName: clip(data.displayName, 80),
    contentText: clip(data.contentText, 500),
  }
}

/**
 * Open reports, oldest first, with submission context for moderators.
 * The submission document is read only after its id is validated.
 * Storage paths, owner ids, and emails are not copied onto the result.
 */
export async function loadOpenReports(db: Firestore, limit = 50): Promise<OpenReport[]> {
  const cap = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 50
  const snap = await db.collection('reports')
    .where('status', '==', 'open')
    .orderBy('createdAt', 'asc')
    .limit(cap)
    .get()

  const items: OpenReport[] = []
  for (const doc of snap.docs) {
    const data = doc.data()
    const rawSubmissionId = typeof data.submissionId === 'string' ? data.submissionId : ''
    const safeTarget = isSubmissionId(rawSubmissionId)
    let submission = { ...EMPTY_SUBMISSION }
    if (safeTarget) {
      const sub = await db.collection('submissions').doc(rawSubmissionId).get()
      submission = sub.exists ? submissionContext(sub.data() as Record<string, unknown>) : { ...EMPTY_SUBMISSION }
    }
    items.push({
      id: doc.id,
      submissionId: safeTarget ? rawSubmissionId : (clip(rawSubmissionId, 80) || ''),
      reason: clip(data.reason, 64) || '',
      details: clip(data.details, 1000) || '',
      reporterUid: clip(data.reporterUid, 128) || '',
      createdAt: isoTime(data.createdAt),
      submission,
    })
  }
  return items
}
