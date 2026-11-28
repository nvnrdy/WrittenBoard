import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { contentSecurityPolicy } from '../lib/firebase/content-security-policy.mjs'

const demo = {
  NEXT_PUBLIC_WRITTENBOARD_AUTH_EMULATOR: 'demo-loopback',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard',
  NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
}

describe('content security policy', () => {
  it('keeps upgrade-insecure-requests and omits the auth emulator by default', () => {
    const policy = contentSecurityPolicy({})
    expect(policy.startsWith("default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests;")).toBe(true)
    expect(policy).toContain("script-src 'self' 'unsafe-inline' https://www.youtube.com")
    expect(policy).not.toContain("'unsafe-eval'")
    expect(policy).toContain('https://writtenboard.firebaseapp.com')
    expect(policy).toContain('https://writtenboard.web.app')
    expect(policy).not.toContain('https://writtenboard-staging.firebaseapp.com')
    expect(policy).not.toContain('127.0.0.1')
    expect(policy).not.toContain('localhost')
  })

  it('allows staging Auth helper origin only for writtenboard-staging', () => {
    const staging = contentSecurityPolicy({
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard-staging',
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'writtenboard-staging.firebaseapp.com',
    })
    expect(staging).toContain('frame-src ')
    expect(staging).toContain('https://writtenboard-staging.firebaseapp.com')
    expect(staging).toMatch(/frame-src[^;]*https:\/\/writtenboard-staging\.firebaseapp\.com/)
    expect(staging).toMatch(/connect-src[^;]*https:\/\/writtenboard-staging\.firebaseapp\.com/)
    expect(staging).toContain('https://writtenboard.firebaseapp.com')

    const production = contentSecurityPolicy({
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'writtenboard.firebaseapp.com',
      NODE_ENV: 'production',
    })
    expect(production).toContain('https://writtenboard.firebaseapp.com')
    expect(production).toContain('https://writtenboard.web.app')
    expect(production).not.toContain('https://writtenboard-staging.firebaseapp.com')
    expect(production).not.toContain("'unsafe-eval'")
  })

  it('allows unsafe-eval in script-src only when NODE_ENV is development', () => {
    const development = contentSecurityPolicy({ NODE_ENV: 'development' })
    expect(development).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.youtube.com")
    const production = contentSecurityPolicy({ NODE_ENV: 'production' })
    expect(production).toContain("script-src 'self' 'unsafe-inline' https://www.youtube.com")
    expect(production).not.toContain("'unsafe-eval'")
  })

  it('allows only the demo loopback auth emulator when the public build opts in', () => {
    const policy = contentSecurityPolicy(demo)
    expect(policy).not.toContain('upgrade-insecure-requests')
    expect(policy).toContain('http://127.0.0.1:9099')
    expect(policy).not.toContain('http://127.0.0.1:9199')
    expect(policy).not.toContain('https://127.0.0.1:9099')
  })

  it('does not open the emulator origin for production or a different host', () => {
    const production = contentSecurityPolicy({
      ...demo,
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'writtenboard',
    })
    expect(production).toContain('upgrade-insecure-requests')
    expect(production).not.toContain('127.0.0.1')

    const otherHost = contentSecurityPolicy({
      ...demo,
      NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST: '10.0.0.8:9099',
    })
    expect(otherHost).toContain('upgrade-insecure-requests')
    expect(otherHost).not.toContain('10.0.0.8')
    expect(otherHost).not.toContain('127.0.0.1:9099')
  })

  it('is the policy next.config applies', () => {
    const config = readFileSync(resolve(process.cwd(), 'next.config.mjs'), 'utf8')
    expect(config).toContain('contentSecurityPolicy()')
    expect(config).toContain('Production does not')
  })
})
