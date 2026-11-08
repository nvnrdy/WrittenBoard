import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { db } from '@/lib/firebase/admin'
import { requireUser, isModerator } from '@/lib/firebase/server-auth'
import { reportResolutionSchema } from '@/lib/validation'
import { isReportDocId } from '@/lib/reports/ids'
import { readJson, routeError } from '@/lib/reports/http'
import { assertAppCheck } from '@/lib/firebase/app-check-policy'
import { assertReportOrigin } from '@/lib/reports/origin'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    assertReportOrigin(req)
    await assertAppCheck(req)
    const actor = await requireUser(req)
    if (!isModerator(actor)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

    const { id } = await ctx.params
    if (typeof id !== 'string' || !isReportDocId(id)) {
      return NextResponse.json({ error: 'Invalid report' }, { status: 400 })
    }

    const parsed = reportResolutionSchema.safeParse(await readJson(req))
    if (!parsed.success) return NextResponse.json({ error: 'Invalid report update' }, { status: 400 })
    const { status } = parsed.data
    const notes = parsed.data.notes ?? ''

    const ref = db.collection('reports').doc(id)
    let alreadyClosed = false

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      if (!snap.exists) throw Object.assign(new Error('Report not found'), { status: 404 })
      const current = snap.data() || {}
      const currentStatus = current.status

      if (currentStatus === 'resolved' || currentStatus === 'dismissed') {
        if (currentStatus === status) {
          alreadyClosed = true
          return
        }
        throw Object.assign(new Error('Report is already closed'), { status: 409 })
      }
      if (currentStatus !== 'open') {
        throw Object.assign(new Error('Report is already closed'), { status: 409 })
      }

      tx.update(ref, {
        status,
        resolvedBy: actor.uid,
        resolvedAt: FieldValue.serverTimestamp(),
        notes,
      })
      tx.create(db.collection('audit_logs').doc(), {
        actorUid: actor.uid,
        action: `report_${status}`,
        targetId: id,
        submissionId: typeof current.submissionId === 'string' ? current.submissionId : null,
        notes,
        previousStatus: 'open',
        createdAt: FieldValue.serverTimestamp(),
      })
    })

    return NextResponse.json({ ok: true, alreadyClosed })
  } catch (e: unknown) {
    return routeError(e, 'Could not update report')
  }
}
