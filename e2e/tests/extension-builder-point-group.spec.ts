import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel, panelRequest } from '../support/runner.js'

/**
 * Choosing the group by pointing (add-point-first-building 3.5) in a real
 * Chromium: a list of 30 ads with a banner built like an ad in the middle and
 * one promoted ad that is not like the others. The user clicks one ad, takes
 * the banner out, takes the promoted ad out and puts it back by clicking, then
 * opens every item. The run must open exactly the chosen ads. Only the model's
 * answers are scripted.
 */

interface Status {
  status: string
  pendingRequest: { text: string } | null
  picked: { id: string; name: string } | null
  pickedGroup: { count: number; chosen: boolean; choosable: boolean; lastClick?: string } | null
  proposal: { each?: { count: number } } | null
  openRepeat?: { count: number } | null
  trial?: { items: Array<{ item: number; values: unknown[]; failed?: unknown }> } | null
  error: string | null
  draft: { replayPassed: boolean | null; replayError?: string } | null
}

const ADS = Array.from({ length: 30 }, (_, index) => `Ad ${index}`)
const PROMO = 'Promoted ad'
const CHOSEN = [...ADS, PROMO]

test('the group chosen by pointing and correcting is the one the run opens', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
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
  const state = async (): Promise<Status> => (await panelRequest<{ session: Status }>(panel, { type: 'builder-get-state' })).session
  const send = async (message: Record<string, unknown>): Promise<void> => {
    const reply = await panelRequest(panel, message)
    expect(reply, JSON.stringify(message) + ' -> ' + JSON.stringify(reply)).toMatchObject({ ok: true })
  }
  const settle = async (): Promise<string> => {
    await expect.poll(async () => (await state()).status, { timeout: 60_000 }).not.toMatch(/first-request|proposing|running/)
    return (await state()).status
  }
  const script = (...answers: object[]) =>
    background.evaluate((values) => {
      ;(globalThis as unknown as { __bwa_test_builderAnswers: string[] }).__bwa_test_builderAnswers = values
    }, answers.map((answer) => '```json\n' + JSON.stringify(answer) + '\n```'))
  const groupCount = async (): Promise<number | undefined> => (await state()).pickedGroup?.count

  // The first answer is a question, so that the user can point.
  await send({ type: 'builder-start', name: 'Ads', instruction: 'open every ad', goal: 'read every ad', provider: 'hosted' })
  await expect.poll(async () => (await state()).status).toBe('first-request')
  await script({ say: 'Which ones?', questions: ['Which ones?'] })
  await send({ type: 'builder-send-request' })
  expect(await settle()).toBe('questions')

  // Pointing: one click on "Ad 1" shows the group of everything like it, the banner included.
  await send({ type: 'builder-pick-start' })
  const ad = page.locator('li.ad a').nth(1)
  await ad.click()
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
  const pickedId = (await state()).picked?.id as string
  expect(pickedId).toBeDefined()
  await script({ say: '', action: { kind: 'click', target: pickedId, each: true, last: true, expect: { text: 'The ad', textVisible: 'Details' } } })
  await send({ type: 'builder-pick-choice', choice: 'do-this', instruction: 'open every ad' })
  expect(await settle()).toBe('confirm')
  expect((await state()).proposal?.each?.count).toBe(31)
  await send({ type: 'builder-confirm-step' })
  expect(await state()).toMatchObject({ status: 'next-step', openRepeat: { count: 31 } })

  // Read the title of the opened ad, end the item and finish.
  await script({ say: '', action: { kind: 'extract', target: '@id(heading|Ad 1)', value: 'title', last: true, expect: { text: 'The title' } } })
  await send({ type: 'builder-next-step', text: 'read the title' })
  if ((await settle()) === 'approval') {
    await send({ type: 'builder-approve-step' })
    await settle()
  }
  await send({ type: 'builder-confirm-step' })
  // Before ending the repeat: try it on other items (no download, no row, no request).
  await send({ type: 'builder-try-repeat' })
  const tried = await state()
  expect(tried.trial?.items.map((item) => item.item)).toEqual([2, 3, 4])
  expect(tried.trial?.items.every((item) => item.failed === undefined && item.values.length === 1), JSON.stringify(tried.trial)).toBe(true)
  expect(tried.openRepeat).toMatchObject({ count: 31 })
  await send({ type: 'builder-end-repeat' })
  await send({ type: 'builder-finish' })
  expect(await settle(), (await state()).error ?? '').toBe('standing-questions')

  // The test run opens three ads; the approved run opens exactly the 31 chosen ones.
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
  hits.length = 0
  const folder = mkdtempSync(path.join(tmpdir(), 'bwa-point-group-'))
  const cdp = await context.browser()?.newBrowserCDPSession()
  await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder })
  await job.getByRole('button', { name: 'Run now' }).click()
  await expect(job.locator('[data-run-now="running"]')).toBeVisible()
  await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 120_000 })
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
