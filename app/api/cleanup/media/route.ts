import { handleCleanup } from '@/lib/ops/cleanup-handler'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Staff session or x-cleanup-secret. Unsafe configuration returns 503 before Firebase is opened. */
export function POST(req: Request) {
  return handleCleanup(req, process.env)
}
