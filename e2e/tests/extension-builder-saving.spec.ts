import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Page } from 'playwright'

import { answers, builderDriver, screenshots } from '../support/builder.js'
import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel } from '../support/runner.js'

/**
 * Saving data with the "Save data" card, against a fake Google server (simplify-saving-data 5.2): a list into a
 * Sheet that was made with its header, a list into a Sheet with other column names (matched on the card), and one
 * value with the date on two runs. The file itself is put into the session's slot as the file page would.
 */

const ADS = ['Ad 1', 'Ad 2', 'Ad 3']
const SHEET = 'e2e-sheet-123456'

const today = (): string => {
  const now = new Date()
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
}

async function site(): Promise<{ base: string; close(): void }> {
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Shop</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    const ad = Number(/\d+$/.exec(url)?.[0] ?? -1)
    if (url === '/ads') html(`<h1>Ads</h1><ul>${ADS.map((name, i) => `<li><h2><a href="/ad/${i}">${name}</a></h2></li>`).join('')}</ul>`)
    else if (url.startsWith('/ad/')) html(`<h1>${ADS[ad]}</h1>`)
    else if (url === '/price') html('<h1>Lamp</h1><p class="price">19,90 EUR</p>')
    else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

test.describe('Save data', () => {
  test.setTimeout(480_000)

  async function setup(runnerExtension: Parameters<Parameters<typeof test>[2]>[0]['runnerExtension'], header: string[]) {
    const { context, background } = runnerExtension
    await seedOnboardingSeen(runnerExtension)
    const shop = await site()
    await background.evaluate(async ({ sheet, columns }) => {
      const surface = (globalThis as unknown as { __bwa_test: { installFakeGoogle(id: string, header: string[]): Promise<void> } }).__bwa_test
      await surface.installFakeGoogle(sheet, columns)
    }, { sheet: SHEET, columns: header })
    const rows = (): Promise<unknown[][]> =>
      background.evaluate((sheet) => (globalThis as unknown as { __bwa_test: { fakeGoogleRows(id: string): unknown[][] } }).__bwa_test.fakeGoogleRows(sheet), SHEET)
    const page = await context.newPage()
    return { context, background, shop, rows, page }
  }

  /** Puts the file into the session's slot, as the file page does after the user chose it. */
  async function chooseFile(background: Parameters<typeof builderDriver>[1], panel: Page, columns?: Record<string, string>): Promise<void> {
    const id = await panel.evaluate(async () => {
      const reply = (await chrome.runtime.sendMessage({ type: 'builder-get-state' })) as { session: { workflowId: string } }
      return reply.session.workflowId
    })
    await background.evaluate(
      async ({ id, sheet, columns }) => {
        await chrome.storage.local.set({ [`googleFile:${id}:draft`]: { kind: 'google_sheet', fileId: sheet, name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1', ...(columns !== undefined ? { columns } : {}) } })
      },
      { id, sheet: SHEET, columns },
    )
  }

  async function approveAndRun(runnerExtension: Parameters<Parameters<typeof test>[2]>[0]['runnerExtension'], times: number): Promise<void> {
    const review = await openSidePanel(runnerExtension.context, runnerExtension.extensionId)
    await review.locator('.workflow-open').click({ timeout: 10_000 })
    const job = review.locator('.workflow-details')
    await job.locator('.menu-row', { hasText: 'Checks' }).click()
    await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
    await expect(review.locator('[data-google-approval]')).toContainText('Rows go to “Ads”')
    await review.getByRole('button', { name: /^Approve/ }).click()
    for (let n = 0; n < times; n++) {
      await job.getByRole('button', { name: 'Run now' }).click()
      await job.locator('[data-run-now="running"]').waitFor({ timeout: 5_000 }).catch(() => undefined)
      await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 120_000 })
      // A failed run says why here, which a row count cannot.
      await expect(job.locator('.last-run')).toContainText('Succeeded')
    }
  }

  test('a list goes into a Sheet that was made with its header, below it', async ({ runnerExtension }) => {
    const { context, background, shop, rows, page } = await setup(runnerExtension, ['title', 'URL'])
    await page.goto(`${shop.base}/ads`)
    const panel = await openSidePanel(context, runnerExtension.extensionId)
    await page.bringToFront()
    const { send, point, ask, confirm, finish, state } = builderDriver(panel, background)
    await send({ type: 'builder-start', name: 'Ads to a Sheet', goal: 'the title of every ad in my Sheet', provider: 'hosted' })
    await point(page.getByRole('link', { name: 'Ad 1' }))
    await send({ type: 'builder-pick-group', mode: 'all' })
    await ask('open every ad', answers.open(true))
    await confirm()
    await point(page.getByRole('heading', { name: 'Ad 1' }))
    await ask('read this as title', answers.read('title'))
    await confirm()
    await send({ type: 'builder-saving', do: 'open' })
    expect((await state()) as unknown).toMatchObject({ saving: { perItem: true, columns: ['title', 'URL'] } })
    await chooseFile(background, panel)
    await send({ type: 'builder-saving', do: 'set', patch: { destination: 'existing_sheet', ticked: ['title', 'page_url'] } })
    await send({ type: 'builder-saving', do: 'confirm' })
    await send({ type: 'builder-end-repeat' })
    const end = await finish()
    expect(end, JSON.stringify({ error: end.error })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
    expect(await rows()).toEqual([['title', 'URL']])
    await approveAndRun(runnerExtension, 1)
    await expect.poll(async () => (await rows()).length, { timeout: 20_000 }).toBe(1 + ADS.length)
    expect((await rows()).slice(1).map((row) => row[0])).toEqual(ADS)
    shop.close()
  })

  test('a list goes into a Sheet with other column names, under the names the user matched', async ({ runnerExtension }) => {
    const { context, background, shop, rows, page } = await setup(runnerExtension, ['Märkus', 'Pealkiri', 'Aadress'])
    await page.goto(`${shop.base}/ads`)
    const panel = await openSidePanel(context, runnerExtension.extensionId)
    await page.bringToFront()
    const { send, point, ask, confirm, finish } = builderDriver(panel, background)
    await send({ type: 'builder-start', name: 'Ads to my Sheet', goal: 'the title of every ad in my Sheet', provider: 'hosted' })
    await point(page.getByRole('link', { name: 'Ad 1' }))
    await send({ type: 'builder-pick-group', mode: 'all' })
    await ask('open every ad', answers.open(true))
    await confirm()
    await point(page.getByRole('heading', { name: 'Ad 1' }))
    await ask('read this as title', answers.read('title'))
    await confirm()
    await send({ type: 'builder-saving', do: 'open' })
    await chooseFile(background, panel, { title: 'Pealkiri', URL: 'Aadress' })
    await send({ type: 'builder-saving', do: 'set', patch: { destination: 'existing_sheet', ticked: ['title', 'page_url'] } })
    await send({ type: 'builder-saving', do: 'confirm' })
    await send({ type: 'builder-end-repeat' })
    const end = await finish()
    expect(end, JSON.stringify({ error: end.error })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
    await approveAndRun(runnerExtension, 1)
    await expect.poll(async () => (await rows()).length, { timeout: 20_000 }).toBe(1 + ADS.length)
    const added = (await rows()).slice(1)
    expect(added.map((row) => row[0])).toEqual(ADS.map(() => ''))
    expect(added.map((row) => row[1])).toEqual(ADS)
    expect(added.every((row) => String(row[2]).startsWith(shop.base))).toBe(true)
    shop.close()
  })

  test('one value with the date makes a row on each of two runs, also with the same price', async ({ runnerExtension }) => {
    const { context, background, shop, rows, page } = await setup(runnerExtension, ['price', 'Date'])
    await page.goto(`${shop.base}/price`)
    const panel = await openSidePanel(context, runnerExtension.extensionId)
    await page.bringToFront()
    const { send, point, ask, confirm, finish, state } = builderDriver(panel, background)
    await send({ type: 'builder-start', name: 'Lamp price', goal: 'the price of the lamp every day', provider: 'hosted' })
    await point(page.locator('.price'))
    await ask('read this as price', answers.read('price'))
    await confirm()
    await send({ type: 'builder-saving', do: 'open' })
    expect((await state()) as unknown).toMatchObject({ saving: { perItem: false, columns: ['price', 'URL', 'Date'] } })
    await panel.reload()
    await panel.getByRole('button', { name: 'New workflow' }).click()
    await expect(panel.locator('[data-saving-card]')).toBeVisible({ timeout: 10_000 })
    await screenshots(panel, 'saving-card-new-sheet')
    await chooseFile(background, panel)
    await send({ type: 'builder-saving', do: 'set', patch: { destination: 'existing_sheet', ticked: ['price', 'run_date'] } })
    await send({ type: 'builder-saving', do: 'confirm' })
    const end = await finish()
    expect(end, JSON.stringify({ error: end.error })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
    await approveAndRun(runnerExtension, 2)
    await expect.poll(async () => (await rows()).length, { timeout: 20_000 }).toBe(3)
    expect((await rows()).slice(1)).toEqual([['19,90 EUR', today()], ['19,90 EUR', today()]])
    shop.close()
  })
})
