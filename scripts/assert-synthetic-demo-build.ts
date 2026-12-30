/**
 * Confirms an existing Next build was produced with the public synthetic
 * demo web config. Does not load .env.local, print secrets, or contact a network.
 * The markers are public placeholders, not credentials.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const SYNTHETIC_DEMO_BUILD_MARKERS = [
  'demo-api-key',
  '1:000000000000:web:demo',
] as const

const PRIVATE_KEY_MARKERS = ['BEGIN PRIVATE KEY', 'BEGIN RSA PRIVATE KEY']

function walkJs(dir: string, out: string[]): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'cache') continue
      walkJs(full, out)
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
  }
}

/** Throws when `.next` is missing, lacks the public demo markers, or contains key material. */
export function assertSyntheticDemoBuild(nextDir: string): { filesScanned: number } {
  const buildIdPath = path.join(nextDir, 'BUILD_ID')
  if (!existsSync(buildIdPath)) {
    throw new Error('Refusing to reuse: .next/BUILD_ID is missing.')
  }
  if (!readFileSync(buildIdPath, 'utf8').trim()) {
    throw new Error('Refusing to reuse: .next/BUILD_ID is empty.')
  }

  const files: string[] = []
  walkJs(path.join(nextDir, 'static'), files)
  walkJs(path.join(nextDir, 'server'), files)
  const found = new Set<string>()
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const secret of PRIVATE_KEY_MARKERS) {
      if (text.includes(secret)) {
        throw new Error('Refusing to reuse: the production build contains private key material.')
      }
    }
    for (const marker of SYNTHETIC_DEMO_BUILD_MARKERS) {
      if (text.includes(marker)) found.add(marker)
    }
  }

  const missing = SYNTHETIC_DEMO_BUILD_MARKERS.filter((marker) => !found.has(marker))
  if (missing.length > 0) {
    throw new Error(
      `Refusing to reuse: build is missing public synthetic demo markers (${missing.join(', ')}). Run npm run build with the lifecycle demo config.`,
    )
  }
  return { filesScanned: files.length }
}

function runningAsCli(): boolean {
  const entry = (process.argv[1] || '').replace(/\\/g, '/')
  return entry.endsWith('/scripts/assert-synthetic-demo-build.ts')
}

if (runningAsCli()) {
  try {
    const result = assertSyntheticDemoBuild(path.join(process.cwd(), '.next'))
    console.log(`synthetic demo build ok (${result.filesScanned} js files)`)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'synthetic demo build check failed'
    console.error(message)
    process.exit(1)
  }
}
