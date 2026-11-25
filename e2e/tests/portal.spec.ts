import { expect, test } from '../support/fixtures.js'
import type { Page } from 'playwright'

async function signIn(page: Page, portalBaseUrl: string): Promise<void> {
  await page.goto(`${portalBaseUrl}/signin`)
  await page.getByLabel('Username').fill('demo')
  await page.getByLabel('Password').fill('hunter2')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/statements$/)
}

test.describe('fixture portal', () => {
  test('sign in reaches the statements page', async ({ extension, portal }) => {
    const page = await extension.context.newPage()
    await signIn(page, portal.baseUrl)
    await expect(page.getByRole('heading', { name: 'Statements' })).toBeVisible()
  })

  test('Export CSV fires a download event', async ({ extension, portal }) => {
    const page = await extension.context.newPage()
    await signIn(page, portal.baseUrl)
    await page.goto(`${portal.baseUrl}/download/blob`)

    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export CSV' }).click()
    const download = await downloadPromise

    expect(download.suggestedFilename()).toBe('export.csv')
  })

  test('trusted click is accepted, element.click() is ignored', async ({
    extension,
    portal,
  }) => {
    const page = await extension.context.newPage()
    await page.goto(`${portal.baseUrl}/trusted`)

    // A driver click arrives as a real CDP input event (isTrusted === true):
    // the behaviour the interpreter's locator clicks get for free.
    await page.getByRole('button', { name: 'Trusted only' }).click()
    await expect(page.getByRole('status')).toContainText('Accepted')

    // element.click() from page script is what a content-script fallback
    // would do; the portal rejects it, so the interpreter must never rely on it.
    await page
      .getByRole('button', { name: 'Trusted only' })
      .evaluate((element) => element.click())
    await expect(page.getByRole('status')).toContainText('Ignored untrusted event')
  })

  test('drifted mount renames the sign-in button', async ({
    extension,
    portal,
  }) => {
    const page = await extension.context.newPage()

    await page.goto(`${portal.baseUrl}/signin`)
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()

    await page.goto(`${portal.baseUrl}/drift/signin`)
    await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0)
  })
})
