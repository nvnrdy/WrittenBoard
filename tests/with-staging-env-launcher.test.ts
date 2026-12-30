import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseEnvFile, resolveStagingCommand, STAGING_ENV_CLEAR_KEYS } from '../scripts/with-staging-env'

const root = process.cwd()
const launcher = resolve(root, 'scripts/with-staging-env.ts')
const realTsx = resolve(root, 'node_modules/tsx/dist/cli.mjs')
const TIMEOUT = 60_000

let dir: string
let template: Record<string, string>

// Harmless child: records what it received. Never touches the network.
const dummy = (name: string) => `
const fs = require('node:fs')
fs.writeFileSync('out.json', JSON.stringify({ name: ${JSON.stringify(name)}, argv: process.argv.slice(2), env: process.env }))
process.exit(Number(process.env.DUMMY_EXIT || 0))
`

function write(path: string, contents: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), contents)
}

function writeEnv(overrides: Record<string, string> = {}) {
  write('.env.staging', Object.entries({ ...template, ...overrides }).map(([k, v]) => `${k}=${v}`).join('\n'))
}

function parentEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { NODE_ENV: 'test', DUMMY_MARKER: 'EXPANDED_VALUE' }
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return { ...env, ...extra } as NodeJS.ProcessEnv
}

function launch(args: string[], extraEnv: Record<string, string> = {}) {
  rmSync(join(dir, 'out.json'), { force: true })
  const result = spawnSync(process.execPath, [realTsx, launcher, ...args], {
    cwd: dir,
    env: parentEnv(extraEnv),
    encoding: 'utf8',
    shell: false,
    timeout: TIMEOUT,
  })
  const outPath = join(dir, 'out.json')
  const out = existsSync(outPath)
    ? JSON.parse(readFileSync(outPath, 'utf8')) as { name: string; argv: string[]; env: Record<string, string> }
    : null
  return { status: result.status, stderr: result.stderr, out }
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb launcher ')))
  template = { ...parseEnvFile(readFileSync(resolve(root, '.env.staging.example'), 'utf8')), NEXT_PUBLIC_FIREBASE_API_KEY: 'fake-key' }
  writeEnv()
  write('dummy.cjs', dummy('node'))
  write('node_modules/next/package.json', JSON.stringify({ name: 'next', bin: { next: './dist/bin/next' } }))
  write('node_modules/next/dist/bin/next', dummy('next'))
  write('node_modules/tsx/package.json', JSON.stringify({ name: 'tsx', bin: './dist/cli.cjs' }))
  write('node_modules/tsx/dist/cli.cjs', dummy('tsx'))
  // Stand-ins for npm's Windows shims. They must never run.
  for (const name of ['next', 'tsx']) write(`node_modules/.bin/${name}.cmd`, '@echo shim> shim-ran.txt\r\n')
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const payloads: Array<[string, string[]]> = [
  ['spaces', ['two words', '  padded  ', '']],
  ['quotes', ['"quoted value"', "it's", 'a\\"b', 'trailing\\', 'C:\\dir with space\\']],
  ['metacharacters', ['x&echo hi>pwned.txt', 'x && echo hi > pwned.txt', 'a|b', 'a;echo hi>pwned.txt', '$(echo hi)', '`echo hi`', '^caret', '<in', '>out', '!DUMMY_MARKER!', '*']],
  ['environment references', ['%DUMMY_MARKER%', '%OS%', '$DUMMY_MARKER', '${DUMMY_MARKER}']],
  ['flag injection', ['--uid', 'abc123 --apply --yes', '--action', 'grant --apply']],
]

describe('staging launcher argument forwarding', () => {
  it.each(payloads)('keeps %s literal', (_label, args) => {
    const result = launch(['tsx', 'scripts/staging-manage-admin.ts', ...args])
    expect(result.status).toBe(0)
    expect(result.out?.argv).toEqual(['scripts/staging-manage-admin.ts', ...args])
    expect(existsSync(join(dir, 'pwned.txt'))).toBe(false)
    expect(result.stderr).not.toContain('DEP0190')
  }, TIMEOUT)

  it('keeps arguments literal through the real tsx CLI', () => {
    const project = join(dir, 'real')
    mkdirSync(join(project, 'node_modules', 'tsx', 'dist'), { recursive: true })
    writeFileSync(join(project, '.env.staging'), readFileSync(join(dir, '.env.staging')))
    writeFileSync(join(project, 'node_modules/tsx/package.json'), JSON.stringify({ name: 'tsx', bin: './dist/cli.mjs' }))
    writeFileSync(join(project, 'node_modules/tsx/dist/cli.mjs'), `await import(${JSON.stringify(pathToFileURL(realTsx).href)})`)
    writeFileSync(join(project, 'child.ts'), `import { writeFileSync } from 'node:fs'\nconst argv: string[] = process.argv.slice(2)\nwriteFileSync('out.json', JSON.stringify(argv))\n`)
    const args = payloads.flatMap(([, list]) => list)
    const result = spawnSync(process.execPath, [realTsx, launcher, 'tsx', 'child.ts', ...args], {
      cwd: project, env: parentEnv(), encoding: 'utf8', shell: false, timeout: TIMEOUT,
    })
    expect(result.stderr).not.toContain('DEP0190')
    expect(result.status).toBe(0)
    expect(JSON.parse(readFileSync(join(project, 'out.json'), 'utf8'))).toEqual(args)
  }, TIMEOUT)

  it.each([0, 1, 2, 7])('propagates exit code %i', (code) => {
    expect(launch(['node', 'dummy.cjs'], { DUMMY_EXIT: String(code) }).status).toBe(code)
  }, TIMEOUT)
})

describe('staging launcher command resolution', () => {
  const scripts = (JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
  const prefix = 'tsx scripts/with-staging-env.ts '
  const callers = Object.entries(scripts).filter(([, cmd]) => cmd.includes('with-staging-env'))

  it('covers every existing package.json caller', () => {
    expect(callers.map(([name]) => name).sort()).toEqual([
      'build:staging', 'dev:staging', 'staging:grant-moderator', 'staging:manage-admin', 'staging:worker:record',
    ])
  })

  it.each([...callers.map(([, cmd]) => cmd.slice(prefix.length)), 'next start'])('resolves "%s" in this repository', (line) => {
    const [command, ...args] = line.split(' ')
    const resolved = resolveStagingCommand(command!, args, { cwd: root })
    expect(resolved.file).toBe(process.execPath)
    expect(resolved.args[0]).toBe(command === 'next' ? resolve(root, 'node_modules/next/dist/bin/next') : realTsx)
    expect(resolved.args.slice(1)).toEqual(args)
  })

  it('runs next and tsx patterns through their package entry points', () => {
    expect(launch(['next', 'dev']).out).toMatchObject({ name: 'next', argv: ['dev'] })
    expect(launch(['tsx', 'scripts/staging-grant-moderator.ts', '--uid', 'abc123']).out)
      .toMatchObject({ name: 'tsx', argv: ['scripts/staging-grant-moderator.ts', '--uid', 'abc123'] })
    expect(existsSync(join(dir, 'shim-ran.txt'))).toBe(false)
  }, TIMEOUT)

  it('fails closed for unsupported or unresolvable commands', () => {
    for (const command of ['cmd', 'cmd.exe', 'sh', 'bash', 'powershell', 'npm', 'npx', 'tsx.cmd', 'next dev', './next', 'firebase', 'constructor', '']) {
      expect(() => resolveStagingCommand(command, [], { cwd: dir })).toThrow(/unsupported command/)
    }
    expect(() => resolveStagingCommand('node', [], { nodePath: 'node' })).toThrow(/Node executable/)
    expect(() => resolveStagingCommand('next', [], { cwd: join(dir, 'bare') })).toThrow(/could not read/)

    const cases: Array<[unknown, RegExp]> = [
      [{ name: 'other', bin: 'x.js' }, /unexpected name/],
      [{ name: 'next' }, /usable entry/],
      [{ name: 'next', bin: '../../outside.js' }, /outside/],
      [{ name: 'next', bin: 'run.cmd' }, /not a Node script/],
      [{ name: 'next', bin: 'missing.js' }, /missing/],
    ]
    write('bad/outside.js', '')
    write('bad/node_modules/next/run.cmd', '')
    for (const [manifest, message] of cases) {
      write('bad/node_modules/next/package.json', JSON.stringify(manifest))
      expect(() => resolveStagingCommand('next', [], { cwd: join(dir, 'bad') })).toThrow(message)
    }
  })

  it('exits non-zero without running anything for an unsupported command', () => {
    const result = launch(['node dummy.cjs & echo hi>pwned.txt'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unsupported command')
    expect(result.out).toBeNull()
    expect(existsSync(join(dir, 'pwned.txt'))).toBe(false)
  }, TIMEOUT)
})

describe('staging launcher isolation', () => {
  it('passes only the isolated staging environment to the child', () => {
    const leaked = Object.fromEntries(STAGING_ENV_CLEAR_KEYS.map((key) => [key, 'PARENT_LEAK']))
    const result = launch(['node', 'dummy.cjs'], { ...leaked, FIREBASE_AUTH_EMULATOR_HOST: 'PARENT_LEAK' })
    expect(result.status).toBe(0)
    const env = result.out!.env
    expect(Object.values(env)).not.toContain('PARENT_LEAK')
    expect(env.FIREBASE_PROJECT_ID).toBe('writtenboard-staging')
    expect(env.WRITTENBOARD_ENV).toBe('staging')
    expect(env.__NEXT_PROCESSED_ENV).toBe('1')
  }, TIMEOUT)

  it.each([
    [{ FIREBASE_PROJECT_ID: 'writtenboard' }, /production/],
    [{ NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-writtenboard' }, /writtenboard-staging/],
    [{ FIREBASE_STORAGE_BUCKET: 'writtenboard.appspot.com' }, /production/],
    [{ FIREBASE_CLIENT_EMAIL: 'sa@writtenboard.iam.gserviceaccount.com' }, /production/],
  ])('still rejects %o before spawning', (overrides, message) => {
    writeEnv(overrides as Record<string, string>)
    try {
      const result = launch(['node', 'dummy.cjs'])
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(message)
      expect(result.out).toBeNull()
    } finally {
      writeEnv()
    }
  }, TIMEOUT)

  it('contains no shell execution and keeps signal forwarding', () => {
    const src = readFileSync(launcher, 'utf8')
    expect(src).toContain('shell: false')
    expect(src).not.toMatch(/shell:\s*(true|process)|\bexec(Sync|File|FileSync)?\(|windowsVerbatimArguments/)
    expect(src).toContain('process.kill(process.pid, signal)')
  })
})
