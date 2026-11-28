/**
 * Worker liveness payload. HTTP 200 while the process should stay up, including
 * an intentional RTMP reconnect. HTTP 503 only when it is stopping or has failed closed.
 * stopReason is omitted: it can echo encoder or OBS text.
 */
export interface WorkerHealthInput {
  phase: string
  onAir: string | null
  stopReason: string | null
  obsConnected: boolean
  holdingRestored: boolean | null
  encoderUp: boolean | null
  mode: string
  leaseHeld: boolean
}

export function workerHealthHttp(state: WorkerHealthInput): {
  status: number
  body: Record<string, unknown>
} {
  const stopping = state.phase === 'stopping' || state.stopReason !== null
  const needsEncoder = state.mode === 'rtmp' || state.mode === 'record'
  const encoderAlert = needsEncoder && state.encoderUp === false
  const obsAlert = state.mode === 'obs'
    && state.phase !== 'starting'
    && state.phase !== 'standby'
    && !state.obsConnected
  let alert: string | null = null
  if (stopping) alert = 'stopping'
  else if (encoderAlert) alert = 'encoder-down'
  else if (obsAlert) alert = 'obs-disconnected'
  const ok = alert === null
  return {
    status: stopping ? 503 : 200,
    body: {
      ok,
      alert,
      phase: state.phase,
      mode: state.mode,
      onAir: state.onAir,
      leaseHeld: state.leaseHeld,
      encoderUp: state.encoderUp,
      obsConnected: state.obsConnected,
      holdingRestored: state.holdingRestored,
    },
  }
}
