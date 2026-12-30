import { redirect } from 'next/navigation'
import type { DocumentData } from 'firebase-admin/firestore'
import { currentUser, isModerator } from '@/lib/firebase/server-auth'
import { db } from '@/lib/firebase/admin'
import { serializeForClient } from '@/lib/serialize'
import { REVOCABLE_STATUSES } from '@/lib/moderation/revoke'
import { loadAdminQueue } from '@/lib/moderation/admin-queue'
import { loadOpenReports } from '@/lib/reports/open-reports'
import type { OpenReport } from '@/lib/reports/types'
import AdminClient from './client'

export const dynamic = 'force-dynamic'

export default async function AdminPage() {
  const user = await currentUser()
  if (!user) redirect('/auth')
  if (!isModerator(user)) redirect('/')

  // The queue view loads playing entries separately from queued ones, so whatever is
  // on air is always listed with Revoke, whatever its age. Its query failures are
  // reported in the UI instead of failing the page.
  const [pendingSnap, queueView] = await Promise.all([
    db.collection('submissions').where('status', '==', 'pending_moderation').orderBy('createdAt', 'asc').limit(50).get(),
    loadAdminQueue(db),
  ])

  // Open reports need the reports (status ASC, createdAt ASC) index. A failure here
  // must not take down review, revoke, or the queue.
  let reports: OpenReport[] = []
  let reportsError: string | null = null
  try {
    reports = await loadOpenReports(db, 50)
  } catch {
    reportsError = 'Could not load open reports. The reports status and createdAt index may be missing.'
  }

  // Approved / previously aired items that can be revoked. Needs the
  // submissions(status ASC, updatedAt DESC) index; if it is missing or the query fails,
  // the page still renders and Revoke by submission ID keeps working.
  let revocable: Array<{ id: string } & DocumentData> = []
  let revocableError: string | null = null
  try {
    const snap = await db.collection('submissions')
      .where('status', 'in', [...REVOCABLE_STATUSES])
      .orderBy('updatedAt', 'desc')
      .limit(50)
      .get()
    revocable = snap.docs.map((d) => serializeForClient({ id: d.id, ...d.data() }))
  } catch {
    revocableError = 'Could not load approved and aired submissions. Use Revoke by submission ID instead.'
  }

  return (
    <AdminClient
      user={{ uid: user.uid, email: user.email }}
      role={user.admin ? 'admin' : 'moderator'}
      pending={pendingSnap.docs.map((d) => serializeForClient({ id: d.id, ...d.data() }))}
      queue={queueView.queue}
      queueError={queueView.queueError}
      reports={reports}
      reportsError={reportsError}
      revocable={revocable}
      revocableError={revocableError}
    />
  )
}
