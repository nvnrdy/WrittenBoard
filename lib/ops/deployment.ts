/**
 * Static deployment checks. Reads caller-supplied text only; does not spawn Firebase or gcloud.
 */

export interface DeploymentAssessment {
  ok: boolean
  problems: string[]
}

function parseJson(label: string, raw: string, problems: string[]): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    problems.push(`${label} is not valid JSON`)
    return null
  }
}

export function assessAppHostingYaml(yaml: string): DeploymentAssessment {
  const problems: string[] = []
  const values = new Map<string, string>()
  for (const block of yaml.split(/\n(?= {2}- variable:)/)) {
    const name = block.match(/variable:\s*(\S+)/)?.[1]
    const rawValue = block.match(/\n\s+value:\s*(.*)/)?.[1]?.trim()
    if (!name || rawValue === undefined) continue
    values.set(name, rawValue.replace(/^["']|["']$/g, ''))
  }
  for (const required of [
    'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
    'FIREBASE_PROJECT_ID',
    'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET',
    'FIREBASE_STORAGE_BUCKET',
    'APP_CHECK_MODE',
    'WRITTENBOARD_RUNTIME',
    'CLEANUP_FORCE_DRY_RUN',
  ]) {
    if (!values.has(required)) problems.push(`apphosting.yaml missing ${required}`)
  }
  const project = values.get('NEXT_PUBLIC_FIREBASE_PROJECT_ID')
  const adminProject = values.get('FIREBASE_PROJECT_ID')
  if (project && adminProject && project !== adminProject) problems.push('apphosting.yaml project ids disagree')
  const bucket = values.get('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET')
  const adminBucket = values.get('FIREBASE_STORAGE_BUCKET')
  if (bucket && adminBucket && bucket !== adminBucket) problems.push('apphosting.yaml storage buckets disagree')
  const mode = values.get('APP_CHECK_MODE')
  if (mode && mode !== 'off' && mode !== 'monitor' && mode !== 'enforce') {
    problems.push('apphosting.yaml APP_CHECK_MODE is not off, monitor, or enforce')
  }
  if (values.has('WRITTENBOARD_RUNTIME') && values.get('WRITTENBOARD_RUNTIME') !== 'app-hosting') {
    problems.push('apphosting.yaml WRITTENBOARD_RUNTIME must be app-hosting')
  }
  if (values.has('CLEANUP_FORCE_DRY_RUN') && values.get('CLEANUP_FORCE_DRY_RUN') !== '1') {
    problems.push('apphosting.yaml CLEANUP_FORCE_DRY_RUN must stay 1 until an owner enables live deletes')
  }
  if (values.has('FIREBASE_PRIVATE_KEY') || values.has('FIREBASE_CLIENT_EMAIL')) {
    problems.push('apphosting.yaml must not carry a service account key')
  }
  const confirm = values.get('WRITTENBOARD_CONFIRM_PRODUCTION')
  if (confirm) problems.push('apphosting.yaml must not set WRITTENBOARD_CONFIRM_PRODUCTION')
  return { ok: problems.length === 0, problems }
}

export function assessDeploymentTree(files: {
  packageJson: string
  ciYaml: string
  firebaseJson: string
  firebaserc: string
  apphosting: string
  schedulerExample: string
}): DeploymentAssessment {
  const problems: string[] = []
  const packageJson = parseJson('package.json', files.packageJson, problems) as { scripts?: Record<string, string> } | null
  const scripts = packageJson?.scripts || {}
  for (const [name, value] of Object.entries(scripts)) {
    if (/firebase\s+deploy|gcloud\s+|gsutil\s+|firebase\s+use\b/.test(value)) {
      problems.push(`package.json script ${name} can deploy or select a cloud project`)
    }
  }
  if (/firebase\s+deploy|gcloud\s+scheduler|gsutil\s+cors/.test(files.ciYaml)) {
    problems.push('CI workflow contains a deploy, scheduler, or CORS apply command')
  }
  const firebaseJson = parseJson('firebase.json', files.firebaseJson, problems) as { hosting?: unknown } | null
  if (firebaseJson && 'hosting' in firebaseJson && firebaseJson.hosting) {
    problems.push('firebase.json hosting would deploy a site')
  }
  const firebaserc = parseJson('.firebaserc', files.firebaserc, problems) as { projects?: { default?: string } } | null
  if (firebaserc?.projects?.default === 'writtenboard') {
    problems.push('.firebaserc default project must not be production writtenboard')
  }
  const hostingYaml = assessAppHostingYaml(files.apphosting)
  problems.push(...hostingYaml.problems)
  const scheduler = parseJson('cleanup scheduler example', files.schedulerExample, problems) as {
    dryRun?: unknown
    project?: unknown
    uri?: unknown
    note?: unknown
    secret?: unknown
  } | null
  if (scheduler) {
    if (scheduler.dryRun !== true) problems.push('cleanup scheduler example must set dryRun true')
    if (scheduler.project === 'writtenboard') problems.push('cleanup scheduler example must not target project writtenboard')
    if (typeof scheduler.uri !== 'string' || !scheduler.uri.includes('dryRun=1')) {
      problems.push('cleanup scheduler example URI must include dryRun=1')
    }
    if (typeof scheduler.note !== 'string' || !/do not apply/i.test(scheduler.note)) {
      problems.push('cleanup scheduler example must say not to apply it from a task workspace')
    }
    if (typeof scheduler.secret === 'string' && scheduler.secret && !scheduler.secret.startsWith('<')) {
      problems.push('cleanup scheduler example must not contain a cleanup secret')
    }
  }
  return { ok: problems.length === 0, problems }
}
