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
 * "For each item" in a real Chromium: a list whose items open in new tabs.
 * The session does ONE item (open, read, download), goes back — which closes
 * the item's tab — and the saved workflow repeats it for every item. Only
 * the model's answers are scripted.
 */

const ITEMS = ['Oak table', 'Pine chair', 'Birch shelf', 'Elm desk', 'Ash stool']

test('the work done for one item is repeated for every item, and item tabs are closed', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  const files: string[] = []
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Shop</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    const item = Number(/\d+$/.exec(url)?.[0] ?? -1)
    if (url === '/items') {
      // The list fills in piece by piece, like many do.
      html(`<h1>Items</h1><ul id="list"></ul><script>
        ${JSON.stringify(ITEMS)}.forEach((name, i) => setTimeout(() => {
          document.getElementById('list').insertAdjacentHTML('beforeend', '<li><h2><a target="_blank" href="/item/' + i + '">' + name + '</a></h2></li>')
        }, i * 150))
      </script>`)
    } else if (url.startsWith('/item/')) {
      html(`<h1>${ITEMS[item]}</h1><p class="price">${item + 1}0 EUR</p><a href="/file/${item}" download="sheet.pdf">Data sheet</a>`)
    } else if (url.startsWith('/file/')) {
      files.push(url)
      response.setHeader('content-type', 'application/pdf')
      response.setHeader('content-disposition', 'attachment; filename="sheet.pdf"')
      response.end(`%PDF-1.4 ${url}`)
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const list = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}/items`

  const page = await context.newPage()
  await page.goto(list)
  await expect(page.getByRole('link')).toHaveCount(ITEMS.length)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, send, script, point, describe, confirm, finish } = builderDriver(panel, background)

  // Starting asks nothing of the AI: the session points at once.
  await send({ type: 'builder-start', name: 'Data sheets', goal: 'get the sheet of every item', provider: 'hosted' })
  expect(await state()).toMatchObject({ status: 'pick', turnsUsed: 0 })

  // The SECOND item, so "the first link" would be wrong. All items are chosen on the card.
  await point(page.getByRole('link', { name: 'Pine chair' }))
  await send({ type: 'builder-pick-group', mode: 'all' })
  await script({ say: '', action: { kind: 'click', target: '@picked', each: true, expect: { text: 'The item', textVisible: 'Pine chair' } } })
  expect(await describe('open the item')).toBe('confirm')
  expect((await state()).proposal?.each).toEqual({ count: ITEMS.length, names: ITEMS.slice(0, 3) })
  const item = context.pages().find((open) => open.url().endsWith('/item/1')) as Page
  expect(item).toBeDefined()
  await confirm()
  expect((await state()).openRepeat).toEqual({ count: ITEMS.length })

  // One element, one step: the title, then the sheet, both on the item's own page.
  await point(item.getByRole('heading', { name: 'Pine chair' }))
  await script({ say: '', action: { kind: 'extract', target: '@picked', value: 'title', expect: { text: 'The title' } } })
  await describe('read the title')
  await confirm()
  // Plain text that is no entry of the page outline: the AI must still find it there.
  await point(item.locator('.price'))
  await script({ say: '', action: { kind: 'extract', target: '@picked', value: 'price', expect: { text: 'The price' } } })
  await describe('read the price')
  await confirm()
  await point(item.getByRole('link', { name: 'Data sheet' }))
  await script({ say: '', action: { kind: 'download', target: '@picked', expect: { text: 'The file' } } })
  await describe('save the data sheet')
  await confirm()

  // "Done with this item": the item's tab is closed and the list is in front.
  await send({ type: 'builder-end-repeat' })
  expect(await state()).toMatchObject({ status: 'pick', openRepeat: null })
  expect(context.pages().some((open) => open.url().includes('/item/'))).toBe(false)
  expect((await state()).stepCount).toBe(5)

  // The test run does three items, enough to show it is not only the first.
  files.length = 0
  const end = await finish()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
  expect(files).toEqual(['/file/0', '/file/1', '/file/2'])

  // Approved and run for real: every item, every file kept, and the titles as one CSV.
  const review = await openSidePanel(context, runnerExtension.extensionId)
  await review.locator('.workflow-open').click({ timeout: 10_000 })
  const job = review.locator('.workflow-details')
  await job.locator('.menu-row', { hasText: 'Checks' }).click()
  await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
  await review.getByRole('button', { name: /^Approve/ }).click()
  files.length = 0
  // Playwright gives every download a random name; the names matter here.
  const folder = mkdtempSync(path.join(tmpdir(), 'bwa-each-item-'))
  const cdp = await context.browser()?.newBrowserCDPSession()
  await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder })
  await job.getByRole('button', { name: 'Run now' }).click()
  await expect(job.locator('[data-run-now="running"]')).toBeVisible()
  await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 90_000 })
  await expect(job.locator('.last-run')).toContainText('Succeeded · just now')
  expect(files).toEqual(ITEMS.map((_, index) => `/file/${index}`))
  const saved = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  const read = (name: string): string => readFileSync(path.join(folder, name), 'utf8')
  const sheets = saved.filter((name) => name.endsWith('.pdf')).map(read).sort()
  expect(sheets, saved.join('\n')).toEqual(ITEMS.map((_, index) => `%PDF-1.4 /file/${index}`))
  const table = saved.find((name) => name.endsWith('.csv'))
  expect(table, saved.join('\n')).toBeDefined()
  expect(read(table as string).replace(/^\uFEFF/, '').trim().split(/\r?\n/)).toEqual(['price,title', ...ITEMS.map((name, index) => `${index + 1}0 EUR,${name}`)])
  rmSync(folder, { recursive: true, force: true })
  // The run stayed in one tab of its own window.
  expect(context.pages().filter((open) => open.url().includes('/item/'))).toHaveLength(0)
  server.closeAllConnections()
  server.close()
})
