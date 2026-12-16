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
 * "Open every ad on every result page, go on only if Töö tüüp contains
 * osaline, save the title and the address", taught in the panel by pointing
 * only (add-pointing-led-steps 7.2) in a real Chromium. The fields of an ad are
 * plain blocks whose order differs between ads, as on cvkeskus.ee: no AI request is sent,
 * and the file holds the part-time ads of both pages and no other.
 */

const KINDS = ['osaline tööaeg', 'täistööaeg', 'Osaline', 'täistööaeg', 'täistööaeg', 'osaline', 'täistööaeg', 'OSALINE tööaeg']

const PER_PAGE = 5

/** Pictures of the step list for the eye: set BWA_SHOTS to a folder. */
async function screenshots(panel: Page, name: string): Promise<void> {
  const folder = process.env.BWA_SHOTS
  if (folder === undefined) return
  const before = panel.viewportSize()
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const width of [320, 420]) {
      await panel.emulateMedia({ colorScheme })
      await panel.setViewportSize({ width, height: 900 })
      await panel.screenshot({ path: path.join(folder, `${name}-${colorScheme}-${width}.png`), fullPage: true })
    }
  }
  await panel.emulateMedia({ colorScheme: 'light' })
  if (before !== null) await panel.setViewportSize(before)
}

test('a repeat with a condition, a row and result pages is taught by pointing only, and no request is sent', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end(`<!doctype html><meta charset="utf-8"><title>Ads</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    if (url === '/ads' || url === '/ads?page=2') {
      const second = url.endsWith('2')
      const ads = KINDS.map((_, index) => index).filter((index) => (index >= PER_PAGE) === second)
      html(`<h1>Ads</h1><ul class="list">${ads.map((index) => `<li class="ad"><a href="/ad/${index}">Ad number ${index}</a></li>`).join('')}</ul>
        <nav aria-label="Pages">${second ? '<a href="/ads">1</a> <span>2</span>' : '<span>1</span> <a href="/ads?page=2">2</a> <a rel="next" href="/ads?page=2">Next</a>'}</nav>`)
    } else if (url.startsWith('/ad/')) {
      const index = Number(url.slice(4))
      html(`<h1>Ad number ${index}</h1><aside><h2>Info</h2><div>${(index % 2 === 0 ? ['Töö tüüp', 'Asukoht'] : ['Brutopalk', 'Asukoht', 'Töö tüüp']).map((caption) => `<div class="row"><div>${caption}</div><div class="value">${caption === 'Töö tüüp' ? KINDS[index] : 'Tallinn'}</div></div>`).join('')}</div></aside>`)
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/ads`)
  await expect(page.locator('li.ad a')).toHaveCount(PER_PAGE)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, point } = builderDriver(panel, background)
  const press = (name: string): Promise<void> => panel.locator('.builder').getByRole('button', { name, exact: true }).first().click()
  const keep = async (): Promise<void> => {
    await expect.poll(async () => (await state()).status, { timeout: 60_000 }).toBe('confirm')
    await press('Confirm — keep this step')
    await expect.poll(async () => (await state()).status).toBe('pick')
  }

  // The start screen: a name is enough.
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('Workflow name').fill('Part-time ads')
  await panel.locator('input[name="builder-route"][value="hosted"]').check()
  await panel.getByRole('button', { name: 'Start the session' }).click()
  await expect(panel.getByRole('heading', { name: 'Point at the first element' })).toBeVisible()

  // 1. Point at an ad, choose all, open it.
  await point(page.locator('li.ad a').first())
  await panel.getByLabel(`All ${PER_PAGE} similar`).click()
  await expect(panel.getByLabel(`All ${PER_PAGE} similar`)).toBeChecked()
  await screenshots(panel, 'picked-group')
  await press('Open')
  await keep()
  await page.waitForURL(/\/ad\/\d+/)
  await expect(panel.locator('[data-step-block][data-open="true"]')).toContainText(`For each of ${PER_PAGE} items`)

  // Nothing is done on the item yet: the repeat cannot be ended.
  await press('Done with this item')
  await expect(panel.locator('[data-session-notice]')).toContainText('Nothing is done on the item yet')

  // 2. Read the title.
  await point(page.getByRole('heading', { level: 1 }))
  await press('Read the value')
  await panel.getByLabel('Name of the value').fill('title')
  await press('Read it')
  await keep()

  // 3. Point at the value under "Töö tüüp": go on only if it contains osaline.
  await point(page.locator('.value').first())
  expect((await state()).pickedCaption).toBe('Töö tüüp')
  await screenshots(panel, 'picked-value')
  await press('Go on only if it contains…')
  await panel.getByLabel('Text the value is compared with').fill('osaline')
  await press('Add the condition')
  await keep()

  // 4. Save the title and the address of every ad that gets this far.
  await press('Save a row for each item')
  await expect(panel.locator('[data-add-row]')).toContainText('Also saved: title.')
  await panel.getByLabel('File name').fill('ads.csv')
  await press('Add the row')
  await keep()
  await screenshots(panel, 'open-repeat')

  // 5. Back to the list, and the repeat can still be tried: a match and a miss are both seen.
  await press('Done with this item')
  await expect(panel.locator('[data-step-block][data-open="false"]')).toBeVisible()
  expect(new URL(page.url()).pathname).toBe('/ads')
  await press('Try on other items')
  await expect.poll(async () => (await state()).trial?.ended, { timeout: 60_000 }).toBe('both-seen')
  const tried = await state()
  expect(tried.trial?.items.some((item) => item.matched === false), JSON.stringify(tried.trial)).toBe(true)
  expect(tried.trial?.items.every((item) => item.failed === undefined), JSON.stringify(tried.trial)).toBe(true)
  await expect.poll(() => new URL(page.url()).pathname).toBe('/ads')

  // 6. Opening the item again adds nothing and loses nothing; then it is ended once more.
  await press('Reopen the item')
  await expect(panel.locator('[data-step-block][data-open="true"]')).toBeVisible({ timeout: 30_000 })
  expect(new URL(page.url()).pathname).toBe('/ad/0')
  await press('Done with this item')
  await expect(panel.locator('[data-step-block][data-open="false"]')).toBeVisible({ timeout: 30_000 })

  // 7. Point at the pager: the same for all result pages.
  await point(page.getByRole('link', { name: 'Next' }))
  await press('Repeat for all result pages')
  await keep()
  await expect(panel.locator('[data-step-block]')).toContainText('on all result pages')
  await screenshots(panel, 'ended-repeat')

  // 8. Finish. Nothing was sent to a model, from the first click to here.
  await press('That’s everything')
  await expect.poll(async () => (await state()).status, { timeout: 15_000 }).toBe('standing-questions')
  expect((await state()).turnsUsed ?? 0).toBe(0)
  await panel.locator('input[name="builder-nothingFound"][value="stop"]').check()
  await panel.locator('input[name="builder-several"][value="stop"]').check()
  await press('Confirm the answers')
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
  const wanted = KINDS.map((kind, index) => (/osaline/i.test(kind) ? `${origin}/ad/${index},Ad number ${index}` : null)).filter((line): line is string => line !== null)
  expect(lines).toEqual(['URL,title', ...wanted])
  rmSync(folder, { recursive: true, force: true })
  server.closeAllConnections()
  server.close()
})
