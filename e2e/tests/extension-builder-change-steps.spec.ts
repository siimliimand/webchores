import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Page } from 'playwright'

import { answers, builderDriver, screenshots } from '../support/builder.js'
import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel } from '../support/runner.js'

/**
 * The whole flow of add-ai-judged-steps (8.2) in a real Chromium: a list of ads
 * with "Payment specialist" among them is read in rows and every ad is opened;
 * one step is cancelled while the AI still works on it, and an earlier step is
 * changed. The draft holds the confirmed steps and nothing else.
 */

const ADS = ['Cook', 'Payment specialist', 'Driver', 'Transfer clerk']

test('ads about payments are read and opened, a step is cancelled in time, and an earlier one is changed', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  const server = createServer((request, response) => {
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Ads</title><main>${body}</main>`)
    }
    const url = request.url ?? ''
    const ad = Number(/\d+$/.exec(url)?.[0] ?? -1)
    if (url === '/ads') {
      html(`<h1>Ads</h1><ul>${ADS.map((name, i) => `<li class="ad"><h2><a href="/ad/${i}">${name}</a></h2><span class="pay">${i + 1}000 EUR</span> <span class="town">Town ${i}</span></li>`).join('')}</ul>`)
    } else if (url.startsWith('/ad/')) html(`<h1>${ADS[ad]}</h1><p class="text">About ad ${ad}</p><button type="button">Pay now</button>`)
    else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const list = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}/ads`

  const page = await context.newPage()
  await page.goto(list)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await page.bringToFront()
  const { state, send, settle, scriptSlow, point, ask, confirm, finish } = builderDriver(panel, background)
  const pickAll = async (element: ReturnType<Page['locator']>): Promise<void> => {
    await point(element)
    await send({ type: 'builder-pick-group', mode: 'all' })
    expect((await state()).pickedGroup).toMatchObject({ count: ADS.length, chosen: true })
  }
  /** The steps of the list, those in a repeat one after the other, and what each read is called. */
  const steps = async () => (await state()).stepList.flatMap((entry) => ('steps' in entry ? entry.steps : [entry]))
  const reads = async (): Promise<string[]> => (await steps()).flatMap((step) => (step.value === undefined ? [] : [step.value]))

  await send({ type: 'builder-start', name: 'Ads', goal: '', provider: 'hosted' })

  // 1. The name of every ad, "Payment specialist" included, read on the list itself.
  await pickAll(page.locator('li.ad a').nth(1))
  expect(await ask('read the name', answers.read('name', true))).toBe('confirm')
  expect((await state()).moneyBlocked).toBeNull()
  await confirm()
  expect(page.url()).toBe(list)

  // 2. A step is cancelled while the AI works; its late answer changes nothing.
  await point(page.locator('li.ad .pay').first())
  await scriptSlow(6_000, { say: '', ...answers.read('late') })
  const asked = send({ type: 'builder-pick-choice', instruction: 'read the late one' }).catch(() => undefined)
  await expect.poll(async () => (await state()).status).toBe('proposing')
  await screenshots(panel, 'ai-works')
  await panel.locator('[data-cancel-step]').click()
  await expect.poll(async () => (await state()).status).toBe('pick')
  expect(await reads()).toEqual(['name'])
  await point(page.locator('li.ad .pay').first())
  await ask('read the pay', answers.read('pay'))
  await confirm()
  await asked
  await page.waitForTimeout(6_500)
  expect(await settle()).toBe('pick')
  expect(await reads()).toEqual(['name', 'pay'])
  await send({ type: 'builder-end-repeat' })

  // 3. Every ad is opened, though one of them is called "Payment specialist".
  await pickAll(page.locator('li.ad a').first())
  expect(await ask('open every ad', answers.open(true)), (await state()).notice ?? '').toBe('confirm')
  await confirm()
  await point(page.locator('p.text'))
  await ask('read the text', answers.read('text'))
  await confirm()

  // A clear payment button is refused, whatever the AI says about it.
  await point(page.getByRole('button', { name: 'Pay now' }))
  await ask('press it', { action: { kind: 'click', target: '@picked', expect: { text: 'Something' } } })
  expect(await state()).toMatchObject({ status: 'pick' })
  expect((await state()).moneyBlocked).toContain('does not press payment buttons')
  await send({ type: 'builder-end-repeat' })
  const before = await steps()
  expect(await reads()).toEqual(['name', 'pay', 'text'])

  // 4. The second step is shown again: the town instead of the pay. The later steps still work and stay.
  const second = before.find((step) => step.value === 'pay')
  expect(second?.canChange).toBe(true)
  await panel.locator(`[data-change-step="${second?.id}"]`).click()
  await screenshots(panel, 'step-edit')
  await panel.locator('[data-show-again]').click()
  await expect.poll(async () => (await state()).change?.stepId, { timeout: 30_000 }).toBe(second?.id)
  await expect.poll(async () => (await state()).status, { timeout: 30_000 }).toBe('pick')
  await screenshots(panel, 'changing')
  const again = context.pages().filter((open) => open.url() === list).at(-1) as Page
  await point(again.locator('li.ad .town').first())
  await ask('read the town', answers.read('town'))
  // A changed read keeps its name, so rows and conditions stay valid, unless the user gives another.
  await confirm({ valueName: 'town' })
  await expect.poll(async () => (await state()).change ?? null, { timeout: 60_000 }).toBeNull()
  expect(await reads(), (await state()).notice ?? '').toEqual(['name', 'town', 'text'])
  expect((await steps()).map((step) => step.kind)).toEqual(before.map((step) => step.kind))

  // 5. The draft: the confirmed steps and nothing else.
  const end = await finish()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
  const doc = await background.evaluate(async () => {
    const all = (await chrome.storage.local.get(null)) as Record<string, unknown>
    type Doc = { name?: string; steps?: Array<Record<string, unknown>> }
    type Rec = { versions?: Record<string, { doc?: Doc }> }
    for (const value of Object.values(all)) {
      if (typeof value !== 'object' || value === null) continue
      for (const record of [value as Rec, ...(Object.values(value) as Rec[])]) {
        const found = Object.values(record?.versions ?? {}).find((entry) => entry?.doc?.name === 'Ads')
        if (found?.doc !== undefined) return found.doc
      }
    }
    return null
  })
  const text = JSON.stringify(doc)
  for (const name of ['name', 'town', 'text']) expect(text).toContain(`"${name}"`)
  for (const gone of ['"late"', '"pay"', 'Pay now', '.pay']) expect(text).not.toContain(gone)
  server.closeAllConnections()
  server.close()
})
