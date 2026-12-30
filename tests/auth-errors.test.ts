import { afterEach, describe, expect, it, vi } from 'vitest'
import { getFirebaseAuthCode, logAuthError, userAuthMessage } from '../lib/firebase/auth-errors'

function firebaseLikeError(code: string, message: string) {
  const err = new Error(message)
  Object.defineProperty(err, 'code', { value: code, enumerable: false })
  Object.defineProperty(err, 'message', { value: message, enumerable: false, writable: true })
  return err
}

describe('auth error logging', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('reads non-enumerable Firebase code/message that DevTools would show as {}', () => {
    const err = firebaseLikeError(
      'auth/unauthorized-domain',
      'Firebase: Error (auth/unauthorized-domain).',
    )
    expect(JSON.stringify(err)).toBe('{}')
    expect(getFirebaseAuthCode(err)).toBe('auth/unauthorized-domain')
    expect(userAuthMessage('google', err)).toContain('not authorized')
  })

  it('logs code and message as a string in development only', () => {
    vi.stubEnv('NODE_ENV', 'development')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    logAuthError('google-popup', firebaseLikeError('auth/popup-blocked', 'Popup blocked by the browser.'))
    expect(spy).toHaveBeenCalledTimes(1)
    const line = String(spy.mock.calls[0]?.[0] || '')
    expect(line).toContain('[auth] google-popup')
    expect(line).toContain('code=auth/popup-blocked')
    expect(line).toContain('message=Popup blocked by the browser.')
    expect(line).not.toMatch(/Bearer\s+\S{8,}/)
    expect(spy.mock.calls[0]?.length).toBe(1)
  })

  it('does not log in production', () => {
    vi.stubEnv('NODE_ENV', 'production')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    logAuthError('google-popup', firebaseLikeError('auth/popup-blocked', 'Popup blocked'))
    expect(spy).not.toHaveBeenCalled()
  })

  it('redacts credential-looking fragments from the logged message', () => {
    vi.stubEnv('NODE_ENV', 'development')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    logAuthError(
      'google-popup',
      firebaseLikeError('auth/internal-error', 'failed apiKey=AAAA.BBBB Bearer eyJhbGciOiJI and id_token=abc.def'),
    )
    const line = String(spy.mock.calls[0]?.[0] || '')
    expect(line).toContain('apiKey=[redacted]')
    expect(line).toContain('Bearer [redacted]')
    expect(line).toContain('id_token=[redacted]')
    expect(line).not.toContain('AAAA.BBBB')
    expect(line).not.toContain('eyJhbGciOiJI')
  })
})
