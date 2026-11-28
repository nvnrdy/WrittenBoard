import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'

/**
 * Signed-in report and ops console checks.
 * Started only by scripts/emulator-e2e-lifecycle.ps1, which rebuilds the app
 * with public synthetic demo config, serves it on the loopback emulators,
 * and deletes the fixture file when it exits.
 * The signed-in test uses the real auth form, report API, and moderator API.
 * It does not intercept responses.
 */
const enabled = process.env.E2E_LIFECYCLE === '1'

type Fixture = {
  baseURL: string
  visitorCookie: string
  moderatorCookie: string
  visitorEmail: string
  visitorBEmail: string
  moderatorEmail: string
  password: string
  browserReportDetails: string
  pendingText: string
  reportDetails: string
  queueName: string
  onAirName: string
  submissionId: string
  queuedId: string
  playingId: string
}

function loadFixture(): Fixture {
  const file = process.env.E2E_FIXTURE_FILE
  if (!file) throw new Error('E2E_FIXTURE_FILE is not set')
  return JSON.parse(readFileSync(file, 'utf8')) as Fixture
}

function sessionCookie(baseURL: string, value: string) {
  return {
    name: '__session',
    value,
    url: baseURL,
    httpOnly: true,
    sameSite: 'Lax' as const,
  }
}

test.describe('emulator lifecycle UI', () => {
  test.skip(!enabled, 'started only by scripts/emulator-e2e-lifecycle.ps1')

  test('visitor report form validates and does not pretend a report was received', async ({ context, page }) => {
    const fixture = loadFixture()
    await context.addCookies([sessionCookie(fixture.baseURL, fixture.visitorCookie)])

    await page.goto('/report?submission=../../admin')
    await expect(page).toHaveURL(/\/report/)
    await expect(page.getByRole('heading', { name: 'Report content' })).toBeVisible()
    await expect(page.getByText(/up to 20 reports a day/)).toBeVisible()
    await expect(page.getByLabel('Submission ID')).toHaveValue('')
    await expect(page.getByText(fixture.visitorEmail)).toHaveCount(0)

    await page.goto(`/report?submission=${fixture.submissionId}`)
    await expect(page.getByLabel('Submission ID')).toHaveValue(fixture.submissionId)

    const formError = page.locator('form.wa-card p.wa-status-err')

    await page.getByLabel('Submission ID').fill('not-a-uuid')
    await page.locator('#report-reason').selectOption('spam')
    await page.getByRole('button', { name: 'Submit report' }).click()
    await expect(formError).toContainText('Enter a valid submission ID')

    await page.getByLabel('Submission ID').fill(fixture.submissionId)
    await page.locator('#report-reason').selectOption('')
    await page.getByRole('button', { name: 'Submit report' }).click()
    await expect(formError).toContainText('Choose a reason')

    await page.locator('#report-reason').selectOption('spam')
    await page.getByRole('button', { name: 'Submit report' }).click()
    await expect(page.getByRole('heading', { name: 'Report received for review' })).toHaveCount(0)
    await expect(formError).toContainText('Sign in again to continue')

    await page.goto('/admin')
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { name: 'Ops console' })).toHaveCount(0)
  })

  test('moderator sees the queue, the open report, and revocation confirms before cancelling', async ({ context, page }) => {
    const fixture = loadFixture()
    await context.addCookies([sessionCookie(fixture.baseURL, fixture.moderatorCookie)])

    await page.goto('/admin')
    await expect(page.getByRole('heading', { name: 'Ops console' })).toBeVisible()
    const pendingCard = page.locator('.wa-card', { has: page.getByRole('heading', { name: /Pending moderation/ }) })
    const reportsCard = page.locator('.wa-card', { has: page.getByRole('heading', { name: /Open reports/ }) })
    const queueCard = page.locator('.wa-card', { has: page.getByRole('heading', { name: 'Broadcast queue' }) })
    await expect(pendingCard.getByText(fixture.pendingText)).toBeVisible()
    await expect(reportsCard.getByText(fixture.reportDetails)).toBeVisible()
    await expect(queueCard.getByText(`@${fixture.queueName}`)).toBeVisible()
    await expect(queueCard.getByText(`@${fixture.onAirName}`)).toBeVisible()
    await expect(page.getByText('Could not load open reports')).toHaveCount(0)
    await expect(page.getByText('Could not load the broadcast queue')).toHaveCount(0)
    await expect(page.getByText(fixture.visitorEmail)).toHaveCount(0)

    const reportCard = page.locator('.wa-item', { hasText: fixture.reportDetails })
    await reportCard.getByRole('button', { name: 'Resolve' }).click()
    await expect(page.getByRole('heading', { name: 'Resolve report' })).toBeVisible()
    await expect(page.getByText(/does not remove the submission from the air/)).toBeVisible()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('heading', { name: 'Resolve report' })).toHaveCount(0)

    await page.getByRole('button', { name: `Revoke on-air submission ${fixture.playingId}` }).click()
    await expect(page.getByRole('heading', { name: 'Revoke' })).toBeVisible()
    await expect(page.getByText('This cannot be undone.')).toBeVisible()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('heading', { name: 'Revoke' })).toHaveCount(0)

    await page.getByRole('button', { name: `Revoke queued submission ${fixture.queuedId}` }).click()
    await expect(page.getByText('This cannot be undone.')).toBeVisible()
    await page.getByRole('button', { name: 'Cancel' }).click()

    await page.getByLabel('Revoke by submission ID').fill('not-a-uuid')
    await page.getByRole('button', { name: 'Revoke…' }).click()
    await expect(page.locator('p.wa-status')).toContainText('Enter a valid submission ID')
  })

  test('visitor signs in, submits an image and a report, and a moderator resolves it', async ({ page }) => {
    test.setTimeout(90_000)
    const fixture = loadFixture()
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

    await signIn(page, fixture.visitorBEmail, fixture.password)
    await expect(page.getByText(fixture.visitorBEmail)).toBeVisible()

    await page.goto('/submit')
    await page.getByRole('button', { name: 'Image', exact: true }).click()
    await page.getByLabel('Choose image').setInputFiles({
      name: 'tiny.jpg',
      mimeType: 'image/jpeg',
      buffer: jpeg,
    })
    await page.getByRole('button', { name: 'Submit for review' }).click()
    await expect(page.getByRole('heading', { name: 'Submitted for review' })).toBeVisible({ timeout: 20_000 })

    await page.goto(`/report?submission=${fixture.submissionId}`)
    await expect(page.getByLabel('Submission ID')).toHaveValue(fixture.submissionId)
    const formError = page.locator('form.wa-card p.wa-status-err')

    await page.getByLabel('Submission ID').fill('not-a-uuid')
    await page.locator('#report-reason').selectOption('spam')
    await page.getByRole('button', { name: 'Submit report' }).click()
    await expect(formError).toContainText('Enter a valid submission ID')
    await expect(page.getByRole('heading', { name: 'Report received for review' })).toHaveCount(0)

    await page.getByLabel('Submission ID').fill(fixture.submissionId)
    await page.locator('#report-reason').selectOption('')
    await page.getByRole('button', { name: 'Submit report' }).click()
    await expect(formError).toContainText('Choose a reason')

    await page.locator('#report-reason').selectOption('spam')
    await page.getByLabel('Details').fill(fixture.browserReportDetails)
    await page.getByRole('button', { name: 'Submit report' }).click()
    await expect(page.getByRole('heading', { name: 'Report received for review' })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText(/do not confirm whether that submission exists/)).toBeVisible()
    await expect(page.getByText(fixture.visitorEmail)).toHaveCount(0)
    await expect(page.getByText(fixture.visitorBEmail)).toHaveCount(0)
    await expect(page.getByText(fixture.moderatorEmail)).toHaveCount(0)

    await page.locator('.sn-desktop').getByRole('button', { name: 'Sign Out' }).click()
    await expect(page).toHaveURL(/\/$/)

    await signIn(page, fixture.moderatorEmail, fixture.password)
    await page.goto('/admin')
    await expect(page.getByRole('heading', { name: 'Ops console' })).toBeVisible()
    const reportCard = page.locator('.wa-item', { hasText: fixture.browserReportDetails })
    await expect(reportCard).toBeVisible()
    await expect(reportCard).not.toContainText(fixture.visitorBEmail)
    await reportCard.getByRole('button', { name: 'Resolve' }).click()
    const dialog = page.locator('.wa-card', { has: page.getByRole('heading', { name: 'Resolve report' }) })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText(/does not remove the submission from the air/)).toBeVisible()
    await dialog.getByLabel('Notes').fill('browser review')
    await dialog.getByRole('button', { name: 'Resolve' }).click()
    await expect(page.locator('.wa-item', { hasText: fixture.browserReportDetails })).toHaveCount(0)
    await expect(page.getByText(fixture.visitorBEmail)).toHaveCount(0)
  })
})

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/auth')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign In' }).click()
  await expect(page).toHaveURL(/\/profile/, { timeout: 20_000 })
}
