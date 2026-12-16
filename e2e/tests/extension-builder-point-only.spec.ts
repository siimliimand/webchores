import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel, panelRequest } from '../support/runner.js'

/**
 * "Open every ad, go on only if Töö tüüp contains osaline, save the address",
 * taught by pointing only (add-point-first-building 8.1) in a real Chromium:
 * no AI request is sent before the end, and the file holds the addresses of the
 * part-time ads and of no other.
 */

interface Status {
  status: string
  turnsUsed: number
  picked: { id: string; name: string } | null
  pickedGroup: { count: number; chosen: boolean } | null
  pickedCaption?: string | null
  openRepeat?: { count: number } | null
  trial?: { items: Array<{ item: number; matched: boolean | null; failed?: unknown }>; ended: string } | null
  steps: string[]
  error: string | null
  draft: { replayPassed: boolean | null; replayError?: string } | null
}

const KINDS = ['osaline tööaeg', 'täistööaeg', 'Osaline', 'täistööaeg', 'täistööaeg', 'osaline', 'täistööaeg', 'OSALINE tööaeg']

test('a repeat with a condition and a row is taught by pointing only, and no request is sent', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end(`<!doctype html><meta charset="utf-8"><title>Ads</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    if (url === '/ads') {
      html(`<h1>Ads</h1><ul>${KINDS.map((_, index) => `<li class="ad"><a href="/ad/${index}">Ad number ${index}</a></li>`).join('')}</ul>`)
    } else if (url.startsWith('/ad/')) {
      const index = Number(url.slice(4))
      html(`<h1>Ad number ${index}</h1><dl><dt>Töö tüüp</dt><dd>${KINDS[index]}</dd><dt>Asukoht</dt><dd>Tallinn</dd></dl>`)
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/ads`)
  await expect(page.getByRole('link')).toHaveCount(KINDS.length)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const state = async (): Promise<Status> => (await panelRequest<{ session: Status }>(panel, { type: 'builder-get-state' })).session
  const send = async (message: Record<string, unknown>): Promise<void> => {
    const reply = await panelRequest(panel, message)
    expect(reply, JSON.stringify(message) + ' -> ' + JSON.stringify(reply)).toMatchObject({ ok: true })
  }
  const settle = async (): Promise<string> => {
    await expect.poll(async () => (await state()).status, { timeout: 60_000 }).not.toMatch(/first-request|proposing|running/)
    return (await state()).status
  }

  await send({ type: 'builder-start', name: 'Part-time ads', instruction: 'open every ad', goal: 'save the address of every part-time ad', provider: 'hosted' })
  await expect.poll(async () => (await state()).status).toBe('first-request')

  // 1. Point at an ad, choose all, open it.
  await send({ type: 'builder-pick-start' })
  await page.locator('li.ad a').first().click()
  await expect.poll(async () => (await state()).pickedGroup?.count, { timeout: 15_000 }).toBe(KINDS.length)
  await send({ type: 'builder-pick-group', mode: 'all' })
  await send({ type: 'builder-pick-action', action: 'open' })
  expect(await settle()).toBe('confirm')
  await send({ type: 'builder-confirm-step' })
  expect((await state()).openRepeat?.count).toBe(KINDS.length)
  await page.waitForURL(/\/ad\/\d+/)

  // 2. Point at the value under "Töö tüüp": go on only if it contains osaline.
  await send({ type: 'builder-pick-start' })
  await page.locator('dd').first().click()
  await expect.poll(async () => (await state()).picked?.id, { timeout: 15_000 }).toBeDefined()
  expect((await state()).pickedCaption).toBe('Töö tüüp')
  await send({ type: 'builder-pick-action', action: 'condition', text: 'osaline', is: 'contains' })
  expect(await settle()).toBe('confirm')
  await send({ type: 'builder-confirm-step' })

  // 3. Save the address of every ad that gets this far.
  await send({ type: 'builder-add-row', file: 'ads.csv', address: true })
  expect(await settle()).toBe('confirm')
  await send({ type: 'builder-confirm-step' })

  // 4. Try it on other items: a match and a miss are both seen; then back to the list.
  await send({ type: 'builder-try-repeat' })
  const tried = await state()
  // The shown ad (a match) and the second one (a miss) are both results, so trying stops there.
  expect(tried.trial, JSON.stringify(tried.trial)).toMatchObject({ ended: 'both-seen' })
  expect(tried.trial?.items.some((item) => item.matched === false), JSON.stringify(tried.trial)).toBe(true)
  expect(tried.trial?.items.every((item) => item.failed === undefined), JSON.stringify(tried.trial)).toBe(true)
  await send({ type: 'builder-end-repeat' })
  await send({ type: 'builder-finish' })
  expect(await settle(), (await state()).error ?? '').toBe('standing-questions')
  // Nothing was sent to a model, from the first click to here.
  expect((await state()).turnsUsed).toBe(0)

  await panelRequest(panel, { type: 'builder-standing-answers', nothingFound: 'stop', several: 'stop' })
  await expect.poll(async () => (await state()).status, { timeout: 100_000 }).toMatch(/draft-ready|replay-failed|error/)
  const end = await state()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })

  const review = await openSidePanel(context, runnerExtension.extensionId)
  await review.locator('.workflow-open').click({ timeout: 10_000 })
  const job = review.locator('.workflow-details')
  await job.locator('.menu-row', { hasText: 'Checks' }).click()
  await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
  await review.getByRole('button', { name: /^Approve/ }).click()
  const folder = mkdtempSync(path.join(tmpdir(), 'bwa-point-only-'))
  const cdp = await context.browser()?.newBrowserCDPSession()
  await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder })
  await job.getByRole('button', { name: 'Run now' }).click()
  await expect(job.locator('[data-run-now="running"]')).toBeVisible()
  await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 120_000 })
  await expect(job.locator('.last-run')).toContainText('Succeeded · just now')
  const saved = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  const table = saved.find((name) => name.endsWith('.csv'))
  expect(table, saved.join('\n')).toBeDefined()
  const lines = readFileSync(path.join(folder, table as string), 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/)
  const wanted = KINDS.map((kind, index) => (/osaline/i.test(kind) ? `${origin}/ad/${index}` : null)).filter((url): url is string => url !== null)
  expect(lines).toEqual(['URL', ...wanted])
  rmSync(folder, { recursive: true, force: true })
  server.closeAllConnections()
  server.close()
})
