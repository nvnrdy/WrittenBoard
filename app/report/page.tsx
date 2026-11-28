import { redirect } from 'next/navigation'
import { currentUser, isModerator } from '@/lib/firebase/server-auth'
import { sanitizeSubmissionTarget } from '@/lib/reports/ids'
import ReportClient from './client'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Report content — WrittenBoard',
  description: 'Report a submission for moderator review.',
}

type Search = { submission?: string | string[] }

export default async function ReportPage({
  searchParams,
}: {
  searchParams: Promise<Search>
}) {
  const user = await currentUser()
  if (!user) redirect('/auth')

  const params = await searchParams
  const raw = Array.isArray(params.submission) ? params.submission[0] : params.submission
  const initialSubmissionId = sanitizeSubmissionTarget(raw)

  return <ReportClient isStaff={isModerator(user)} initialSubmissionId={initialSubmissionId} />
}
