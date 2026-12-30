import type { DocumentData, Firestore } from 'firebase-admin/firestore'
import { serializeForClient } from '@/lib/serialize'

/**
 * Live broadcast queue entries for the admin console.
 *
 * Playing entries are loaded by their own query so that whatever is on air right
 * now is always listed with a Revoke action. It does not depend on the queued
 * list's limit or on the Approved & aired list, which orders by submission updatedAt
 * (claiming does not touch that). Playing has no orderBy, so it needs no composite
 * index. In normal operation at most one entry is playing.
 */
export const ADMIN_PLAYING_LIMIT = 20
export const ADMIN_QUEUED_LIMIT = 50

export type AdminQueueEntry = { id: string; submissionId: string; status: 'playing' | 'queued' } & DocumentData

export type AdminQueueView = {
  queue: AdminQueueEntry[]
  /** Set when one or both queries failed. Whatever loaded is still returned. */
  queueError: string | null
}

type Doc = { id: string; data: () => DocumentData | undefined }

function toEntry(doc: Doc, status: 'playing' | 'queued'): AdminQueueEntry {
  const data = doc.data() || {}
  return serializeForClient({
    ...data,
    id: doc.id,
    submissionId: String(data.submissionId || doc.id),
    status,
  })
}

export async function loadAdminQueue(db: Firestore): Promise<AdminQueueView> {
  const col = db.collection('broadcast_queue')
  const [playing, queued] = await Promise.allSettled([
    col.where('status', '==', 'playing').limit(ADMIN_PLAYING_LIMIT).get(),
    col.where('status', '==', 'queued').orderBy('createdAt', 'asc').limit(ADMIN_QUEUED_LIMIT).get(),
  ])

  const queue: AdminQueueEntry[] = []
  const seen = new Set<string>()
  const add = (docs: Doc[], status: 'playing' | 'queued') => {
    for (const d of docs) {
      if (seen.has(d.id)) continue
      seen.add(d.id)
      queue.push(toEntry(d, status))
    }
  }
  // Playing first: it is the most urgent thing to be able to take down.
  if (playing.status === 'fulfilled') add(playing.value.docs, 'playing')
  if (queued.status === 'fulfilled') add(queued.value.docs, 'queued')

  let queueError: string | null = null
  if (playing.status === 'rejected' && queued.status === 'rejected') {
    queueError = 'Could not load the broadcast queue. Use Skip current or Revoke by submission ID.'
  } else if (playing.status === 'rejected') {
    queueError = 'Could not load the item currently on air. Use Skip current or Revoke by submission ID.'
  } else if (queued.status === 'rejected') {
    queueError = 'Could not load queued items. Use Revoke by submission ID instead.'
  }
  return { queue, queueError }
}
