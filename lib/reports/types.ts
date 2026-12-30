/** Submission fields a moderator needs. Storage paths and account ids are omitted. */
export type ReportSubmissionContext = {
  found: boolean
  type: string | null
  status: string | null
  displayName: string | null
  contentText: string | null
}

export type OpenReport = {
  id: string
  submissionId: string
  reason: string
  details: string
  reporterUid: string
  createdAt: string | null
  submission: ReportSubmissionContext
}
