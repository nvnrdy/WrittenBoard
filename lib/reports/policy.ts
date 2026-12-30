/** Shared reporting limits. The form, API, and docs all use these values. */
export const REPORTS_PER_DAY = 20
export const REPORT_DETAILS_MAX = 1000
export const REPORT_NOTES_MAX = 1000
export const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000

/** Returned for a new report, a retry, and an unknown submission id. */
export const REPORT_RECEIVED_MESSAGE = 'Report received for review'
