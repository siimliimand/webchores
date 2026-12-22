import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { builderDriver, screenshots } from '../support/builder.js'
import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel } from '../support/runner.js'

/**
 * The AI leads (add-ai-led-building), in a real Chromium with scripted answers:
 * the user writes one sentence, answers "Yes" or "No", and corrects by words
 * and by pointing. Nothing on the page is pressed before "Yes".
 */

test('the AI proposes each step, the user answers and corrects', async ({ runnerExtension }) => {
  test.setTimeout(180_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    const body =
      request.url === '/billing'
        ? '<h1>Billing</h1><p>Total due: <span id="total">42 euros</span></p><a href="/home">Home</a>'
        : request.url === '/reports'
          ? '<h1>Reports</h1>'
          : '<h1>Account</h1><nav><a href="/reports">Reports</a> <a href="/billing">Billing</a></nav>'
    response.end(`<!doctype html><meta charset="utf-8"><title>Portal</title><main>${body}</main>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/home`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, script, point } = builderDriver(panel, background)
  const asks = (question: string): Promise<void> => expect(panel.locator('[data-led-question]')).toContainText(question, { timeout: 60_000 })
  const open = (name: string): object => ({ say: '', action: { kind: 'click', target: `@id(link|${name})` } })

  await script(open('Reports'), open('Billing'), { say: '', stuck: { looked: 'the total due' } })
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('What do you want done?').fill('Tell me the total due')
  await panel.getByRole('button', { name: 'Start', exact: true }).click()

  // The first question: asked, and nothing pressed.
  await asks('I will open “Reports”. Is this right?')
  expect(page.url()).toBe(`${origin}/home`)
  await screenshots(panel, 'led-question')

  // "No", then words: the next proposal is shown.
  await panel.locator('[data-led-no]').click()
  await expect(panel.locator('[data-led-help]')).toContainText('What should be different?')
  await screenshots(panel, 'led-help')
  await panel.locator('[data-led-words]').fill('the bills, not the reports')
  await panel.locator('[data-led-send]').click()
  await asks('I will open “Billing”. Is this right?')
  expect(page.url()).toBe(`${origin}/home`)

  await panel.locator('[data-led-yes]').click()
  await page.waitForURL(`${origin}/billing`)

  // The AI does not find the value: the user shows it.
  await expect(panel.locator('[data-led-help]')).toBeVisible({ timeout: 60_000 })
  await script({ say: '', action: { kind: 'extract', target: '@picked', value: 'total_due' } })
  await point(page.locator('#total'))
  await expect(panel.locator('[data-led-picked]')).toContainText('42 euros')
  await panel.locator('[data-led-send]').click()
  await asks('I read “42 euros” as the total due. Is this right?')
  await screenshots(panel, 'led-read')
  await panel.locator('[data-led-yes]').click()
  await expect.poll(async () => (await state()).stepCount).toBe(2)
  server.close()
})

test('the user closes a cookie banner by hand and lets the AI go on', async ({ runnerExtension }) => {
  test.setTimeout(180_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    const body =
      request.url === '/reports'
        ? '<h1>Reports</h1>'
        : '<h1>Account</h1><a href="/reports">Reports</a><div id="banner" style="position:fixed;inset:0;background:#eee">We use cookies <button onclick="this.parentElement.remove()">Accept</button></div>'
    response.end(`<!doctype html><meta charset="utf-8"><title>Portal</title><main>${body}</main>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/home`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, script } = builderDriver(panel, background)
  const open = { say: '', action: { kind: 'click', target: '@id(link|Reports)' } }

  await script(open, open)
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('What do you want done?').fill('Open the reports')
  await panel.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(panel.locator('[data-led-question]')).toBeVisible({ timeout: 60_000 })

  await panel.locator('[data-led-show-me]').click()
  await panel.locator('[data-led-use-page]').click()
  // The click reaches the page: the banner goes, and no step is added.
  await page.getByRole('button', { name: 'Accept' }).click()
  await expect(page.locator('#banner')).toHaveCount(0)
  expect((await state()).stepCount).toBe(0)

  await panel.locator('[data-led-go-on]').click()
  await expect(panel.locator('[data-led-question]')).toContainText('I will open “Reports”. Is this right?', { timeout: 60_000 })
  await panel.locator('[data-led-yes]').click()
  await page.waitForURL(`${origin}/reports`)
  server.close()
})

test('title and salary of every ad on all pages go into a file, from one sentence', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    const url = request.url ?? ''
    const link = (index: number): string => `<li class="ad"><a href="/ad/${index}">Ad number ${index}</a></li>`
    const body = url.startsWith('/ad/')
      ? `<h1>Ad number ${url.slice(4)}</h1><h2>${1000 + Number(url.slice(4))} euros</h2>`
      : url.endsWith('page=2')
        ? `<h1>Ads</h1><ul class="list">${[3, 4].map(link).join('')}</ul><nav aria-label="Pages"><a href="/ads">1</a> <span>2</span></nav>`
        : `<h1>Ads</h1><ul class="list">${[0, 1, 2].map(link).join('')}</ul><nav aria-label="Pages"><span>1</span> <a href="/ads?page=2">2</a> <a rel="next" href="/ads?page=2">Next</a></nav>`
    response.end(`<!doctype html><meta charset="utf-8"><title>Ads</title><main>${body}</main>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/ads`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, script } = builderDriver(panel, background)
  const yes = async (question: string): Promise<void> => {
    await expect(panel.locator('[data-led-question]')).toContainText(question, { timeout: 60_000 })
    await panel.locator('[data-led-yes]').click()
  }

  await script(
    { say: '', action: { kind: 'click', target: '@id(link|Ad number 0)', each: true }, name: 'Ad salaries' },
    { say: '', action: { kind: 'extract', target: '@id(heading|Ad number 0)', value: 'title' } },
    { say: '', action: { kind: 'extract', target: '@id(heading|1000 euros)', value: 'salary' } },
    { say: '', save: { values: ['title', 'salary'], kind: 'csv' } },
    // Told once that nothing filters the items; here every ad is wanted.
    { say: '', itemDone: true },
    { say: '', itemDone: true },
    { say: '', nextPages: { target: '@id(link|Next)' } },
    { say: '', finished: true },
  )
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('What do you want done?').fill('Save the title and salary of every ad')
  await panel.getByRole('button', { name: 'Start', exact: true }).click()

  await yes('I will open each of these 3 items')
  await yes('“Ad number 0” as the title')
  await yes('“1000 euros” as the salary')
  await expect(panel.locator('[data-saving-card]')).toContainText('Where should I save title, salary and URL?', { timeout: 60_000 })
  await screenshots(panel, 'led-saving')
  await panel.locator('[data-saving-confirm]').click()
  await expect(panel.locator('[data-led-question]')).toContainText('I am done with this one', { timeout: 60_000 })
  await screenshots(panel, 'led-item-done')
  await panel.locator('[data-led-yes]').click()
  await yes('There are more pages')
  await expect(panel.locator('[data-led-finished]')).toContainText('Is something missing?', { timeout: 60_000 })
  await screenshots(panel, 'led-finished')
  await panel.locator('[data-led-finish]').click()
  await expect.poll(async () => (await state()).status, { timeout: 120_000 }).toMatch(/draft-ready|replay-failed|error/)
  const done = await state()
  expect(done.draft?.replayError).toBeUndefined()
  expect(done.status).toBe('draft-ready')
  server.close()
})

test('only full-time ads, on pages in two languages: the AI looks, the user ticks, one step reads both', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  // Like a real job site: the labels and their order differ by language, and the title stands twice.
  const ads = [
    { title: 'Müügijuht', type: 'täistööaeg' },
    { title: 'Autojuht', type: 'osaline tööaeg' },
    { title: 'Python developer', type: 'Full-time', english: true },
    { title: 'Kokk', type: 'täistööaeg' },
    { title: 'Night cleaner', type: 'Part-time', english: true },
  ]
  const field = (caption: string, value: string): string => `<div>\n  <div>${caption}</div>\n  <div>\n    ${value}\n  </div>\n</div>`
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    const ad = ads[Number(/^\/ad\/(\d+)/.exec(request.url ?? '')?.[1] ?? -1)]
    const body =
      ad === undefined
        ? `<h1>Ads</h1><ul class="list">${ads.map((entry, index) => `<li class="ad"><a href="/ad/${index}">${entry.title}</a></li>`).join('')}</ul>`
        : `<h1>${ad.title}</h1><section><div>${ad.title}</div><div>Acme 2000 euros</div></section><aside>${
            ad.english === true ? field('Published', '14/12/2026') + field('Town', 'Tallinn') + field('Job type', ad.type) : field('Töö tüüp', ad.type) + field('Asukoht', 'Tartu')
          }</aside>`
    response.end(`<!doctype html><meta charset="utf-8"><title>Ads</title><main>${body}</main>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/ads`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, script, point } = builderDriver(panel, background)
  const asks = (question: string): Promise<void> => expect(panel.locator('[data-led-question]')).toContainText(question, { timeout: 60_000 })
  const yes = async (question: string): Promise<void> => {
    await asks(question)
    await panel.locator('[data-led-yes]').click()
  }

  await script(
    { say: '', action: { kind: 'click', target: '@id(link|Müügijuht)', each: true }, name: 'Full-time ads' },
    { say: '', action: { kind: 'extract', target: '@id(caption|Töö tüüp)', value: 'job_type' } },
    // Asking for the words is sent back, then it says it is stuck and the user shows an English ad.
    { say: '', questions: ['Which words mean full-time?'] },
    { say: '', stuck: { looked: 'the English words for full-time' } },
  )
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('What do you want done?').fill('Save the title and address of every full-time job. Some pages are in English.')
  await panel.getByRole('button', { name: 'Start', exact: true }).click()
  await yes('I will open each of these 5 items')
  await yes('“täistööaeg” as the job type')

  await expect(panel.locator('[data-led-help]')).toContainText("I can't find the English words for full-time", { timeout: 60_000 })
  await script(
    { say: '', action: { kind: 'click', target: '@picked' } },
    { say: '', lookAround: { value: 'job_type', names: ['Job type'] } },
    { say: 'These two mean full-time.', onlyWhen: { value: 'job_type', names: ['Töö tüüp', 'Job type'], texts: ['täistööaeg', 'Full-time'] } },
    { say: '', action: { kind: 'extract', target: '@id(heading|Müügijuht)', value: 'title' } },
    { say: '', save: { values: ['title'], kind: 'csv' } },
    { say: '', itemDone: true },
    { say: '', finished: true },
  )
  await panel.locator('[data-led-use-page]').click()
  await page.goto(`${origin}/ads`)
  await panel.locator('[data-led-point]').click()
  await point(page.getByRole('link', { name: 'Python developer' }))
  await panel.locator('[data-led-words]').fill('this one is in English')
  await panel.locator('[data-led-send]').click()

  await asks('Which job type do you want?')
  await expect(panel.locator('[data-led-choice] input[type="checkbox"]')).toHaveCount(4)
  await expect(panel.locator('[data-led-choice] input:checked')).toHaveCount(2)
  await expect(panel.locator('[data-led-choice]')).toContainText('I looked at 5 items.')
  await screenshots(panel, 'led-choice')
  // Neither the look nor the user's example is a step.
  expect((await state()).stepCount).toBe(2)
  expect(page.url()).toBe(`${origin}/ad/0`)
  await panel.locator('[data-led-yes]').click()

  await yes('“Müügijuht” as the title')
  await expect(panel.locator('[data-saving-card]')).toBeVisible({ timeout: 60_000 })
  await panel.locator('[data-saving-confirm]').click()
  await asks('I am done with this one')
  await expect(panel.locator('[data-led-question]')).not.toContainText('without leaving any out')
  // Tried on other items before the end: each was decided rightly, in both languages.
  const trial = (await state()).trial?.items ?? []
  expect(trial.length).toBeGreaterThan(0)
  for (const item of trial) expect(item.matched).toBe(['täistööaeg', 'Full-time'].includes(ads[item.item - 1]?.type ?? ''))
  await panel.locator('[data-led-yes]').click()
  await expect(panel.locator('[data-led-finished]')).toBeVisible({ timeout: 60_000 })
  await panel.locator('[data-led-finish]').click()
  await expect.poll(async () => (await state()).status, { timeout: 120_000 }).toMatch(/draft-ready|replay-failed|error/)
  const done = await state()
  expect(done.draft?.replayError).toBeUndefined()
  expect(done.status).toBe('draft-ready')
  server.close()
})

test('a confirmed step is changed, and the approved workflow is edited, with the same cards', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    const body =
      request.url === '/billing'
        ? '<h1>Billing</h1><h2>42 euros</h2><h3>Due in May</h3>'
        : request.url === '/reports'
          ? '<h1>Reports</h1>'
          : '<h1>Account</h1><a href="/reports">Reports</a> <a href="/billing">Billing</a>'
    response.end(`<!doctype html><meta charset="utf-8"><title>Portal</title><main>${body}</main>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/home`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, send, script } = builderDriver(panel, background)
  const yes = async (question: string): Promise<void> => {
    await expect(panel.locator('[data-led-question]')).toContainText(question, { timeout: 60_000 })
    await panel.locator('[data-led-yes]').click()
  }
  const open = (name: string): object => ({ say: '', action: { kind: 'click', target: `@id(link|${name})` } })
  const read = (heading: string, value: string): object => ({ say: '', action: { kind: 'extract', target: `@id(heading|${heading})`, value } })
  const finishBuilt = async (): Promise<void> => {
    await panel.locator('[data-led-finish]').click()
    await expect.poll(async () => (await state()).status, { timeout: 120_000 }).toMatch(/draft-ready|replay-failed|error/)
    expect((await state()).draft?.replayError).toBeUndefined()
  }

  // The wrong page is opened first; the step is changed afterwards.
  await script(open('Reports'), { say: '', stuck: { looked: 'the amount' } })
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('What do you want done?').fill('Tell me what I owe')
  await panel.getByRole('button', { name: 'Start', exact: true }).click()
  await yes('I will open “Reports”')
  await expect.poll(async () => (await state()).stepCount, { timeout: 60_000 }).toBe(1)
  await expect(panel.locator('[data-led-help]')).toBeVisible({ timeout: 60_000 })

  await send({ type: 'builder-change-step', stepId: 's1' })
  await expect(panel.locator('[data-led-help]')).toContainText('What should this step be?', { timeout: 60_000 })
  await script(open('Billing'))
  await panel.locator('[data-led-words]').fill('the billing page')
  await panel.locator('[data-led-send]').click()
  await yes('I will open “Billing”')
  await expect.poll(async () => (await state()).change ?? null, { timeout: 60_000 }).toBeNull()

  // "finished" is said twice: the first time the AI is reminded that the value is not saved.
  await script(read('42 euros', 'owed'), { say: '', finished: true }, { say: '', finished: true })
  await panel.locator('[data-led-go-on]').click()
  await yes('“42 euros” as the owed')
  await finishBuilt()

  // The approved workflow is edited: the AI says where the change begins, then leads again.
  const workflowId = ((await state()) as unknown as { workflowId: string }).workflowId
  await send({ type: 'approve-version', workflowId, version: 1 })
  await send({ type: 'builder-cancel' })
  await page.goto(`${origin}/home`)
  await page.bringToFront()
  await script({ say: '', continueAfter: 3 }, read('Due in May', 'due'), { say: '', finished: true }, { say: '', finished: true })
  await send({ type: 'builder-start', name: 'Tell me what I owe', provider: 'hosted', workflowId, editRequest: 'also read when it is due' })
  await panel.reload()
  await panel.getByRole('button', { name: /Tell me what I owe/ }).first().click().catch(() => {})
  await expect.poll(async () => (await state()).status, { timeout: 60_000 }).toBe('approval')
  server.close()
})

test('one file is downloaded, after a correction by words and pointing together', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/invoice-') === true) {
      response.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${request.url.slice(1)}.pdf"` })
      response.end('%PDF-1.4\n%%EOF\n')
      return
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end('<!doctype html><meta charset="utf-8"><title>Portal</title><main><h1>Invoices</h1><a href="/invoice-april">April invoice</a> <a href="/invoice-may">May invoice</a></main>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`

  const page = await context.newPage()
  await page.goto(`${origin}/invoices`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, script, point } = builderDriver(panel, background)
  const download = (name: string): object => ({ say: '', action: { kind: 'download', target: `@id(link|${name})` } })

  await script(download('April invoice'))
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('What do you want done?').fill('Download the newest invoice')
  await panel.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(panel.locator('[data-led-question]')).toContainText('I will save the file behind “April invoice”', { timeout: 60_000 })

  await panel.locator('[data-led-no]').click()
  await script({ say: '', action: { kind: 'download', target: '@picked' } }, { say: '', finished: true })
  await point(page.getByRole('link', { name: 'May invoice' }))
  await panel.locator('[data-led-words]').fill('this one is the newest')
  await panel.locator('[data-led-send]').click()
  await expect(panel.locator('[data-led-question]')).toContainText('I will save the file behind “May invoice”', { timeout: 60_000 })
  await panel.locator('[data-led-yes]').click()

  await expect(panel.locator('[data-led-finished]')).toContainText('Is something missing?', { timeout: 60_000 })
  await panel.locator('[data-led-finish]').click()
  await expect.poll(async () => (await state()).status, { timeout: 120_000 }).toMatch(/draft-ready|replay-failed|error/)
  expect((await state()).draft?.replayError).toBeUndefined()
  server.close()
})
