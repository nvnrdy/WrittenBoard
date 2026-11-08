'use client'
import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app'
import { connectAuthEmulator, getAuth, onAuthStateChanged, type Auth } from 'firebase/auth'
import { authEmulatorUrl } from '@/lib/firebase/emulator-gate'

const config = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
}

let cached: { app: FirebaseApp; auth: Auth } | null = null

export function firebaseClient() {
  if (!config.apiKey || !config.authDomain || !config.projectId || !config.storageBucket || !config.appId) {
    throw new Error('Firebase client configuration is incomplete.')
  }
  if (cached) return cached
  const app = getApps().length
    ? getApp()
    : initializeApp({
        apiKey: config.apiKey,
        authDomain: config.authDomain,
        projectId: config.projectId,
        storageBucket: config.storageBucket,
        appId: config.appId,
      })
  const auth = getAuth(app)
  const emulator = authEmulatorUrl({
    projectId: config.projectId,
    host: process.env.NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST,
    enabled: process.env.NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR,
  })
  if (emulator && typeof window !== 'undefined') {
    connectAuthEmulator(auth, emulator, { disableWarnings: true })
  }
  cached = { app, auth }
  return cached
}

/** Resolves after persisted auth state is known, including a signed-out result. */
export function firebaseAuthReady(): Promise<Auth> {
  const { auth } = firebaseClient()
  return new Promise((resolve) => {
    const stop = onAuthStateChanged(auth, () => {
      stop()
      resolve(auth)
    })
  })
}
