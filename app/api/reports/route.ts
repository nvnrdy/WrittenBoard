import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { db } from '@/lib/firebase/admin'
import { requireUser, isModerator } from '@/lib/firebase/server-auth'
import { reportSchema } from '@/lib/validation'
import { isSubmissionId, rateLimitDocId, reportDocId } from '@/lib/reports/ids'
import { readJson, routeError } from '@/lib/reports/http'
import { loadOpenReports } from '@/lib/reports/open-reports'
import { assertAppCheck } from '@/lib/firebase/app-check-policy'
import { assertReportOrigin } from '@/lib/reports/origin'
import { REPORT_RECEIVED_MESSAGE, REPORTS_PER_DAY, REPORT_WINDOW_MS } from '@/lib/reports/policy'

export const runtime = 'nodejs'

export async function POST(req: Request) {
  try {
    assertReportOrigin(req)
    await assertAppCheck(req)
    const user = await requireUser(req)
    const parsed = reportSchema.safeParse(await readJson(req))
    if (!parsed.success) return NextResponse.json({ error: 'Invalid report details' }, { status: 400 })
    const { submission_id, reason, details } = parsed.data

    const limitId = rateLimitDocId(user.uid)
    const dupId = reportDocId(user.uid, submission_id)
    if (!isSubmissionId(submission_id) || !limitId || !dupId) {
      return NextResponse.json({ error: 'Invalid report details' }, { status: 400 })
    }

    const reportLimitRef = db.collection('rate_limits').doc(limitId)
    const dupRef = db.collection('reports').doc(dupId)
    const submissionRef = db.collection('submissions').doc(submission_id)

    await db.runTransaction(async (tx) => {
      const now = Date.now()
      // Reads stay ahead of writes. A retried transaction sees a report created
      // by the winning request and returns without another daily charge.
      const rateSnap = await tx.get(reportLimitRef)
      const dupSnap = await tx.get(dupRef)
      const submissionSnap = await tx.get(submissionRef)

      if (dupSnap.exists) return

      const windowStartMs = rateSnap.data()?.windowStart?.toMillis?.() || 0
      const inWindow = windowStartMs > now - REPORT_WINDOW_MS
      const rawCount = Number(rateSnap.data()?.count || 0)
      const count = inWindow && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0
      if (count >= REPORTS_PER_DAY) {
        throw Object.assign(new Error('Report limit reached for today'), { status: 429 })
      }

      tx.set(reportLimitRef, {
        windowStart: inWindow ? rateSnap.data()?.windowStart : FieldValue.serverTimestamp(),
        count: count + 1,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })

      // Same response either way. Counting a miss stops id probing from being free.
      if (!submissionSnap.exists) return

      tx.create(dupRef, {
        reporterUid: user.uid,
        submissionId: submission_id,
        reason,
        details: details ?? '',
        status: 'open',
        createdAt: FieldValue.serverTimestamp(),
      })
    })

    return NextResponse.json({ ok: true, message: REPORT_RECEIVED_MESSAGE })
  } catch (e: unknown) {
    return routeError(e, 'Could not submit report')
  }
}

export async function GET(req: Request) {
  try {
    assertReportOrigin(req)
    await assertAppCheck(req)
    const user = await requireUser(req)
    if (!isModerator(user)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    const items = await loadOpenReports(db, 100)
    return NextResponse.json({ items })
  } catch (e: unknown) {
    return routeError(e, 'Could not load reports')
  }
}
