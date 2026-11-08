import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'

/**
 * Signed-in report and ops console checks.
 * Started only by scripts/emulator-e2e-lifecycle.ps1, which serves the app
 * against local emulators and deletes the fixture file when it exits.
 * Confirm/submit is not completed here: the production bundle has no web
 * Firebase config, and this suite must not rebuild it against the emulator.
 * The harness covers those mutations over HTTP.
 */
const enabled = process.env.E2E_LIFECYCLE === '1'

type Fixture = {
  baseURL: string
  visitorCookie: string
  moderatorCookie: string
  visitorEmail: string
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
    await expect(formError).toContainText('Firebase client configuration is incomplete')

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
})
