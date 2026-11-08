import { describe, expect, it, vi } from 'vitest'
import { appCheckMode, assertAppCheck } from '../lib/firebase/app-check-policy'

function req(token?: string) {
  const headers = new Headers()
  if (token) headers.set('x-firebase-appcheck', token)
  return new Request('https://writtenboard.com/api/submissions', { method: 'POST', headers })
}

describe('App Check policy', () => {
  it('defaults to off and treats an unknown mode as enforce', () => {
    expect(appCheckMode({})).toBe('off')
    expect(appCheckMode({ APP_CHECK_MODE: 'monitor' })).toBe('monitor')
    expect(appCheckMode({ APP_CHECK_MODE: 'enforce' })).toBe('enforce')
    expect(appCheckMode({ APP_CHECK_MODE: 'sometimes' })).toBe('enforce')
  })

  it('does not call the verifier when enforcement is off', async () => {
    const verify = vi.fn(async () => undefined)
    await expect(assertAppCheck(req(), { mode: 'off', verify })).resolves.toBeUndefined()
    await expect(assertAppCheck(req('token'), { mode: 'off', verify })).resolves.toBeUndefined()
    expect(verify).not.toHaveBeenCalled()
  })

  it('monitor records a missing or invalid token without rejecting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const verify = vi.fn(async () => { throw new Error('bad') })
    await expect(assertAppCheck(req(), { mode: 'monitor', verify })).resolves.toBeUndefined()
    await expect(assertAppCheck(req('token'), { mode: 'monitor', verify })).resolves.toBeUndefined()
    expect(verify).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('enforce requires a token the verifier accepts', async () => {
    const verify = vi.fn(async () => undefined)
    await expect(assertAppCheck(req('good'), { mode: 'enforce', verify })).resolves.toBeUndefined()
    await expect(assertAppCheck(req(), { mode: 'enforce', verify })).rejects.toMatchObject({ status: 401 })
    await expect(assertAppCheck(req('bad'), {
      mode: 'enforce',
      verify: async () => { throw new Error('bad') },
    })).rejects.toMatchObject({ status: 401 })
  })
})
