import { appCheckMode, type AppCheckMode } from '../firebase/app-check-policy'
import { assessRuntime, type Env, type RuntimeSnapshot } from './safeguards'

export interface PublicHealth {
  status: number
  body: {
    ok: boolean
    service: 'writtenboard'
    classification: RuntimeSnapshot['classification']
    projectId: string | null
    emulator: boolean
    credentialsConfigured: boolean
    appCheckMode: AppCheckMode
    problems: string[]
  }
}

/** Config probe only. Does not open a Firebase client. */
export function publicHealth(env: Env = process.env): PublicHealth {
  const snapshot = assessRuntime(env)
  const ok = snapshot.classification === 'production'
    || snapshot.classification === 'staging'
    || snapshot.classification === 'emulator'
  return {
    status: ok ? 200 : 503,
    body: {
      ok,
      service: 'writtenboard',
      classification: snapshot.classification,
      projectId: snapshot.adminProjectId,
      emulator: snapshot.classification === 'emulator',
      credentialsConfigured: snapshot.credentialsPresent,
      appCheckMode: appCheckMode(env),
      problems: snapshot.problems,
    },
  }
}
