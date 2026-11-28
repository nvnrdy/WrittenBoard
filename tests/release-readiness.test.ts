import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')

const IMPLEMENTATION_COMMITS = [
  '1070beed36bb39c7ae1ed50980cc1e9034be8b9c',
  'bd1b8886611995ea794082de050651fa8b469190',
  'd7a48581936d5947ed3ec54cb64d718083552e59',
  '659edddb966639528707abe9539a6e09e444aee4',
  '54cc23c7a2f5c34f5b27ddc5c85736cefce844d1',
  '4cb464d594839f6fcf729912c4a1bf6ff14d5721',
  '02fe8b22c0f6bcab8146fe59f6c1c178b35b33ef',
  'e14b14bd2ee6a8c90f1a7391ebd66919afa63af0',
  'c906145208ee48d63141ea1badaf1ebdad634fb1',
]

describe('release readiness record', () => {
  const doc = read('docs/release-readiness.md')
  const readme = read('README.md')
  const ops = read('docs/broadcast-ops.md')
  const env = read('.env.example')

  it('states a provisional NO-GO and leaves Claude review unassigned', () => {
    expect(doc).toContain('**NO-GO** for production deploy, public launch, and any livestream.')
    expect(doc).toContain('does not assign that review')
    expect(doc).toContain('853518d3868513b964e6affeade0cf8e701db3cb`..`29155392224c04c943f88a0e7831196b36c3823b')
    expect(doc).toContain('29155392224c04c943f88a0e7831196b36c3823b')
    expect(doc).toContain('11582ced79a32b9dfde313c14f284bb90b75c37f')
    expect(doc).toContain('1c4ce6758027da4eeaf1d50849326171a58fda38')
    expect(doc).toContain('Task 011 rechecked')
    expect(doc).toContain('no open critical or high')
    expect(doc).toContain('needs another independent recheck')
    expect(doc).toContain('canonical copy is pinned to the validated Storage generation')
    expect(doc).toContain('revocation watch error aborts playback')
    expect(doc).toContain('signing failure releases the upload prepare quota')
    expect(doc).not.toContain('Confirmed medium findings from task 009 remain open')
    expect(doc).not.toContain('Medium findings from task 009 stay open')
    expect(doc).toContain('Node v24.21.0')
    expect(doc).not.toContain('verdict stays pending')
    expect(doc).not.toContain('not committed')
    expect(doc).not.toContain('not merged')
    expect(doc).not.toContain('uncommitted')
    expect(doc).not.toMatch(/Claude review is complete|review is complete|GO for production/i)
    expect(readme).toContain('docs/release-readiness.md')
    expect(readme).toContain('**NO-GO** for production deploy, public launch, and any livestream.')
    expect(ops).toContain('## Release validation limits')
    expect(read('SECURITY_AUDIT.md')).toContain('docs/release-readiness.md')
  })

  it('names every integrated implementation commit and the safe local commands', () => {
    for (const sha of IMPLEMENTATION_COMMITS) expect(doc).toContain(sha)
    for (const command of [
      'npm run type-check',
      'npm run lint',
      'npm test',
      'npm run ops:preflight -- --ci',
      'npm run build',
      'scripts/emulator-e2e-lifecycle.ps1',
    ]) {
      expect(doc).toContain(command)
    }
    for (const heading of [
      '## Environment',
      '## Firebase prerequisites',
      '## Configuration checks',
      '## Backup and recovery',
      '## Cleanup scheduling',
      '## Monitoring',
      '## Staged rollout',
      '## Rollback',
      '## Evidence limits',
      '## Release blockers',
      '## Claude review handoff',
    ]) {
      expect(doc).toContain(heading)
    }
  })

  it('records the local evidence limits honestly', () => {
    expect(doc).toContain('Node v24.22.1')
    expect(doc).toContain('Node 22')
    expect(doc).toMatch(/stdin/)
    expect(doc).toContain('ffmpeg 9.0.2 is on PATH and was not started')
    expect(doc).toContain('No OBS Studio session was opened')
    expect(doc).toContain('No remote ingest')
    expect(doc).toContain('lifecycle browser path does not submit the report form')
    expect(doc).not.toContain('not-yet')
    expect(doc).toContain('141/141 passed')
    expect(doc).toContain('HTTP 500 `Could not prepare upload`')
    expect(doc).toContain('4 passed (14.8s)')
    expect(doc).toContain('301 tests')
    expect(doc).toContain('31 files, 321 tests')
    expect(doc).toContain('## Task 013 medium findings')
    expect(ops).toContain('does not spawn ffmpeg')
  })

  it('keeps example secrets empty and blocks owner scripts before any cloud call', () => {
    expect(env).toMatch(/^WRITTENBOARD_CONFIRM_PRODUCTION=\s*$/m)
    expect(env).toMatch(/^CLEANUP_JOB_SECRET=\s*$/m)
    expect(env).toMatch(/^YOUTUBE_STREAM_KEY=\s*$/m)
    expect(env).toMatch(/^OBS_WEBSOCKET_PASSWORD=\s*$/m)
    expect(env).toMatch(/^FIREBASE_PRIVATE_KEY=\s*$/m)
    expect(env).not.toMatch(/BEGIN PRIVATE KEY/)
    expect(env).toContain('rollout-poll')

    const poll = read('scripts/poll-rollout.ps1')
    expect(poll.indexOf("WRITTENBOARD_CONFIRM_PRODUCTION -ne 'rollout-poll'")).toBeGreaterThan(-1)
    expect(poll.indexOf('rollout-poll')).toBeLessThan(poll.indexOf('gcloud auth print-access-token'))

    const cleanup = read('scripts/schedule-cleanup.example.sh')
    expect(cleanup.indexOf('WRITTENBOARD_CONFIRM_PRODUCTION')).toBeLessThan(cleanup.indexOf('curl '))
    expect(cleanup).toContain('dryRun=1')
    expect(cleanup).toContain('{"dryRun":true}')
    expect(cleanup).not.toContain("-d '{}'")

    const packageJson = read('package.json')
    expect(packageJson).not.toContain('poll-rollout')
    expect(packageJson).not.toContain('schedule-cleanup')
    expect(read('.github/workflows/ci.yml')).not.toContain('poll-rollout')
  })
})
