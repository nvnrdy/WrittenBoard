/**
 * One-shot deployment preflight. Reads repo files and the current process env.
 * Does not load .env.local, contact Firebase, or print secret values.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assessDeploymentTree } from '../lib/ops/deployment'
import { assessRuntime, assertCiBuild } from '../lib/ops/safeguards'

const root = process.cwd()
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

const deployment = assessDeploymentTree({
  packageJson: read('package.json'),
  ciYaml: read('.github/workflows/ci.yml'),
  firebaseJson: read('firebase.json'),
  firebaserc: read('.firebaserc'),
  apphosting: read('apphosting.yaml'),
  schedulerExample: read('config/cleanup-scheduler.example.json'),
})
const runtime = assessRuntime(process.env)
let ci: { ok: boolean; error?: string } | undefined
if (process.argv.includes('--ci')) {
  try {
    assertCiBuild(process.env)
    ci = { ok: true }
  } catch (error) {
    ci = { ok: false, error: error instanceof Error ? error.message : 'CI safeguard failed' }
  }
}

const ok = deployment.ok && runtime.classification !== 'unsafe' && (ci?.ok !== false)
console.log(JSON.stringify({
  ok,
  classification: runtime.classification,
  problems: runtime.problems,
  credentialsConfigured: runtime.credentialsPresent,
  deployment,
  ...(ci ? { ci } : {}),
}, null, 2))
process.exit(ok ? 0 : 1)
