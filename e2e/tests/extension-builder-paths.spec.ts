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
 * A condition with two paths in a real Chromium (add-condition-paths-tabs-and-google-files 3.10): ads above and
 * below a price. Cheap ads give their short sheet, dear ads their full sheet, and every ad adds one row. The
 * session builds the first path on a cheap ad, finds a dear one for the other path, and the saved workflow is
 * run for real. Nothing is scripted for the AI: every step is made by pointing and the panel's buttons.
 */

const ADS = [
  { name: 'Ad 1', price: '1 200,00 €' },
  { name: 'Ad 2', price: '1 800,00 €' },
  { name: 'Ad 3', price: '900,00 €' },
  { name: 'Ad 4', price: '2 000,00 €' },
]

test('items below a price give one file, items above another, and every item one row', async ({ runnerExtension }) => {
  test.setTimeout(360_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  const files: string[] = []
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Ads</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    const ad = Number(/\d+$/.exec(url)?.[0] ?? -1)
    if (url === '/ads') {
      html(`<h1>Ads</h1><ul id="list">${ADS.map((entry, i) => `<li><h2><a target="_blank" href="/ad/${i}">${entry.name}</a></h2></li>`).join('')}</ul>`)
    } else if (url.startsWith('/ad/')) {
      html(`<h1>${ADS[ad]?.name}</h1><p class="price">${ADS[ad]?.price}</p><a href="/file/short/${ad}" download="short.pdf">Short sheet</a> <a href="/file/full/${ad}" download="full.pdf">Full sheet</a>`)
    } else if (url.startsWith('/file/')) {
      files.push(url)
      response.setHeader('content-type', 'application/pdf')
      response.setHeader('content-disposition', `attachment; filename="${url.includes('short') ? 'short' : 'full'}.pdf"`)
      response.end(`%PDF-1.4 ${url}`)
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const list = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}/ads`

  const page = await context.newPage()
  await page.goto(list)
  await expect(page.getByRole('link')).toHaveCount(ADS.length)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, send, point, confirm, finish } = builderDriver(panel, background)
  const openAd = (index: number): Page => context.pages().find((open) => open.url().endsWith(`/ad/${index}`)) as Page

  await send({ type: 'builder-start', name: 'Sheets by price', goal: 'get the sheet that fits the price of every ad', provider: 'hosted' })

  // The first ad is opened for all of them.
  await point(page.getByRole('link', { name: 'Ad 1' }))
  await send({ type: 'builder-pick-group', mode: 'all' })
  await send({ type: 'builder-pick-action', action: 'open' })
  await confirm()
  expect((await state()).openRepeat).toEqual({ count: ADS.length })

  // The condition: the price, read as a number with a decimal comma, is less than 1500.
  await point(openAd(0).locator('.price'))
  await send({ type: 'builder-pick-action', action: 'condition', is: 'less', text: '1500', as: 'number', decimal: ',' })
  expect((await state()).stepResult).toMatchObject({ conditionMatched: true })
  await confirm()
  await send({ type: 'builder-condition-choice', otherwise: 'path' })
  expect((await state()).openPath).toMatchObject({ side: 'then', fits: true })

  // "If yes": the short sheet.
  await point(openAd(0).getByRole('link', { name: 'Short sheet' }))
  await send({ type: 'builder-pick-action', action: 'download' })
  await confirm()
  await send({ type: 'builder-end-path' })
  expect((await state()).openPath).toMatchObject({ side: 'else', fits: false, canFind: true })

  // "Otherwise": the shown ad is cheap, so another one is looked for. Ad 2 is dear.
  await send({ type: 'builder-find-path-item' })
  expect((await state()).notice ?? '').toContain('Item 2')
  await point(openAd(1).getByRole('link', { name: 'Full sheet' }))
  await send({ type: 'builder-pick-action', action: 'download' })
  await confirm()
  await send({ type: 'builder-end-path' })
  expect((await state()).openPath, (await state()).notice ?? '').toBeNull()

  // Behind both paths: the title, which every ad gives, and one row for each ad.
  await point(openAd(1).getByRole('heading', { name: 'Ad 2' }))
  await send({ type: 'builder-pick-action', action: 'read', name: 'title' })
  await confirm()
  await send({ type: 'builder-add-row', file: 'ads.csv', address: false })
  await confirm()
  await send({ type: 'builder-end-repeat' })
  expect((await state()).openRepeat).toBeNull()

  // The test run takes items of both kinds, so both paths are tested.
  files.length = 0
  const end = await finish()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })

  // Approved and run for real.
  const review = await openSidePanel(context, runnerExtension.extensionId)
  await review.locator('.workflow-open').click({ timeout: 10_000 })
  const job = review.locator('.workflow-details')
  await job.locator('.menu-row', { hasText: 'Checks' }).click()
  await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
  await review.getByRole('button', { name: /^Approve/ }).click()
  files.length = 0
  const folder = mkdtempSync(path.join(tmpdir(), 'bwa-paths-'))
  const cdp = await context.browser()?.newBrowserCDPSession()
  await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder })
  await job.getByRole('button', { name: 'Run now' }).click()
  await expect(job.locator('[data-run-now="running"]')).toBeVisible()
  await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 120_000 })
  await expect(job.locator('.last-run')).toContainText('Succeeded · just now')

  // Ads 1 and 3 are below 1500, ads 2 and 4 above: each got its own sheet, and none got both.
  expect([...files].sort()).toEqual(['/file/full/1', '/file/full/3', '/file/short/0', '/file/short/2'])
  const saved = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  const read = (name: string): string => readFileSync(path.join(folder, name), 'utf8')
  expect(saved.filter((name) => name.endsWith('.pdf')).map(read).sort(), saved.join('\n')).toEqual(['%PDF-1.4 /file/full/1', '%PDF-1.4 /file/full/3', '%PDF-1.4 /file/short/0', '%PDF-1.4 /file/short/2'])
  // The common step ran for every ad: one row for each of the four.
  const table = saved.find((name) => name.endsWith('.csv'))
  expect(table, saved.join('\n')).toBeDefined()
  expect(read(table as string).replace(/^﻿/, '').trim().split(/\r?\n/)).toEqual(['title', ...ADS.map((entry) => entry.name)])
  rmSync(folder, { recursive: true, force: true })
  server.closeAllConnections()
  server.close()
})
