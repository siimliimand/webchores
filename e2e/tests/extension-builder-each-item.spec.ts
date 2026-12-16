import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel, panelRequest } from '../support/runner.js'

/**
 * "For each item" in a real Chromium: a list whose items open in new tabs.
 * The session does ONE item (open, read, download), goes back — which closes
 * the item's tab — and the saved workflow repeats it for every item. Only
 * the model's answers are scripted.
 */

interface Status {
  status: string
  pendingRequest: { text: string } | null
  proposal: { each?: { count: number; names: string[] } } | null
  openRepeat?: { count: number } | null
  error: string | null
  draft: { replayPassed: boolean | null; replayError?: string } | null
  stepCount?: number
}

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
  const state = async (): Promise<Status> => (await panelRequest<{ session: Status }>(panel, { type: 'builder-get-state' })).session
  const send = async (message: Record<string, unknown>): Promise<void> => {
    expect(await panelRequest(panel, message), JSON.stringify(message)).toMatchObject({ ok: true })
  }
  const settle = async (): Promise<string> => {
    await expect.poll(async () => (await state()).status, { timeout: 60_000 }).not.toMatch(/first-request|proposing|running/)
    return (await state()).status
  }
  const script = (...answers: object[]) =>
    background.evaluate((values) => {
      ;(globalThis as unknown as { __bwa_test_builderAnswers: string[] }).__bwa_test_builderAnswers = values
    }, answers.map((answer) => '```json\n' + JSON.stringify(answer) + '\n```'))
  const idOf = async (role: string, name: string): Promise<string> => {
    const text = (await state()).pendingRequest?.text ?? ''
    const id = new RegExp(`"id": "(e\\d+)",\\s+"role": "${role}",\\s+"name": "${name}"`).exec(text)?.[1]
    expect(id, text.slice(-2000)).toBeDefined()
    return id as string
  }
  // Every step is its own instruction: the AI marks it "last", the user confirms it
  // (choosing "all items" on the first click) and the panel waits at "What next?".
  const confirm = async (each?: boolean): Promise<void> => {
    expect(await settle(), JSON.stringify(await state())).toBe('confirm')
    await send({ type: 'builder-confirm-step', ...(each !== undefined ? { each } : {}) })
    expect(await state(), (await state()).error ?? '').toMatchObject({ status: 'next-step', instruction: null })
  }

  await send({ type: 'builder-start', name: 'Data sheets', instruction: 'open the second item', goal: 'get the sheet of every item', provider: 'hosted' })
  await expect.poll(async () => (await state()).status).toBe('first-request')

  // The SECOND item, so "the first link" would be wrong.
  await script({ say: '', action: { kind: 'click', target: await idOf('link', 'Pine chair'), each: true, last: true, expect: { text: 'The item', textVisible: 'Pine chair' } } })
  await send({ type: 'builder-send-request' })
  expect(await settle()).toBe('confirm')
  expect((await state()).proposal?.each).toEqual({ count: ITEMS.length, names: ITEMS.slice(0, 3) })
  expect(context.pages().some((open) => open.url().endsWith('/item/1'))).toBe(true)
  await confirm(true)
  expect((await state()).openRepeat).toEqual({ count: ITEMS.length })

  // The item's page is read from here on: each answer names its element by what it is.
  const next = async (text: string, action: object): Promise<void> => {
    await script({ say: '', action: { ...action, last: true } })
    await send({ type: 'builder-next-step', text })
    if ((await settle()) === 'approval') {
      await send({ type: 'builder-approve-step' })
      await settle()
    }
    await confirm()
  }
  await next('read the title', { kind: 'extract', target: '@id(heading|Pine chair)', value: 'title', expect: { text: 'The title' } })
  await next('save the data sheet', { kind: 'download', target: '@id(link|Data sheet)', expect: { text: 'The file' } })

  // "Done with this item": the item's tab is closed and the list is in front.
  await send({ type: 'builder-end-repeat' })
  expect(await state()).toMatchObject({ status: 'next-step', openRepeat: null })
  await send({ type: 'builder-finish', anyway: true })
  expect(await settle(), (await state()).error ?? '').toBe('standing-questions')
  expect(context.pages().some((open) => open.url().includes('/item/'))).toBe(false)
  expect((await state()).stepCount).toBe(4)

  // The test run does three items, enough to show it is not only the first.
  files.length = 0
  await panelRequest(panel, { type: 'builder-standing-answers', nothingFound: 'stop', several: 'stop' })
  await expect.poll(async () => (await state()).status, { timeout: 100_000 }).toMatch(/draft-ready|replay-failed|error/)
  const end = await state()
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
  expect(read(table as string).replace(/^\uFEFF/, '').trim().split(/\r?\n/)).toEqual(['title', ...ITEMS])
  rmSync(folder, { recursive: true, force: true })
  // The run stayed in one tab of its own window.
  expect(context.pages().filter((open) => open.url().includes('/item/'))).toHaveLength(0)
  server.closeAllConnections()
  server.close()
})
