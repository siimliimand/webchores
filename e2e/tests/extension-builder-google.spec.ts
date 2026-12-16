import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Page } from 'playwright'

import { builderDriver } from '../support/builder.js'
import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel } from '../support/runner.js'

/**
 * Adding rows to a Google Sheet, against a fake Google server (add-condition-paths-tabs-and-google-files 7.7).
 * The repeat collects one row for each item in `main`, the work goes on in a second tab, and the rows are added
 * after the run succeeded. Checked: a successful run adds its rows; a lost answer adds them once, not twice; a
 * failed run adds nothing. The fake Google server runs inside the extension's service worker (e2e build only).
 */

const ADS = ['Ad 1', 'Ad 2', 'Ad 3']
const SHEET = 'e2e-sheet-123456'

test('rows are added to a Sheet after a successful run, once after a lost answer, and not after a failed run', async ({ runnerExtension }) => {
  test.setTimeout(480_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  let listBroken = false
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Shop</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    const ad = Number(/\d+$/.exec(url)?.[0] ?? -1)
    if (url === '/ads') html(listBroken ? '<h1>Ads</h1><p>No ads today</p>' : `<h1>Ads</h1><ul>${ADS.map((name, i) => `<li><h2><a href="/ad/${i}">${name}</a></h2></li>`).join('')}</ul>`)
    else if (url.startsWith('/ad/')) html(`<h1>${ADS[ad]}</h1>`)
    else if (url === '/totals') html('<h1>Totals</h1><p class="total">Total 300 EUR</p>')
    else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`
  await background.evaluate(async (sheet) => {
    const surface = (globalThis as unknown as { __bwa_test: { installFakeGoogle(id: string, header: string[]): Promise<void> } }).__bwa_test
    await surface.installFakeGoogle(sheet, ['title'])
  }, SHEET)
  const rows = (): Promise<unknown[][]> =>
    background.evaluate((sheet) => (globalThis as unknown as { __bwa_test: { fakeGoogleRows(id: string): unknown[][] } }).__bwa_test.fakeGoogleRows(sheet), SHEET)

  const page = await context.newPage()
  await page.goto(`${base}/ads`)
  await expect(page.getByRole('link')).toHaveCount(ADS.length)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, send, point, confirm, finish } = builderDriver(panel, background)

  await send({ type: 'builder-start', name: 'Ads to a Sheet', goal: 'the title of every ad in my Sheet', provider: 'hosted' })
  await point(page.getByRole('link', { name: 'Ad 1' }))
  await send({ type: 'builder-pick-group', mode: 'all' })
  await send({ type: 'builder-pick-action', action: 'open' })
  await confirm()
  await point(page.getByRole('heading', { name: 'Ad 1' }))
  await send({ type: 'builder-pick-action', action: 'read', name: 'title' })
  await confirm()
  // The rows go to a Google Sheet; the file itself is chosen later, on the workflow's page.
  await send({ type: 'builder-add-row', file: 'Ads', address: false, to: 'google_sheet' })
  expect((await state()).proposal).toMatchObject({ row: { to: 'google_sheet', file: 'Ads' } })
  await confirm()
  await send({ type: 'builder-end-repeat' })

  // The work goes on in a second tab.
  await send({ type: 'builder-open-tab', name: 'Totals', url: `${base}/totals` })
  const totals = context.pages().find((open) => open.url().endsWith('/totals')) as Page
  await expect(totals.locator('.total')).toBeVisible()
  await point(totals.locator('.total'))
  await send({ type: 'builder-pick-action', action: 'read', name: 'total' })
  await confirm()

  const end = await finish()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
  // The test run adds nothing, whatever it read.
  expect(await rows()).toEqual([['title']])

  // The file is chosen on this device: kept under workflow and step id, never in the document.
  const ids = await background.evaluate(async () => {
    const all = (await chrome.storage.local.get(null)) as Record<string, unknown>
    type Doc = { steps?: Array<{ id: string; type: string; to?: string }> }
    type Rec = { id?: string; versions?: Record<string, { doc?: Doc }> }
    for (const value of Object.values(all)) {
      if (typeof value !== 'object' || value === null) continue
      const records = (value as Rec).versions !== undefined ? [value as Rec] : (Object.values(value) as Rec[])
      for (const record of records) {
        const step = Object.values(record?.versions ?? {}).flatMap((entry) => entry?.doc?.steps ?? []).find((candidate) => candidate.type === 'collect' && candidate.to === 'google_sheet')
        if (record?.id !== undefined && step !== undefined) return { workflowId: record.id, stepId: step.id }
      }
    }
    return null
  })
  expect(ids).not.toBeNull()
  await background.evaluate(
    async ({ workflowId, stepId, sheet }) => {
      await chrome.storage.local.set({ [`googleFile:${workflowId}:${stepId}`]: { kind: 'google_sheet', fileId: sheet, name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' } })
    },
    { ...(ids as { workflowId: string; stepId: string }), sheet: SHEET },
  )

  const review = await openSidePanel(context, runnerExtension.extensionId)
  await review.locator('.workflow-open').click({ timeout: 10_000 })
  const job = review.locator('.workflow-details')
  await job.locator('.menu-row', { hasText: 'Checks' }).click()
  await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
  await expect(review.locator('[data-google-approval]')).toContainText('Rows go to “Ads”')
  await review.getByRole('button', { name: /^Approve/ }).click()
  const runNow = async (): Promise<void> => {
    await job.getByRole('button', { name: 'Run now' }).click()
    // A run that cannot start its work ends before the button is seen "running".
    await job.locator('[data-run-now="running"]').waitFor({ timeout: 5_000 }).catch(() => undefined)
    await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 120_000 })
  }

  // 1. A successful run adds one row for each ad, after the run.
  await runNow()
  await expect(job.locator('.last-run')).toContainText('Succeeded · just now')
  await expect.poll(rows, { timeout: 20_000 }).toEqual([['title'], ...ADS.map((name) => [name])])

  // 2. The answer to the next addition is lost: the rows wait and are sent again, and are there once.
  await background.evaluate(() => (globalThis as unknown as { __bwa_test: { fakeGoogleLoseNextAnswer(): void } }).__bwa_test.fakeGoogleLoseNextAnswer())
  await runNow()
  await background.evaluate(async ({ workflowId, stepId }) => {
    await (globalThis as unknown as { __bwa_test: { googleSendNow(w: string, s: string): Promise<unknown> } }).__bwa_test.googleSendNow(workflowId, stepId)
  }, ids as { workflowId: string; stepId: string })
  expect(await rows()).toEqual([['title'], ...ADS.map((name) => [name]), ...ADS.map((name) => [name])])

  // 3. A run that cannot do its work (the list is gone) adds nothing.
  listBroken = true
  await runNow()
  await expect(job.locator('.last-run')).not.toContainText('Succeeded · just now')
  expect((await rows()).length).toBe(1 + 2 * ADS.length)

  server.closeAllConnections()
  server.close()
})
