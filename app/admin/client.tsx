'use client'
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { firebaseAuthReady } from '@/lib/firebase/client'
import { clientApiHeaders } from '@/lib/firebase/api-headers'
import { initAppCheck } from '@/lib/firebase/app-check'
import { AppHeader } from '@/components/app-shell/AppHeader'
import '@/components/app-shell/app-shell.css'
import { isRevocableStatus, queueStatusLabel } from '@/lib/moderation/revoke'
import { submissionStatusLabel } from '@/lib/submissions/status-label'
import { isReportDocId } from '@/lib/reports/ids'
import { REPORT_NOTES_MAX } from '@/lib/reports/policy'
import type { OpenReport } from '@/lib/reports/types'
import { REPORT_REASON_LABELS } from '@/lib/validation'

type Item = Record<string, unknown> & { id: string; type?: string; displayName?: string; contentText?: string; durationSeconds?: number | null; mediaReviewedAt?: string | null; status?: string; submissionId?: string; reason?: string; details?: string; lastBroadcastResult?: string | null }

type Action = 'approve' | 'reject' | 'revoke' | 'mark_media_reviewed'

const SUBMISSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type ConfirmState = {
  title: string
  body: string
  confirmLabel: string
  danger?: boolean
  notes?: boolean
  /** Receives the notes/duration typed in the panel at the moment Confirm is pressed. */
  onConfirm: (input: { reason: string; duration: string }) => Promise<void>
}

export default function AdminClient({
  role,
  pending,
  queue,
  reports,
  reportsError = null,
  revocable = [],
  revocableError = null,
  queueError = null,
}: {
  user: { uid: string; email?: string | null }
  role: string
  pending: Item[]
  queue: Item[]
  reports: OpenReport[]
  reportsError?: string | null
  revocable?: Item[]
  revocableError?: string | null
  queueError?: string | null
}) {
  const router = useRouter()
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [selected, setSelected] = useState<Item | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [reason, setReason] = useState('')
  const [duration, setDuration] = useState('')
  const [panel, setPanel] = useState<'review' | 'notes'>('review')
  const [confirmError, setConfirmError] = useState('')
  const [revokeId, setRevokeId] = useState('')
  // Submission ids revoked in this session, hidden until the server data refreshes.
  const [revoked, setRevoked] = useState<string[]>([])

  useEffect(() => { void initAppCheck() }, [])

  async function call(path: string, body: Record<string, unknown>) {
    const token = await (await firebaseAuthReady()).currentUser?.getIdToken()
    if (!token) throw new Error('Sign in again to continue')
    const r = await fetch(path, {
      method: 'POST',
      headers: await clientApiHeaders(token),
      body: JSON.stringify(body),
    })
    const j = await r.json()
    if (!r.ok) throw new Error(j.error || 'Request failed')
    return j
  }

  function openAct(id: string, action: Action, item?: Item) {
    setSelected(item || pending.find((p) => p.id === id) || null)
    setReason('')
    setConfirmError('')
    setDuration(item?.durationSeconds != null ? String(item.durationSeconds) : '')
    setPanel('notes')
    setConfirm({
      title: actionLabel(action),
      body: actionBody(action),
      confirmLabel: actionLabel(action),
      danger: action === 'reject' || action === 'revoke',
      onConfirm: async ({ reason, duration }) => {
        const body: Record<string, unknown> = { submission_id: id, action, reason: reason.trim() }
        if (action === 'mark_media_reviewed' && item?.type === 'video' && item.durationSeconds == null) {
          const durationSeconds = Number(duration)
          if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 15) {
            throw new Error('Duration must be a number between 0 and 15')
          }
          body.durationSeconds = durationSeconds
        }
        setBusy(id)
        setMessage('')
        try {
          const j = await call('/api/moderation/review', body)
          if (action === 'revoke') {
            setRevoked((ids) => [...ids, id])
            setSelected(null)
            setPreviewUrl(null)
            setPanel('review')
            setRevokeId('')
            setMessage(j.alreadyRevoked
              ? `Submission ${id} was already revoked. Any remaining live queue entry has been cancelled.`
              : `Submission ${id} revoked. It is off air (if it was playing) and can never be queued or broadcast again.`)
            router.refresh()
          } else {
            location.reload()
          }
        } finally {
          setBusy('')
        }
      },
    })
  }

  async function preview(item: Item) {
    setBusy(item.id)
    setMessage('')
    setPreviewUrl(null)
    setPanel('review')
    setConfirm(null)
    try {
      const j = await call('/api/moderation/preview', { submission_id: item.id })
      setSelected({ ...item, preview: j })
      if (j.previewUrl) setPreviewUrl(j.previewUrl)
    } catch (e: unknown) {
      setMessage(e instanceof Error ? e.message : 'Preview failed')
    } finally {
      setBusy('')
    }
  }

  function askEmergency(action: string) {
    setConfirm({
      title: `Confirm ${action.replace(/_/g, ' ')}`,
      body: 'This writes an emergency control the broadcast worker will apply on its next poll.',
      confirmLabel: 'Confirm',
      danger: action !== 'resume_ugc',
      onConfirm: async () => {
        setBusy(action)
        try {
          await call('/api/broadcast/emergency', { action })
          setMessage(`${action} saved. The broadcast worker will apply it on the next poll.`)
        } finally {
          setBusy('')
        }
      },
    })
  }

  function askReport(report: OpenReport, status: 'resolved' | 'dismissed') {
    if (!isReportDocId(report.id)) {
      setMessage('This report cannot be updated.')
      return
    }
    setSelected(null)
    setPreviewUrl(null)
    setPanel('review')
    setReason('')
    setConfirmError('')
    setDuration('')
    const resolving = status === 'resolved'
    setConfirm({
      title: resolving ? 'Resolve report' : 'Dismiss report',
      body: `Submission ${report.submissionId || 'unknown'}. This records a moderator decision and an audit entry. It does not remove the submission from the air. Use Revoke to take content down.`,
      confirmLabel: resolving ? 'Resolve' : 'Dismiss',
      danger: !resolving,
      notes: true,
      onConfirm: async ({ reason: note }) => {
        const notes = note.trim()
        if (notes.length > REPORT_NOTES_MAX) throw new Error(`Notes must be ${REPORT_NOTES_MAX} characters or fewer`)
        setBusy(report.id)
        setMessage('')
        try {
          await call(`/api/reports/${encodeURIComponent(report.id)}`, { status, notes })
          location.reload()
        } finally {
          setBusy('')
        }
      },
    })
  }

  function askCleanup() {
    setConfirm({
      title: 'Run media cleanup',
      body: 'Deletes rejected or revoked canonical media older than 30 days and abandoned pending uploads older than 24 hours, at most 100 submissions and 200 pending objects. A dry-run response deletes nothing.',
      confirmLabel: 'Run cleanup',
      onConfirm: async () => {
        setBusy('cleanup')
        try {
          const j = await call('/api/cleanup/media', {})
          setMessage(j.dryRun
            ? `Cleanup dry-run: would remove ${j.wouldDelete} objects. Nothing was deleted.`
            : `Cleanup removed ${j.deletedObjects} objects.`)
        } finally {
          setBusy('')
        }
      },
    })
  }

  async function runConfirm() {
    if (!confirm) return
    setConfirmError('')
    try {
      await confirm.onConfirm({ reason, duration })
      setConfirm(null)
    } catch (e: unknown) {
      const text = e instanceof Error ? e.message : 'Action failed'
      setConfirmError(text)
      setMessage(text)
    }
  }

  function askRevokeById() {
    const id = revokeId.trim()
    if (!SUBMISSION_ID.test(id)) {
      setMessage('Enter a valid submission ID to revoke.')
      return
    }
    openAct(id, 'revoke', revocable.find((r) => r.id === id) || { id })
  }

  const revocableItems = revocable.filter((r) => !revoked.includes(r.id) && isRevocableStatus(r.status))
  const revoking = !!confirm && confirm.title === 'Revoke' && !!selected && busy === selected.id

  return (
    <div className="wa">
      <AppHeader signedIn isStaff />
      <main className="wa-main">
        <div className="wa-row" style={{ justifyContent: 'space-between' }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 32 }}>Ops console</h1>
            <p className="wa-lead">Signed in as {role}. Media stays private until you preview and approve.</p>
          </div>
          <div className="wa-row">
            <button type="button" className="wa-btn" disabled={!!busy} onClick={() => askEmergency('skip_current')}>Skip current</button>
            <button type="button" className="wa-btn wa-btn-danger" disabled={!!busy} onClick={() => askEmergency('pause_ugc')}>Pause UGC</button>
            <button type="button" className="wa-btn wa-btn-ok" disabled={!!busy} onClick={() => askEmergency('resume_ugc')}>Resume UGC</button>
            <button type="button" className="wa-btn" disabled={!!busy} onClick={askCleanup}>Cleanup</button>
          </div>
        </div>
        {message && <p role="status" className="wa-status">{message}</p>}

        <div className="wa-grid-2" style={{ marginTop: 20 }}>
          <section>
            <div className="wa-card">
              <h2 style={{ margin: 0, fontSize: 20 }}>Pending moderation ({pending.length})</h2>
              <p className="wa-muted">Automated image/video checks are fail-closed — every media item needs a human review.</p>
              <div className="wa-list">
                {pending.map((s) => (
                  <div key={s.id} className="wa-item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <div className="wa-row" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <b>{s.type}</b> by @{String(s.displayName || 'unknown')}
                        <div className="wa-muted">{s.contentText?.slice(0, 140)}</div>
                        {s.type !== 'text' && (
                          <div className="wa-muted">
                            duration: {s.durationSeconds ?? 'n/a'} · media reviewed: {s.mediaReviewedAt ? 'yes' : 'no'}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="wa-row">
                      <button type="button" className="wa-btn" disabled={!!busy} onClick={() => preview(s)}>Preview</button>
                      {s.type !== 'text' && (
                        <button type="button" className="wa-btn" disabled={!!busy} onClick={() => openAct(s.id, 'mark_media_reviewed', s)}>Mark reviewed</button>
                      )}
                      <button type="button" className="wa-btn wa-btn-ok" disabled={!!busy} onClick={() => openAct(s.id, 'approve', s)}>Approve</button>
                      <button type="button" className="wa-btn wa-btn-danger" disabled={!!busy} onClick={() => openAct(s.id, 'reject', s)}>Reject</button>
                    </div>
                  </div>
                ))}
                {pending.length === 0 && <p className="wa-muted">No pending items.</p>}
              </div>
            </div>

            <div className="wa-card" style={{ marginTop: 16 }}>
              <h2 id="open-reports-title" style={{ margin: 0, fontSize: 20 }}>Open reports ({reports.length})</h2>
              <p className="wa-muted">Resolve or dismiss records an audit entry. It does not take the submission off air.</p>
              {reportsError && <p role="alert" className="wa-status">{reportsError}</p>}
              <div className="wa-list" aria-labelledby="open-reports-title">
                {reports.map((r) => (
                  <div key={r.id} className="wa-item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <div>
                      <b>{reasonLabel(r.reason)}</b>
                      <div className="wa-muted">Submission {r.submissionId || 'unknown'}</div>
                      <ReportContext report={r} />
                      <div className="wa-muted">{r.details || 'No details'}</div>
                      <div className="wa-muted">
                        Reporter {r.reporterUid || 'unknown'}
                        {r.createdAt ? ` · ${r.createdAt.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')}` : ''}
                      </div>
                    </div>
                    <div className="wa-row">
                      {r.submission.found && (
                        <button
                          type="button"
                          className="wa-btn"
                          disabled={!!busy}
                          onClick={() => preview({
                            id: r.submissionId,
                            type: r.submission.type || undefined,
                            contentText: r.submission.contentText || undefined,
                            status: r.submission.status || undefined,
                            displayName: r.submission.displayName || undefined,
                          })}
                        >
                          Preview
                        </button>
                      )}
                      <button type="button" className="wa-btn wa-btn-ok" disabled={!!busy} onClick={() => askReport(r, 'resolved')}>Resolve</button>
                      <button type="button" className="wa-btn" disabled={!!busy} onClick={() => askReport(r, 'dismissed')}>Dismiss</button>
                    </div>
                  </div>
                ))}
                {reports.length === 0 && !reportsError && <p className="wa-muted">No open reports.</p>}
              </div>
            </div>

            <div className="wa-card" style={{ marginTop: 16 }}>
              <h2 style={{ margin: 0, fontSize: 20 }}>Approved &amp; aired ({revocableItems.length})</h2>
              <p className="wa-muted">
                Revoke is a permanent takedown: the item leaves the queue, goes off air immediately if it is playing, its media is deleted, and it can never be broadcast again.
              </p>
              {revocableError && <p role="alert" className="wa-status">{revocableError}</p>}
              <div className="wa-list">
                {revocableItems.map((s) => (
                  <div key={s.id} className="wa-item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <div>
                      <b>{s.type}</b> by @{String(s.displayName || 'unknown')} · {submissionStatusLabel(s.status)}
                      {s.lastBroadcastResult ? <span className="wa-muted"> · last result: {String(s.lastBroadcastResult)}</span> : null}
                      <div className="wa-muted">{s.contentText?.slice(0, 140)}</div>
                    </div>
                    <div className="wa-row">
                      <button type="button" className="wa-btn" disabled={!!busy} onClick={() => preview(s)}>Preview</button>
                      <button type="button" className="wa-btn wa-btn-danger" disabled={!!busy} onClick={() => openAct(s.id, 'revoke', s)}>
                        {busy === s.id ? 'Revoking…' : 'Revoke'}
                      </button>
                    </div>
                  </div>
                ))}
                {revocableItems.length === 0 && !revocableError && <p className="wa-muted">No approved or aired items.</p>}
              </div>
              <div className="wa-field" style={{ marginTop: 12 }}>
                <label htmlFor="revoke-id">Revoke by submission ID</label>
                <div className="wa-row">
                  <input id="revoke-id" value={revokeId} onChange={(e) => setRevokeId(e.target.value)} placeholder="Submission ID" autoComplete="off" />
                  <button type="button" className="wa-btn wa-btn-danger" disabled={!!busy || !revokeId.trim()} onClick={askRevokeById}>Revoke…</button>
                </div>
              </div>
            </div>
          </section>

          <aside>
            <div className="wa-card">
              <h2 style={{ margin: 0, fontSize: 20 }}>Broadcast queue</h2>
              <p className="wa-muted">Whatever is on air is listed first. Revoke takes it off air immediately.</p>
              {queueError && <p role="alert" className="wa-status">{queueError}</p>}
              <div className="wa-list">
                {queue.map((q) => {
                  const submissionId = String(q.submissionId || q.id)
                  const isRevoked = revoked.includes(submissionId)
                  const onAir = q.status === 'playing' && !isRevoked
                  return (
                    <div key={q.id} className="wa-item" style={{ fontSize: 13 }} data-queue-status={String(q.status)}>
                      <span>
                        {onAir && <b>On air · </b>}
                        {String(q.type || submissionId)} — @{String(q.displayName || '')}
                      </span>
                      <span className="wa-row">
                        <span className="wa-muted">{isRevoked ? 'revoked' : queueStatusLabel(q.status)}</span>
                        {!isRevoked && (
                          <button
                            type="button"
                            className="wa-btn wa-btn-danger"
                            disabled={!!busy}
                            aria-label={`Revoke ${q.status === 'playing' ? 'on-air' : 'queued'} submission ${submissionId}`}
                            onClick={() => openAct(submissionId, 'revoke', { ...q, id: submissionId })}
                          >
                            {busy === submissionId ? 'Revoking…' : 'Revoke'}
                          </button>
                        )}
                      </span>
                    </div>
                  )
                })}
                {queue.length === 0 && !queueError && <p className="wa-muted">Queue is empty.</p>}
              </div>
            </div>

            {selected && (
              <div className="wa-card" style={{ marginTop: 16 }}>
                <div className="wa-row" style={{ justifyContent: 'space-between' }}>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Review panel</h2>
                  <button type="button" className="wa-btn" onClick={() => { setSelected(null); setPreviewUrl(null); setConfirm(null); setPanel('review') }}>Close</button>
                </div>
                {panel === 'review' && (
                  <>
                    {previewUrl && selected.type === 'image' && <img src={previewUrl} alt="Submission preview" className="wa-preview" />}
                    {previewUrl && selected.type === 'video' && <video src={previewUrl} controls className="wa-preview" />}
                    {selected.type === 'text' && <p style={{ whiteSpace: 'pre-wrap', marginTop: 12 }}>{String(selected.contentText || '')}</p>}
                    <p className="wa-muted" style={{ marginTop: 12 }}>
                      {selected.id} · {String(selected.status || '')} · duration {selected.durationSeconds ?? 'n/a'}
                    </p>
                  </>
                )}
                {panel === 'notes' && confirm && (
                  <div style={{ marginTop: 12 }}>
                    <h3 style={{ margin: '0 0 8px', fontSize: 16 }}>{confirm.title}</h3>
                    <p className="wa-muted">{confirm.body}</p>
                    {confirm.title === 'Revoke' && <p className="wa-muted">Submission {selected.id}</p>}
                    <div className="wa-field">
                      <label htmlFor="reason">Notes / reason</label>
                      <textarea id="reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="Optional for approve; recommended for reject and revoke" />
                    </div>
                    {confirm.title.includes('Mark media') && selected?.type === 'video' && selected.durationSeconds == null && (
                      <div className="wa-field">
                        <label htmlFor="duration">Verified duration (seconds, max 15)</label>
                        <input id="duration" type="number" min={0.1} max={15} step={0.1} value={duration} onChange={(e) => setDuration(e.target.value)} />
                      </div>
                    )}
                    {confirmError && <p role="alert" className="wa-status">{confirmError}</p>}
                    <div className="wa-row">
                      <button type="button" className="wa-btn" disabled={!!busy} onClick={() => { setConfirm(null); setConfirmError(''); setPanel('review') }}>Cancel</button>
                      <button type="button" className={`wa-btn ${confirm.danger ? 'wa-btn-danger' : 'wa-btn-ok'}`} disabled={!!busy} onClick={runConfirm}>
                        {revoking ? 'Revoking…' : confirm.confirmLabel}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </aside>
        </div>

        {confirm && !selected && (
          <div className="wa-card" style={{ marginTop: 16, maxWidth: 480 }}>
            <h2 style={{ margin: 0, fontSize: 20 }}>{confirm.title}</h2>
            <p className="wa-lead">{confirm.body}</p>
            {confirm.notes && (
              <div className="wa-field">
                <label htmlFor="report-notes">Notes</label>
                <textarea
                  id="report-notes"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={3}
                  maxLength={REPORT_NOTES_MAX}
                  aria-describedby="report-notes-hint"
                  placeholder="Optional context for the audit log"
                />
                <p id="report-notes-hint" className="wa-field-hint">
                  Optional. {reason.trim().length}/{REPORT_NOTES_MAX} characters. Stored with the audit entry.
                </p>
              </div>
            )}
            {confirmError && <p role="alert" className="wa-status wa-status-err">{confirmError}</p>}
            <div className="wa-row" style={{ marginTop: 12 }}>
              <button type="button" className="wa-btn" onClick={() => setConfirm(null)}>Cancel</button>
              <button type="button" className={`wa-btn ${confirm.danger ? 'wa-btn-danger' : 'wa-btn-primary'}`} disabled={!!busy} onClick={runConfirm}>
                {confirm.notes && busy ? 'Saving…' : confirm.confirmLabel}
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}

function reasonLabel(reason: string) {
  if (reason in REPORT_REASON_LABELS) return REPORT_REASON_LABELS[reason as keyof typeof REPORT_REASON_LABELS]
  return reason || 'Report'
}

function ReportContext({ report }: { report: OpenReport }) {
  const sub = report.submission
  if (!sub.found) return <div className="wa-muted">Submission is not available.</div>
  return (
    <div>
      <div>
        {sub.type || 'submission'} by @{sub.displayName || 'unknown'}
        {sub.status ? ` · ${submissionStatusLabel(sub.status)}` : ''}
      </div>
      {sub.contentText
        ? <div className="wa-muted" style={{ whiteSpace: 'pre-wrap' }}>{sub.contentText}</div>
        : <div className="wa-muted">No text on this submission. Use Preview for media.</div>}
    </div>
  )
}

function actionLabel(action: string) {
  if (action === 'approve') return 'Approve'
  if (action === 'reject') return 'Reject'
  if (action === 'revoke') return 'Revoke'
  return 'Mark media reviewed'
}

function actionBody(action: string) {
  if (action === 'approve') return 'Approved items enter the broadcast queue. Confirm you reviewed the content.'
  if (action === 'reject') return 'Rejected submissions will not air. Media is retained until the cleanup job runs.'
  if (action === 'mark_media_reviewed') return 'Confirm you watched/viewed the media. Videos without a stored duration need a verified length.'
  if (action === 'revoke') {
    return 'Permanently take this submission down. It is removed from the queue, taken off air immediately if it is playing, its media is deleted, and it can never be queued or broadcast again. This cannot be undone.'
  }
  return 'Confirm this action.'
}
