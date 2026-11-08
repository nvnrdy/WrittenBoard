import { NextResponse } from 'next/server'
import { publicHealth } from '@/lib/ops/health'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Reports configuration class only. Does not open Firebase, Storage, or the network. */
export function GET() {
  const health = publicHealth(process.env)
  return NextResponse.json(health.body, {
    status: health.status,
    headers: { 'cache-control': 'no-store' },
  })
}
