import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { builderDriver, screenshots } from '../support/builder.js'
import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME } from '../support/harness.js'
import { openSidePanel } from '../support/runner.js'

/**
 * The AI acts on its own (ai-acts-and-investigates-on-its-own), in a real
 * Chromium with scripted answers: a job list whose rows show a preview on
 * click, two filters on words the user wrote, a salary not every job has,
 * only new jobs on the next run, and "Stop" while the AI looks around.
 */

const JOBS = [
  { title: 'Frontend Engineer', skills: 'TypeScript, CSS', region: 'Europe only', salary: '5000 EUR' },
  { title: 'Sales Manager', skills: 'Negotiation', region: 'Europe only', salary: '3000 EUR' },
  { title: 'Backend Developer', skills: 'Node, Postgres', region: 'Anywhere, Worldwide' },
  { title: 'React Developer', skills: 'React', region: 'USA only', salary: '7000 EUR' },
]

const field = (caption: string, value: string): string => `<div>\n  <div>${caption}</div>\n  <div>\n    ${value}\n  </div>\n</div>`

/** The job site. A click on a row only shows a preview; the row still links to the job's own page. */
async function jobSite(options: { delayMs?: number } = {}): Promise<{ origin: string; asked: string[]; close: () => void }> {
  const asked: string[] = []
  const server = createServer((request, response) => {
    const url = request.url ?? ''
    asked.push(url)
    const id = Number(/^\/job\/(\d+)/.exec(url)?.[1] ?? -1)
    const job = JOBS[id]
    const body =
      job === undefined
        ? `<h1>Jobs</h1><ul class="list">${JOBS.map((entry, index) => `<li class="job"><a href="/job/${index}">${entry.title}</a></li>`).join('')}</ul><div id="preview"></div>
<script>for (const link of document.querySelectorAll('.job a')) link.addEventListener('click', (event) => { event.preventDefault(); document.getElementById('preview').textContent = 'Preview of ' + link.textContent })</script>`
        : `<h1>${job.title}</h1><section>${field('Skills', job.skills)}${field('Region', job.region)}${job.salary === undefined ? '' : field('Salary', job.salary)}</section>`
    const send = (): void => {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end(`<!doctype html><meta charset="utf-8"><title>Jobs</title><main>${body}</main>`)
    }
    if (job !== undefined && id > 0 && options.delayMs !== undefined) setTimeout(send, options.delayMs)
    else send()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`,
    asked,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const GOAL = 'Save the title and the salary if shown of every new job that asks for TypeScript, React or Node and can be done from Europe or Worldwide'

test('a job list is built without one "Yes", run, and run again for new jobs only', async ({ runnerExtension }) => {
  test.setTimeout(300_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  const site = await jobSite()

  const page = await context.newPage()
  await page.goto(`${site.origin}/jobs`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, script } = builderDriver(panel, background)

  await script(
    { say: '', action: { kind: 'click', target: '@id(link|Frontend Engineer)', each: true, newOnly: true }, name: 'New jobs' },
    { say: '', condition: { target: '@id(caption|Skills)', is: 'contains', texts: ['TypeScript', 'React', 'Node'] } },
    { say: '', condition: { target: '@id(caption|Region)', is: 'contains', texts: ['Europe', 'Worldwide'] } },
    { say: '', action: { kind: 'extract', target: '@id(heading|Frontend Engineer)', value: 'title' } },
    { say: '', action: { kind: 'extract', target: '@id(caption|Salary)', value: 'salary', optional: true } },
    { say: '', save: { values: ['title', 'salary'], kind: 'csv' } },
    { say: '', itemDone: true },
    { say: '', itemDone: true },
    { say: '', finished: true },
    { say: '', finished: true },
  )
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await expect(panel.locator('[data-acts-alone]')).toContainText('It asks you before anything it recognises as a payment.')
  await panel.getByLabel('What do you want done?').fill(GOAL)
  await panel.getByRole('button', { name: 'Start', exact: true }).click()

  // The only thing asked on the way: where to save.
  await expect(panel.locator('[data-saving-card]')).toBeVisible({ timeout: 90_000 })
  await panel.locator('[data-saving-confirm]').click()
  await expect(panel.locator('[data-led-finished]')).toBeVisible({ timeout: 90_000 })
  await expect(panel.locator('[data-led-done]')).toContainText('title')
  await screenshots(panel, 'ai-acts-done-list')
  await panel.locator('[data-led-finish]').click()
  await expect.poll(async () => (await state()).status, { timeout: 120_000 }).toMatch(/draft-ready|replay-failed|error/)
  const done = await state()
  expect(done.draft?.replayError).toBeUndefined()
  expect(done.status).toBe('draft-ready')

  const review = await openSidePanel(context, runnerExtension.extensionId)
  await review.locator('.workflow-open').click({ timeout: 10_000 })
  const job = review.locator('.workflow-details')
  await job.locator('.menu-row', { hasText: 'Checks' }).click()
  await review.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
  await review.getByRole('button', { name: /^Approve/ }).click()
  // A collecting workflow also asks how often to run; "Done" goes back to the workflow.
  await review.getByRole('button', { name: 'Done', exact: true }).click({ timeout: 10_000 })
  const folder = mkdtempSync(path.join(tmpdir(), 'bwa-ai-acts-'))
  const cdp = await context.browser()?.newBrowserCDPSession()
  await cdp?.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder })
  const run = async (): Promise<string[]> => {
    site.asked.length = 0
    await job.getByRole('button', { name: 'Run now' }).click()
    await job.locator('[data-run-now="running"]').waitFor({ timeout: 5_000 }).catch(() => undefined)
    await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 120_000 })
    await expect(job.locator('.last-run')).toContainText('Succeeded')
    return site.asked.filter((url) => url.startsWith('/job/'))
  }

  // Each job is opened by its own address; a test run before does not count as "seen".
  expect(await run()).toEqual(JOBS.map((_, index) => `/job/${index}`))
  const table = readdirSync(folder, { recursive: true, encoding: 'utf8' }).find((name) => name.endsWith('.csv'))
  expect(table).toBeDefined()
  const rows = readFileSync(path.join(folder, table as string), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/)
  // Sales Manager fails the skills filter and React Developer the region one; the salary may be empty.
  expect(rows).toHaveLength(3)
  expect(rows.join('\n')).toContain('Frontend Engineer')
  expect(rows.join('\n')).toContain('5000 EUR')
  expect(rows.join('\n')).toContain('Backend Developer')
  expect(rows.join('\n')).not.toContain('Sales Manager')
  expect(rows.join('\n')).not.toContain('React Developer')

  // The second run finds nothing new.
  expect(await run()).toEqual([])

  rmSync(folder, { recursive: true, force: true })
  site.close()
})

test('"Stop" ends a slow look: no further item is opened and the steps stay', async ({ runnerExtension }) => {
  test.setTimeout(240_000)
  const { context, background } = runnerExtension
  await seedOnboardingSeen(runnerExtension)
  await background.evaluate(() => chrome.storage.local.set({ settings: { ledBuilding: true } }))
  const site = await jobSite({ delayMs: 4_000 })

  const page = await context.newPage()
  await page.goto(`${site.origin}/jobs`)
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, script } = builderDriver(panel, background)

  await script(
    { say: '', action: { kind: 'click', target: '@id(link|Frontend Engineer)', each: true }, name: 'Regions' },
    { say: '', action: { kind: 'extract', target: '@id(caption|Region)', value: 'region' } },
    { say: '', lookAround: { value: 'region' } },
    { say: '', stuck: { looked: 'nothing: this answer must never be asked for' } },
  )
  await panel.getByRole('button', { name: 'New workflow' }).click()
  await panel.getByLabel('What do you want done?').fill('Save the region of the European jobs')
  await panel.getByRole('button', { name: 'Start', exact: true }).click()

  // The AI is opening other items: the second one is on its way.
  await expect.poll(() => site.asked.includes('/job/1'), { timeout: 90_000 }).toBe(true)
  await panel.locator('[data-led-stop]').click()
  await expect(panel.locator('[data-led-help]')).toContainText('Stopped. What should happen next?', { timeout: 30_000 })
  await screenshots(panel, 'ai-acts-stopped')
  const asked = site.asked.length
  const turns = (await state()).turnsUsed
  // Longer than a slow page takes: nothing more is opened and nothing more is asked.
  await panel.waitForTimeout(10_000)
  expect(site.asked.slice(asked).filter((url) => url !== '/favicon.ico')).toEqual([])
  expect((await state()).turnsUsed).toBe(turns)
  expect((await state()).stepCount).toBe(2)
  site.close()
})
