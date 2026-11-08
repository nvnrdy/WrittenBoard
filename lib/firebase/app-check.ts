'use client'

import type { AppCheck } from 'firebase/app-check'

/**
 * Optional App Check bootstrap. Enable App Check in Firebase Console, then set
 * NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY (reCAPTCHA v3 site key).
 * Without the key this is a no-op so local/dev keeps working.
 */
let pending: Promise<void> | null = null
let instance: AppCheck | null = null

export function initializedAppCheck(): AppCheck | null {
  return instance
}

export function initAppCheck(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve()
  if (!pending) {
    pending = (async () => {
      const siteKey = process.env.NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY
      if (!siteKey) return
      const { initializeAppCheck, ReCaptchaV3Provider } = await import('firebase/app-check')
      const { firebaseClient } = await import('./client')
      instance = initializeAppCheck(firebaseClient().app, {
        provider: new ReCaptchaV3Provider(siteKey),
        isTokenAutoRefreshEnabled: true,
      })
    })()
  }
  return pending
}
