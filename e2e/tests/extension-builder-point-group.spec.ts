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
 * Choosing the group by pointing (add-point-first-building 3.5) in a real
 * Chromium: a list of 30 ads with a banner built like an ad in the middle and
 * one promoted ad that is not like the others. The user clicks one ad, takes
 * the banner out, takes the promoted ad out and puts it back by clicking, then
 * opens every item. The run must open exactly the chosen ads. Only the model's
 * answers are scripted.
 */

const ADS = Array.from({ length: 30 }, (_, index) => `Ad ${index}`)
const PROMO = 'Promoted ad'
const CHOSEN = [...ADS, PROMO]

test('the group chosen by pointing and correcting is the one the run opens', async ({ runnerExtension }) => {
  // The run opens 31 ads with the default pause of 2 to 6 seconds between two of them.
  test.setTimeout(540_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  const hits: string[] = []
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Ads</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    if (url === '/ads') {
      const items = [
        ...ADS.slice(0, 5).map((name, index) => `<li class="listing ad"><a target="_blank" href="/ad/${index}">${name}</a></li>`),
        '<li class="banner"><a target="_blank" href="/banner">Sponsored</a></li>',
        ...ADS.slice(5).map((name, index) => `<li class="listing ad"><a target="_blank" href="/ad/${index + 5}">${name}</a></li>`),
        `<li class="listing promo"><a target="_blank" href="/ad/30">${PROMO}</a></li>`,
      ]
      html(`<h1>Ads</h1><ul>${items.join('')}</ul>`)
    } else if (url.startsWith('/ad/')) {
      const index = Number(url.slice(4))
      hits.push(url)
      html(`<h1>${CHOSEN[index]}</h1><p>Details</p>`)
    } else if (url === '/banner') {
      hits.push(url)
      html('<h1>Sponsored</h1>')
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const list = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}/ads`

  const page = await context.newPage()
  await page.goto(list)
  await expect(page.getByRole('link')).toHaveCount(32)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, send, script, point, describe, confirm, finish } = builderDriver(panel, background)
  const groupCount = async (): Promise<number | undefined> => (await state()).pickedGroup?.count

  // One click on "Ad 1" shows the group of everything like it, the banner included.
  await send({ type: 'builder-start', name: 'Ads', goal: 'read every ad', provider: 'hosted' })
  await point(page.locator('li.ad a').nth(1))
  await expect.poll(groupCount, { timeout: 15_000 }).toBe(32)
  expect((await state()).pickedGroup).toMatchObject({ chosen: false, choosable: true })
  expect(hits).toEqual([]) // the click never reached the page

  // "All 32 similar", then the banner is taken out and the promoted ad too.
  await send({ type: 'builder-pick-group', mode: 'all' })
  await page.locator('li.banner a').click()
  await expect.poll(groupCount).toBe(31)
  await page.locator('li.promo a').click()
  await expect.poll(groupCount).toBe(30)
  // The promoted ad is added again: the group is the 30 ads and it, never the banner.
  await page.locator('li.promo a').click()
  await expect.poll(groupCount).toBe(31)
  expect((await state()).pickedGroup).toMatchObject({ chosen: true, lastClick: 'added' })
  expect(hits).toEqual([])

  // Open every item: the step is for the group, whatever the AI says.
  await script({ say: '', action: { kind: 'click', target: '@picked', each: true, expect: { text: 'The ad', textVisible: 'Details' } } })
  expect(await describe('open every ad')).toBe('confirm')
  expect((await state()).proposal?.each?.count).toBe(31)
  await confirm()
  expect(await state()).toMatchObject({ openRepeat: { count: 31 } })

  // Read the title of the opened ad, end the item and finish.
  const opened = context.pages().find((open) => /\/ad\/\d+$/.test(open.url())) as Page
  await point(opened.getByRole('heading'))
  await script({ say: '', action: { kind: 'extract', target: '@picked', value: 'title', expect: { text: 'The title' } } })
  await describe('read the title')
  await confirm()
  // Before ending the repeat: try it on other items (no download, no row, no request).
  await send({ type: 'builder-try-repeat' })
  const tried = await state()
  expect(tried.trial?.items.map((item) => item.item)).toEqual([2, 3, 4])
  expect(tried.trial?.items.every((item) => item.failed === undefined && item.values.length === 1), JSON.stringify(tried.trial)).toBe(true)
  expect(tried.openRepeat).toMatchObject({ count: 31 })
  await send({ type: 'builder-end-repeat' })

  // The test run opens three ads; the approved run opens exactly the 31 chosen ones.
  const end = await finish()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })

  const review = await openSidePanel(context, runnerExtension.extensionId)
  await review.locator('.workflow-open').click({ timeout: 10_000 })
  const job = review.locator('.workflow-details')
  await job.locator('.menu-row', { hasText: 'Checks' }).click()
  await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
  await review.getByRole('button', { name: /^Approve/ }).click()
  hits.length = 0
  const folder = mkdtempSync(path.join(tmpdir(), 'bwa-point-group-'))
  const cdp = await context.browser()?.newBrowserCDPSession()
  await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder })
  await job.getByRole('button', { name: 'Run now' }).click()
  await expect(job.locator('[data-run-now="running"]')).toBeVisible()
  await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 300_000 })
  await expect(job.locator('.last-run')).toContainText('Succeeded · just now')
  expect([...hits].sort()).toEqual(CHOSEN.map((_, index) => `/ad/${index}`).sort())
  expect(hits).not.toContain('/banner')
  const saved = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  const table = saved.find((name) => name.endsWith('.csv'))
  expect(table, saved.join('\n')).toBeDefined()
  expect(readFileSync(path.join(folder, table as string), 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/)).toEqual(['title', ...CHOSEN])
  rmSync(folder, { recursive: true, force: true })
  server.closeAllConnections()
  server.close()
})
