/**
 * Staging-only: grant moderator custom claim + profile role to an existing Auth user.
 *
 * Isolation:
 * - Must be launched via the staging env loader (never loads .env.local):
 *     npx tsx scripts/with-staging-env.ts tsx scripts/staging-grant-moderator.ts --uid <UID>
 * - Refuses every Firebase project except writtenboard-staging.
 * - Uses Application Default Credentials (clears inline SA key env for this process).
 * - Does not grant admin: true. Preserves other existing custom claims.
 * - Default is dry-run. Live writes require --apply and WRITTENBOARD_CONFIRM_STAGING_MODERATOR=YES.
 *
 * Do not use scripts/bootstrap-admin.ts (production-only).
 */
import { createInterface } from 'node:readline'

export const STAGING_GRANT_PROJECT_ID = 'writtenboard-staging'

export type EnvMap = Record<string, string | undefined>

export type GrantModeratorArgs = {
  uid: string
  apply: boolean
  yes: boolean
}

export function getEffectiveProjectId(env: EnvMap = process.env): string {
  return (env.FIREBASE_PROJECT_ID || env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim()
}

/** Fail closed unless both Admin and public project ids are exactly staging. */
export function assertStagingGrantProject(env: EnvMap = process.env): string {
  const adminId = (env.FIREBASE_PROJECT_ID || '').trim()
  const publicId = (env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim()
  const effective = getEffectiveProjectId(env)
  if (!adminId || !publicId) {
    throw new Error(
      'Refusing staging moderator grant: FIREBASE_PROJECT_ID and NEXT_PUBLIC_FIREBASE_PROJECT_ID must both be set to writtenboard-staging (use scripts/with-staging-env.ts).',
    )
  }
  if (adminId !== STAGING_GRANT_PROJECT_ID || publicId !== STAGING_GRANT_PROJECT_ID) {
    throw new Error(
      `Refusing staging moderator grant: project must be exactly "${STAGING_GRANT_PROJECT_ID}" (got admin="${adminId || '(empty)'}", public="${publicId || '(empty)'}").`,
    )
  }
  if ((env.WRITTENBOARD_ENV || '').trim() !== 'staging') {
    throw new Error('Refusing staging moderator grant: WRITTENBOARD_ENV must be staging.')
  }
  return effective
}

/** Prefer ADC for this script: remove inline service-account material from the process env. */
export function preferStagingAdc(env: EnvMap = process.env): void {
  delete env.FIREBASE_PRIVATE_KEY
  delete env.FIREBASE_CLIENT_EMAIL
}

export function buildModeratorClaims(
  existing: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(existing || {}) }
  next.moderator = true
  // Do not grant admin. Preserve an existing admin claim if already present.
  if (next.admin !== true) {
    delete next.admin
  }
  return next
}

export function planProfileRole(existingRole: unknown): 'admin' | 'moderator' {
  if (existingRole === 'admin') return 'admin'
  return 'moderator'
}

export function parseGrantModeratorArgs(argv: string[]): GrantModeratorArgs {
  let uid = ''
  let apply = false
  let yes = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] || ''
    if (arg === '--uid') {
      uid = (argv[++i] || '').trim()
      continue
    }
    if (arg.startsWith('--uid=')) {
      uid = arg.slice('--uid='.length).trim()
      continue
    }
    if (arg === '--apply') {
      apply = true
      continue
    }
    if (arg === '--dry-run') {
      apply = false
      continue
    }
    if (arg === '--yes' || arg === '-y') {
      yes = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      throw new Error('HELP')
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  if (!uid) {
    throw new Error('Missing required --uid <firebase-auth-uid>.')
  }
  if (!/^[a-zA-Z0-9_-]{6,128}$/.test(uid)) {
    throw new Error('Refusing staging moderator grant: UID format looks invalid.')
  }
  return { uid, apply, yes }
}

export function assertApplyConfirmed(env: EnvMap, args: GrantModeratorArgs): void {
  if (!args.apply) return
  const confirm = (env.WRITTENBOARD_CONFIRM_STAGING_MODERATOR || '').trim()
  if (confirm !== 'YES' && !args.yes) {
    throw new Error(
      'Refusing live write: dry-run is the default. Re-run with --apply and either --yes or WRITTENBOARD_CONFIRM_STAGING_MODERATOR=YES after reviewing the printed UID/email.',
    )
  }
}

function printUsage() {
  console.log(`Usage (staging only; never loads .env.local):
  npx tsx scripts/with-staging-env.ts tsx scripts/staging-grant-moderator.ts --uid <UID>
  npx tsx scripts/with-staging-env.ts tsx scripts/staging-grant-moderator.ts --uid <UID> --apply --yes

Default is dry-run (no Auth/Firestore writes). Live changes require --apply and --yes
(or WRITTENBOARD_CONFIRM_STAGING_MODERATOR=YES). Sign out/in after a live grant to refresh the ID token.`)
}

async function promptConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(question, resolve)
    })
    return answer.trim().toUpperCase() === 'YES'
  } finally {
    rl.close()
  }
}

async function main() {
  let args: GrantModeratorArgs
  try {
    args = parseGrantModeratorArgs(process.argv.slice(2))
  } catch (err) {
    if (err instanceof Error && err.message === 'HELP') {
      printUsage()
      process.exit(0)
    }
    throw err
  }

  const projectId = assertStagingGrantProject(process.env)
  preferStagingAdc(process.env)
  assertApplyConfirmed(process.env, args)

  // Dynamic import after staging project + ADC preference are locked in.
  const { FieldValue } = await import('firebase-admin/firestore')
  const { adminAuth, db } = await import('../lib/firebase/admin')

  const user = await adminAuth.getUser(args.uid)
  const existingClaims = (user.customClaims || {}) as Record<string, unknown>
  const nextClaims = buildModeratorClaims(existingClaims)
  const profileRef = db.collection('profiles').doc(args.uid)
  const profileSnap = await profileRef.get()
  const existingProfile = profileSnap.data() || {}
  const nextRole = planProfileRole(existingProfile.role)

  console.log('--- Staging moderator grant ---')
  console.log(`project: ${projectId}`)
  console.log(`uid:     ${user.uid}`)
  console.log(`email:   ${user.email || '(none)'}`)
  console.log(`claims:  ${JSON.stringify(existingClaims)} -> ${JSON.stringify(nextClaims)}`)
  console.log(`profile: role ${String(existingProfile.role || '(none)')} -> ${nextRole}`)
  console.log(`mode:    ${args.apply ? 'APPLY' : 'DRY-RUN (no writes)'}`)

  if (!args.apply) {
    console.log('Dry-run complete. No changes were made.')
    return
  }

  if (!args.yes && (process.env.WRITTENBOARD_CONFIRM_STAGING_MODERATOR || '').trim() !== 'YES') {
    const ok = await promptConfirm('Type YES to grant moderator on writtenboard-staging: ')
    if (!ok) {
      throw new Error('Aborted: confirmation was not YES. No changes were made.')
    }
  }

  await adminAuth.setCustomUserClaims(args.uid, nextClaims)
  await profileRef.set(
    {
      uid: args.uid,
      email: user.email || existingProfile.email || null,
      displayName: existingProfile.displayName || '',
      role: nextRole,
      updatedAt: FieldValue.serverTimestamp(),
      ...(profileSnap.exists ? {} : { createdAt: FieldValue.serverTimestamp(), nicknameChangedAt: null }),
    },
    { merge: true },
  )
  console.log(
    `Moderator granted on ${projectId} for UID ${args.uid}. Sign out and sign in again to refresh the ID token.`,
  )
}

const invokedDirectly = /staging-grant-moderator/i.test(process.argv[1] || '')
if (invokedDirectly) {
  main().catch((e) => {
    const message = e instanceof Error ? e.message : String(e)
    console.error(message)
    process.exit(1)
  })
}
