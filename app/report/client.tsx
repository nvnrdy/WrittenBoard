'use client'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { firebaseAuthReady } from '@/lib/firebase/client'
import { clientApiHeaders } from '@/lib/firebase/api-headers'
import { initAppCheck } from '@/lib/firebase/app-check'
import { AppHeader } from '@/components/app-shell/AppHeader'
import { isSubmissionId, sanitizeSubmissionTarget } from '@/lib/reports/ids'
import { REPORT_DETAILS_MAX, REPORT_RECEIVED_MESSAGE, REPORTS_PER_DAY } from '@/lib/reports/policy'
import { REPORT_REASON_LABELS, REPORT_REASONS } from '@/lib/validation'
import '@/components/app-shell/app-shell.css'

type Phase = 'idle' | 'pending' | 'success' | 'error'

export default function ReportClient({
  isStaff,
  initialSubmissionId,
}: {
  isStaff?: boolean
  initialSubmissionId: string
}) {
  const [submissionId, setSubmissionId] = useState(() => sanitizeSubmissionTarget(initialSubmissionId))
  const [reason, setReason] = useState('')
  const [details, setDetails] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState('')

  useEffect(() => { void initAppCheck() }, [])

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (phase === 'pending') return
    setError('')

    const target = submissionId.trim()
    if (!isSubmissionId(target)) {
      setPhase('error')
      setError('Enter a valid submission ID.')
      return
    }
    if (!REPORT_REASONS.includes(reason as (typeof REPORT_REASONS)[number])) {
      setPhase('error')
      setError('Choose a reason.')
      return
    }
    if (details.trim().length > REPORT_DETAILS_MAX) {
      setPhase('error')
      setError(`Details must be ${REPORT_DETAILS_MAX} characters or fewer.`)
      return
    }

    setPhase('pending')
    try {
      const token = await (await firebaseAuthReady()).currentUser?.getIdToken()
      if (!token) throw new Error('Sign in again to continue')
      const res = await fetch('/api/reports', {
        method: 'POST',
        headers: await clientApiHeaders(token),
        body: JSON.stringify({
          submission_id: target,
          reason,
          ...(details.trim() ? { details: details.trim() } : {}),
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : 'Could not submit report')
      setSubmissionId('')
      setReason('')
      setDetails('')
      setPhase('success')
    } catch (err: unknown) {
      setPhase('error')
      setError(err instanceof Error ? err.message : 'Could not submit report')
    }
  }

  return (
    <div className="wa">
      <AppHeader signedIn isStaff={isStaff} />
      <main className="wa-main wa-main-narrow">
        <h1 className="wa-page-title">Report content</h1>
        <p className="wa-lead">
          Tell moderators about a submission that breaks the{' '}
          <Link href="/guidelines">Community Guidelines</Link>.
          You need its submission ID. Signed-in members can send up to {REPORTS_PER_DAY} reports a day.
          Sending the same submission again does not create a second report.
        </p>

        {phase === 'success' ? (
          <div className="wa-card" style={{ marginTop: 20 }} role="status">
            <h2>{REPORT_RECEIVED_MESSAGE}</h2>
            <p>
              Moderators will review it. We do not confirm whether that submission exists, this report is not shown on your profile, and your account email is not shared.
            </p>
            <button type="button" className="wa-btn wa-btn-primary" onClick={() => { setPhase('idle'); setError('') }}>
              Report another
            </button>
          </div>
        ) : (
          <form className="wa-card" style={{ marginTop: 20 }} onSubmit={onSubmit} noValidate aria-busy={phase === 'pending'}>
            <div className="wa-field">
              <label htmlFor="submission-id">Submission ID</label>
              <input
                id="submission-id"
                value={submissionId}
                onChange={(e) => setSubmissionId(e.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                maxLength={80}
                required
                aria-required="true"
                aria-invalid={phase === 'error' && error.startsWith('Enter a valid submission') ? true : undefined}
                aria-describedby="submission-id-hint"
                disabled={phase === 'pending'}
              />
              <p id="submission-id-hint" className="wa-field-hint">
                The ID of the submission you want reviewed. It looks like a UUID.
              </p>
            </div>

            <div className="wa-field">
              <label htmlFor="report-reason">Reason</label>
              <select
                id="report-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                required
                aria-required="true"
                disabled={phase === 'pending'}
              >
                <option value="">Choose a reason</option>
                {REPORT_REASONS.map((value) => (
                  <option key={value} value={value}>{REPORT_REASON_LABELS[value]}</option>
                ))}
              </select>
            </div>

            <div className="wa-field">
              <label htmlFor="report-details">Details</label>
              <textarea
                id="report-details"
                value={details}
                onChange={(e) => setDetails(e.target.value)}
                rows={5}
                maxLength={REPORT_DETAILS_MAX}
                disabled={phase === 'pending'}
                aria-describedby="report-details-hint"
                placeholder="Optional. What should a moderator look at?"
              />
              <p id="report-details-hint" className="wa-field-hint">
                Optional. {details.length}/{REPORT_DETAILS_MAX} characters. Do not include passwords or private account data.
              </p>
            </div>

            {phase === 'pending' && <p role="status" className="wa-status">Sending report…</p>}
            {phase === 'error' && (
              <p role="alert" className="wa-status wa-status-err">
                {error}{' '}
                {error.includes('Sign in') && <Link href="/auth">Sign in</Link>}
              </p>
            )}

            <div className="wa-row">
              <button type="submit" className="wa-btn wa-btn-primary" disabled={phase === 'pending'}>
                {phase === 'pending' ? 'Sending report…' : 'Submit report'}
              </button>
              <Link href="/guidelines" className="wa-btn">Guidelines</Link>
            </div>
          </form>
        )}
      </main>
    </div>
  )
}
