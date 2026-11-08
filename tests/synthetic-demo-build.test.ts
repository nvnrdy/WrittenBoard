import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertSyntheticDemoBuild } from '../scripts/assert-synthetic-demo-build'

const roots: string[] = []

function fixture(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'wb-demo-build-'))
  roots.push(root)
  mkdirSync(path.join(root, 'static', 'chunks'), { recursive: true })
  mkdirSync(path.join(root, 'server'), { recursive: true })
  writeFileSync(path.join(root, 'BUILD_ID'), 'test-build\n')
  return root
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})

describe('synthetic demo build reuse check', () => {
  it('accepts a build that inlines the public demo web config', () => {
    const root = fixture()
    writeFileSync(
      path.join(root, 'static', 'chunks', 'app.js'),
      'apiKey:"demo-api-key",appId:"1:000000000000:web:demo"',
    )
    expect(assertSyntheticDemoBuild(root).filesScanned).toBe(1)
  })

  it('refuses a missing or empty build id', () => {
    const root = fixture()
    rmSync(path.join(root, 'BUILD_ID'))
    expect(() => assertSyntheticDemoBuild(root)).toThrow(/BUILD_ID is missing/)
    writeFileSync(path.join(root, 'BUILD_ID'), '   \n')
    expect(() => assertSyntheticDemoBuild(root)).toThrow(/BUILD_ID is empty/)
  })

  it('refuses a build that is missing a public marker', () => {
    const root = fixture()
    writeFileSync(path.join(root, 'server', 'page.js'), 'apiKey:"demo-api-key"')
    expect(() => assertSyntheticDemoBuild(root)).toThrow(/1:000000000000:web:demo/)
  })

  it('refuses private key material even when the public markers are present', () => {
    const root = fixture()
    writeFileSync(
      path.join(root, 'static', 'chunks', 'app.js'),
      'demo-api-key 1:000000000000:web:demo -----BEGIN PRIVATE KEY-----',
    )
    expect(() => assertSyntheticDemoBuild(root)).toThrow(/private key material/)
  })

  it('does not treat non-js files as proof of the demo config', () => {
    const root = fixture()
    writeFileSync(path.join(root, 'server', 'notes.txt'), 'demo-api-key 1:000000000000:web:demo')
    expect(() => assertSyntheticDemoBuild(root)).toThrow(/missing public synthetic demo markers/)
  })
})
