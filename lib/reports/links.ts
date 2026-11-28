import { isSubmissionId } from '@/lib/reports/ids'

/**
 * Public entry point for reporting.
 * Signed-out visitors go to sign-in, and the submission id is not placed in that URL.
 * A signed-in visitor with a validated on-air id opens the form for that submission.
 */
export function publicReportHref(signedIn: boolean, submissionId?: string | null): string {
  if (!signedIn) return '/auth'
  if (submissionId && isSubmissionId(submissionId)) return `/report?submission=${submissionId}`
  return '/report'
}
