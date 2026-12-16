import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Page } from 'playwright'

import { builderDriver } from '../support/builder.js'
import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel } from '../support/runner.js'

/**
 * Tabs in a real Chromium (add-condition-paths-tabs-and-google-files 5.4): a repeat in `main` reads a value in a
 * second tab for each item and goes on in `main`; a third tab is opened after the repeat. The session makes the
 * tabs by buttons (no AI request), and the saved workflow runs for real with one row for each item.
 */

const ADS = ['Ad 1', 'Ad 2', 'Ad 3']

test('a second tab is read for each item, the work goes on in main, and a third tab follows', async ({ runnerExtension }) => {
  test.setTimeout(360_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Shop</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    const ad = Number(/\d+$/.exec(url)?.[0] ?? -1)
    if (url === '/ads') html(`<h1>Ads</h1><ul>${ADS.map((name, i) => `<li><h2><a href="/ad/${i}">${name}</a></h2></li>`).join('')}</ul>`)
    else if (url.startsWith('/ad/')) html(`<h1>${ADS[ad]}</h1>`)
    else if (url === '/prices') html('<h1>Prices</h1><p class="market">Market 100 EUR</p>')
    else if (url === '/totals') html('<h1>Totals</h1><p class="total">Total 300 EUR</p>')
    else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${base}/ads`)
  await expect(page.getByRole('link')).toHaveCount(ADS.length)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, send, point, confirm, finish } = builderDriver(panel, background)
  const tabPage = (suffix: string): Page => context.pages().find((open) => open.url().endsWith(suffix)) as Page

  await send({ type: 'builder-start', name: 'Market prices', goal: 'the market price of every ad', provider: 'hosted' })
  await point(page.getByRole('link', { name: 'Ad 1' }))
  await send({ type: 'builder-pick-group', mode: 'all' })
  await send({ type: 'builder-pick-action', action: 'open' })
  await confirm()
  expect((await state()).openRepeat).toEqual({ count: ADS.length })

  // In the item: the title, in main.
  await point(page.getByRole('heading', { name: 'Ad 1' }))
  await send({ type: 'builder-pick-action', action: 'read', name: 'title' })
  await confirm()

  // A second tab, by a button: no AI request.
  const turns = (await state()).turnsUsed
  await send({ type: 'builder-open-tab', name: 'Prices', url: `${base}/prices` })
  expect(await state()).toMatchObject({ status: 'pick', tabs: { names: ['main', 'Prices'], active: 'Prices' }, turnsUsed: turns })
  const prices = tabPage('/prices')
  await expect(prices.locator('.market')).toBeVisible()
  await point(prices.locator('.market'))
  await send({ type: 'builder-pick-action', action: 'read', name: 'market' })
  await confirm()

  // Back in main, which shows the item as it was left; the row is made there and the item ends.
  await send({ type: 'builder-go-to-tab', name: 'main' })
  expect((await state()).tabs).toMatchObject({ active: 'main' })
  await send({ type: 'builder-add-row', file: 'market.csv', address: false })
  await confirm()
  await send({ type: 'builder-end-repeat' })
  expect((await state()).openRepeat).toBeNull()

  // A third tab after the repeat.
  await send({ type: 'builder-open-tab', name: 'Totals', url: `${base}/totals` })
  const totals = tabPage('/totals')
  await expect(totals.locator('.total')).toBeVisible()
  await point(totals.locator('.total'))
  await send({ type: 'builder-pick-action', action: 'read', name: 'total' })
  await confirm()
  expect((await state()).tabs).toMatchObject({ names: ['main', 'Prices', 'Totals'], active: 'Totals' })

  const end = await finish()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })

  // Approved and run for real.
  const review = await openSidePanel(context, runnerExtension.extensionId)
  await review.locator('.workflow-open').click({ timeout: 10_000 })
  const job = review.locator('.workflow-details')
  await job.locator('.menu-row', { hasText: 'Checks' }).click()
  await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
  await review.getByRole('button', { name: /^Approve/ }).click()
  const folder = mkdtempSync(path.join(tmpdir(), 'bwa-tabs-'))
  const cdp = await context.browser()?.newBrowserCDPSession()
  await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder })
  await job.getByRole('button', { name: 'Run now' }).click()
  await expect(job.locator('[data-run-now="running"]')).toBeVisible()
  await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 120_000 })
  await expect(job.locator('.last-run')).toContainText('Succeeded · just now')

  const saved = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  const table = saved.find((name) => name.endsWith('.csv'))
  expect(table, saved.join('\n')).toBeDefined()
  const rows = readFileSync(path.join(folder, table as string), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/)
  expect(rows).toEqual(['market,title', ...ADS.map((name) => `Market 100 EUR,${name}`)])
  rmSync(folder, { recursive: true, force: true })
  server.closeAllConnections()
  server.close()
})
