import { NextResponse } from 'next/server'

export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json()
  } catch {
    return undefined
  }
}

/** Use the thrown status when we set one. Hide raw backend errors. */
export function routeError(e: unknown, fallback: string) {
  const status = typeof e === 'object' && e !== null && 'status' in e && typeof (e as { status: unknown }).status === 'number'
    ? (e as { status: number }).status
    : 500
  const message = status !== 500 && e instanceof Error && e.message ? e.message : fallback
  return NextResponse.json({ error: message }, { status })
}
