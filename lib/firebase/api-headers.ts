'use client'

import { initAppCheck, initializedAppCheck } from './app-check'

/** Attaches an App Check token when the client has been initialized. */
export async function appCheckHeader(): Promise<Record<string, string>> {
  await initAppCheck()
  const appCheck = initializedAppCheck()
  if (!appCheck) return {}
  try {
    const { getToken } = await import('firebase/app-check')
    const result = await getToken(appCheck, false)
    if (result?.token) return { 'X-Firebase-AppCheck': result.token }
  } catch {
    // App Check rejected the request. Server mode `off` allows a missing header.
  }
  return {}
}

export async function clientApiHeaders(idToken: string): Promise<Record<string, string>> {
  return {
    Authorization: `Bearer ${idToken}`,
    'Content-Type': 'application/json',
    ...(await appCheckHeader()),
  }
}
