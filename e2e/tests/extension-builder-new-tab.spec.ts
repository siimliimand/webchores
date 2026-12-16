import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Page } from 'playwright'

import { expect, seedOnboardingSeen, test as base } from '../support/fixtures.js'
import { E2E_OTHER_SITE_HOSTNAME, E2E_PORTAL_HOSTNAME, launchWithExtension, portalUrl, resolveRunnerExtensionPath, type ExtensionSession, type Portal } from '../support/harness.js'
import { openPanelPage, openSidePanel, panelRequest } from '../support/runner.js'

/**
 * The guided builder FOLLOWS A NEW TAB on a site it has no access to (the
 * OpenRouter → Stripe invoice case), in a real Chromium with the REAL e2e
 * extension build. Chrome hides such a tab's address from the extension, so
 * it comes from the page that opened the tab, or — when the page opens a
 * blank tab and fills the address in later, or redirects — from the user.
 *
 * The full-session tests script only the model's answers; the panel, the
 * background, the content scripts and Chrome's permission state are real.
 * A headless browser cannot answer the permission prompt, so these tests load
 * a COPY of the build whose manifest lists the other site, with Chrome
 * WITHHOLDING it (site access "on specific sites") until the test allows it
 * on chrome://extensions: `permissions.contains` and tab addresses behave
 * exactly as before and after a real prompt.
 */

const SITE_PATTERN = '*://*.pay-e2e.test/*'

const test = base.extend<{ sessionExtension: ExtensionSession }>({
  sessionExtension: async ({}, use) => {
    const copy = mkdtempSync(path.join(tmpdir(), 'bwa-new-tab-'))
    cpSync(resolveRunnerExtensionPath(), copy, { recursive: true })
    const manifestPath = path.join(copy, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { host_permissions: string[] }
    manifest.host_permissions.push(SITE_PATTERN)
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const extension = await launchWithExtension(copy, { popupBlocker: true })
    await seedOnboardingSeen(extension)
    await onExtensionsPage(extension, `(async () => {
      await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${extension.extensionId}', hostAccess: 'ON_SPECIFIC_SITES' });
      await chrome.developerPrivate.addHostPermission('${extension.extensionId}', '*://*.portal.e2e.test/*');
    })()`)
    await use(extension)
    await extension.context.close()
    rmSync(copy, { recursive: true, force: true })
  },
})

async function onExtensionsPage(extension: ExtensionSession, script: string): Promise<void> {
  const settings = await extension.context.newPage()
  await settings.goto('chrome://extensions')
  await settings.evaluate(script)
  await settings.close()
}

interface RunOutcome {
  openedTab?: { tabId: number; url: string }
}

interface Status {
  status: string
  pendingRequest: { text: string } | null
  proposal: { leavesTo?: string; siteUnknown?: boolean; siteHint?: string } | null
  stepResult: { checks: { expectedMet: boolean } } | null
  picked: { name: string } | null
  tabMove?: { site: string }
  error: string | null
  draft: { replayPassed: boolean | null; replayError?: string } | null
  stepCount?: number
}

const controls = (other: string): string => `(() => {
  const main = document.querySelector('main');
  const button = (id, text, onclick) => { const b = document.createElement('button'); b.id = id; b.textContent = text; b.onclick = onclick; main.append(b) };
  button('late-open', 'Late open', () => setTimeout(() => window.open('${other}/notices?invoice=1#k', '_blank'), 600));
  button('noopener', 'Noopener', () => window.open('${other}/notices?invoice=2', '_blank', 'noopener'));
  button('detached-link', 'Detached link', () => { const a = document.createElement('a'); a.href = '${other}/notices?invoice=3'; a.target = '_blank'; a.rel = 'noopener'; a.click() });
  button('redirected', 'Redirected', () => window.open('/to-invoice', '_blank'));
  button('view-invoice', 'View invoice', () => { const w = window.open('', '_blank'); setTimeout(() => { w.location.href = '${other}/notices?invoice=5' }, 600) });
})()`

function otherSite(portal: Portal): string {
  return portal.baseUrl.replace('127.0.0.1', E2E_OTHER_SITE_HOSTNAME)
}

async function openStart(extension: ExtensionSession, portal: Portal): Promise<{ page: Page; tabId: number }> {
  const page = await extension.context.newPage()
  await extension.context.route('**/to-invoice', (route) => route.fulfill({ status: 302, headers: { location: `${otherSite(portal)}/notices?invoice=4` } }))
  await page.goto(`${portalUrl(portal)}/notices`)
  await expect(page.getByRole('table', { name: 'Notices' })).toBeVisible()
  await page.evaluate(controls(otherSite(portal)))
  const tabId = await extension.background.evaluate(async () => (await chrome.tabs.query({ url: '*://portal.e2e.test/*' }))[0]?.id ?? -1)
  return { page, tabId }
}

test.describe('guided builder — the one-step run reports the tab a click opens', () => {
  for (const scenario of [
    { id: 'late-open', url: '/notices?invoice=1#k' },
    { id: 'noopener', url: '/notices?invoice=2' },
    { id: 'detached-link', url: '/notices?invoice=3' },
    { id: 'redirected', url: null },
    { id: 'view-invoice', url: null },
  ]) {
    for (const inFront of [true, false]) {
      test(`${scenario.id} — session tab ${inFront ? 'in front' : 'behind another tab'}`, async ({ runnerExtension, portal }) => {
        const { context, background } = runnerExtension
        const { tabId } = await openStart(runnerExtension, portal)
        await background.evaluate(async (id) => {
          await chrome.scripting.executeScript({ target: { tabId: id }, files: ['/recorder-observe.js'], world: 'MAIN' })
          await chrome.scripting.executeScript({ target: { tabId: id }, files: ['/builder-frame.js'] })
        }, tabId)
        if (!inFront) await (await context.newPage()).bringToFront()
        const outcome = (await background.evaluate(
          async ({ id, locator }) => {
            const surface = (globalThis as unknown as { __bwa_test: { builderRunStep(tab: unknown, request: unknown): Promise<unknown> } }).__bwa_test
            return surface.builderRunStep({ tabId: id, sessionId: 'e2e' }, { step: 1, kind: 'click', locators: [locator] })
          },
          { id: tabId, locator: `css=#${scenario.id}` },
        )) as RunOutcome
        expect(outcome.openedTab, JSON.stringify(outcome)).toBeDefined()
        expect(outcome.openedTab?.tabId).not.toBe(tabId)
        expect(outcome.openedTab?.url).toBe(scenario.url === null ? '' : `${otherSite(portal)}${scenario.url}`)
      })
    }
  }
})

test.describe('guided builder — the whole session moves to the new tab', () => {
  async function startSession(extension: ExtensionSession, portal: Portal) {
    const { page } = await openStart(extension, portal)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await page.bringToFront()
    const state = async (): Promise<Status> => (await panelRequest<{ session: Status }>(panel, { type: 'builder-get-state' })).session
    const started = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'builder-start', name: 'Invoice', instruction: 'open the invoice', goal: 'download the invoice', provider: 'hosted',
    })
    expect(started.ok, started.error).toBe(true)
    await expect.poll(async () => (await state()).status).toBe('first-request')
    return { panel, state }
  }

  /** Scripts the click on the named control (its outline id read from the real request) and sends the request. */
  async function proposeClick(extension: ExtensionSession, panel: Page, state: () => Promise<Status>, name: string): Promise<void> {
    const text = (await state()).pendingRequest?.text ?? ''
    const id = new RegExp(`"id": "(e\\d+)",\\s+"role": "button",\\s+"name": "${name}"`).exec(text)?.[1]
    expect(id, text.slice(-3000)).toBeDefined()
    const answer = '```json\n' + JSON.stringify({ say: 'Open it', action: { kind: 'click', target: id, expect: { text: 'The invoice', urlIncludes: 'pay-e2e.test' } } }) + '\n```'
    await extension.background.evaluate((value) => {
      ;(globalThis as unknown as { __bwa_test_builderAnswers: string[] }).__bwa_test_builderAnswers = [value]
    }, answer)
    await panelRequest(panel, { type: 'builder-send-request' })
    await expect.poll(async () => (await state()).status, { timeout: 45_000 }).not.toMatch(/first-request|proposing|running/)
    if ((await state()).status === 'approval' && (await state()).proposal?.siteUnknown !== true && (await state()).proposal?.leavesTo === undefined) {
      await panelRequest(panel, { type: 'builder-approve-step' })
      await expect.poll(async () => (await state()).status, { timeout: 45_000 }).not.toBe('running')
    }
  }

  async function grantOtherSite(extension: ExtensionSession): Promise<void> {
    await onExtensionsPage(extension, `chrome.developerPrivate.addHostPermission('${extension.extensionId}', '${SITE_PATTERN}')`)
  }

  test('a blank-first tab: the panel asks for the site, then the session and pointing work there', async ({ sessionExtension, portal }) => {
    test.setTimeout(120_000)
    const { panel, state } = await startSession(sessionExtension, portal)
    await panel.getByRole('button', { name: 'New workflow' }).click()
    const opened = sessionExtension.context.waitForEvent('page', { predicate: (candidate) => candidate !== panel })
    await proposeClick(sessionExtension, panel, state, 'View invoice')
    const invoice = await opened
    expect(await state()).toMatchObject({ status: 'approval', proposal: { siteUnknown: true, siteHint: 'pay-e2e.test' } })
    await expect(panel.getByRole('button', { name: 'Allow pay-e2e.test and continue there' })).toBeVisible()

    // Without access the session stays and says why.
    expect(await panelRequest(panel, { type: 'builder-approve-step', site: 'pay-e2e.test' })).toMatchObject({ ok: false })
    await grantOtherSite(sessionExtension)
    expect(await panelRequest(panel, { type: 'builder-approve-step', site: 'pay-e2e.test' })).toMatchObject({ ok: true })
    await expect.poll(async () => (await state()).status).toBe('confirm')
    expect((await state()).stepResult?.checks.expectedMet).toBe(true)

    // "Let me show you" points in the invoice tab, not the first one.
    await invoice.bringToFront()
    expect(await panelRequest(panel, { type: 'builder-pick-start' })).toMatchObject({ ok: true, session: { status: 'pick' } })
    await invoice.getByRole('heading', { name: 'Notices' }).click()
    await expect.poll(async () => (await state()).picked?.name).toBe('Notices')
  })

  test('"Let me show you" in another tab offers that tab instead of jumping back', async ({ sessionExtension, portal }) => {
    test.setTimeout(120_000)
    const { panel, state } = await startSession(sessionExtension, portal)
    await sessionExtension.background.evaluate(() => {
      ;(globalThis as unknown as { __bwa_test_builderAnswers: string[] }).__bwa_test_builderAnswers = []
    })
    await panelRequest(panel, { type: 'builder-send-request' })
    await expect.poll(async () => (await state()).status).toBe('questions')
    const invoice = await sessionExtension.context.newPage()
    await invoice.goto(`${otherSite(portal)}/notices`)
    await invoice.bringToFront()
    await panelRequest(panel, { type: 'builder-pick-start' })
    expect((await state()).tabMove).toEqual({ site: '' })
    expect((await state()).status).toBe('questions')
    await grantOtherSite(sessionExtension)
    expect(await panelRequest(panel, { type: 'builder-use-tab', site: 'pay-e2e.test' })).toMatchObject({ ok: true, session: { status: 'pick' } })
    await invoice.getByRole('heading', { name: 'Notices' }).click()
    await expect.poll(async () => (await state()).picked?.name).toBe('Notices')
  })

  test('the whole job: invoice tab, download, finish — and the saved workflow repeats it', async ({ sessionExtension }) => {
    test.setTimeout(420_000)
    const { context, background } = sessionExtension
    // A REAL server: Playwright's routes miss tabs the extension opens.
    // "View invoice" asks for a per-click address AFTER opening a blank tab;
    // "Download invoice" sends a request too (the effect question).
    let links = 0
    const rows: string[] = [] // which invoice each click asked for
    let broken = false // the button never starts to work
    const server = createServer((request, response) => {
      const { port } = server.address() as AddressInfo
      const html = (body: string): void => {
        response.setHeader('content-type', 'text/html')
        response.end(`<!doctype html><title>Page</title><main>${body}</main>`)
      }
      if (request.url === '/billing') {
        html(`<h1>Credits</h1><table>${['December', 'November', 'October'].map((month) => `<tr><td>${month}</td><td><button>View invoice</button></td></tr>`).join('')}</table><script>
          // Like a server-rendered app: the button shows at once, but does
          // nothing until the page's script has attached to it.
          if (!${broken}) setTimeout(() => {
            document.documentElement.dataset.ready = ''
            document.querySelectorAll('button').forEach((button, row) => { button.onclick = () => { const w = window.open('', '_blank'); fetch('/link?row=' + row, { method: 'POST' }).then((r) => r.text()).then((url) => { w.location.href = url }) } })
          }, 2500)
        </script>`)
      } else if (request.url?.startsWith('/link') === true) {
        links += 1
        rows.push(request.url)
        response.end(`http://${E2E_OTHER_SITE_HOSTNAME}:${port}/invoice?k=${links}`)
      } else if (request.url?.startsWith('/invoice') === true) {
        html(`<h1>Invoice</h1><button id="dl">Download invoice</button><script>
          document.getElementById('dl').onclick = async () => { await fetch('/log', { method: 'POST' }); location.href = 'http://127.0.0.1:${port}/file' }
        </script>`)
      } else if (request.url === '/file') {
        // The file comes from another address than the page, as on many sites.
        response.setHeader('content-type', 'application/pdf')
        response.setHeader('content-disposition', 'attachment; filename="invoice-42.pdf"')
        response.end('%PDF-1.4 invoice')
      } else {
        response.statusCode = request.url === '/log' ? 200 : 404
        response.end('ok')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const start = `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}/billing`

    const page = await context.newPage()
    await page.goto(start)
    const panel = await openSidePanel(context, sessionExtension.extensionId)
    await page.bringToFront()
    const state = async (): Promise<Status> => (await panelRequest<{ session: Status }>(panel, { type: 'builder-get-state' })).session
    const send = async (message: Record<string, unknown>): Promise<void> => {
      expect(await panelRequest(panel, message), JSON.stringify(message)).toMatchObject({ ok: true })
    }
    const settle = async (): Promise<string> => {
      await expect.poll(async () => (await state()).status, { timeout: 60_000 }).not.toMatch(/first-request|proposing|running/)
      return (await state()).status
    }
    const script = (...answers: object[]) => background.evaluate((values) => {
      ;(globalThis as unknown as { __bwa_test_builderAnswers: string[] }).__bwa_test_builderAnswers = values
    }, answers.map((answer) => '```json\n' + JSON.stringify(answer) + '\n```'))
    const idOf = async (name: string): Promise<string> => {
      const text = (await state()).pendingRequest?.text ?? ''
      const id = [...text.matchAll(new RegExp(`"id": "(e\\d+)",\\s+"role": "button",\\s+"name": "${name}"`, 'g'))][0]?.[1] // the first of several
      expect(id, text.slice(-1500)).toBeDefined()
      return id as string
    }

    await send({ type: 'builder-start', name: 'Invoice', instruction: 'open the invoice and download it', goal: 'download the invoice', provider: 'hosted' })
    await expect.poll(async () => (await state()).status).toBe('first-request')
    await script({ say: '', action: { kind: 'click', target: await idOf('View invoice'), last: true, expect: { text: 'The invoice', urlIncludes: 'pay-e2e.test' } } })
    await send({ type: 'builder-send-request' })
    if ((await settle()) === 'approval' && (await state()).proposal?.siteUnknown !== true) {
      // A user at the computer has just used the page, so its popup opens;
      // the saved run below gets no such click.
      await page.getByRole('heading', { name: 'Credits' }).click()
      await page.waitForSelector('html[data-ready]')
      await send({ type: 'builder-approve-step' })
      await settle()
    }
    expect((await state()).proposal?.siteUnknown, JSON.stringify({ ...(await state()), pendingRequest: null, tabs: context.pages().map((p) => p.url()) })).toBe(true)
    await grantOtherSite(sessionExtension)
    await send({ type: 'builder-approve-step', site: 'pay-e2e.test' })
    await send({ type: 'builder-confirm-step' })
    expect(await state()).toMatchObject({ status: 'next-step', instruction: null })

    const download = async (): Promise<void> => {
    await script({ say: '', action: { kind: 'download', target: '@id(button|Download invoice)', last: true, expect: { text: 'The file' } } })
    await send({ type: 'builder-next-step', text: 'download the invoice' })
    if ((await settle()) === 'approval') {
      await send({ type: 'builder-approve-step' })
      await settle()
    }
    expect((await state()).status).toBe('effect-question')
    await send({ type: 'builder-answer-effect', answer: 'show-only' })
    await send({ type: 'builder-confirm-step' })
    // The last step ends the instruction; "That's everything" asks the two questions.
    expect(await state(), (await state()).error ?? '').toMatchObject({ status: 'next-step' })
    await send({ type: 'builder-finish', anyway: true })
    expect(await settle(), (await state()).error ?? '').toBe('standing-questions')
    }
    await download()

    // Finishing builds the workflow and repeats it from scratch — here the
    // site does not work at that moment, and the invoice tab is closed.
    const finished = async (): Promise<Status> => {
      await expect.poll(async () => (await state()).status, { timeout: 100_000 }).toMatch(/draft-ready|replay-failed|error/)
      return state()
    }
    broken = true
    await panelRequest(panel, { type: 'builder-standing-answers', nothingFound: 'stop', several: 'ask' })
    const failed = await finished()
    expect(failed).toMatchObject({ status: 'replay-failed', draft: { replayPassed: false } })
    // The site was the problem, not finding the button among three alike.
    expect(failed.draft?.replayError).toContain('elementPresent')
    for (const open of context.pages()) if (open.url().includes('/invoice')) await open.close()
    broken = false

    // "Let the AI fix it": back on the start page, the failing click is
    // redone in a new tab and REPLACES the old one.
    await script({ say: '', action: { kind: 'click', target: '@id(button|View invoice)', last: true, expect: { text: 'The invoice', urlIncludes: 'pay-e2e.test' } } })
    await send({ type: 'builder-fix-replay' })
    expect(await settle(), (await state()).error ?? '').toBe('approval')
    expect(await state()).toMatchObject({ stepCount: 0, instruction: { kind: 'fix' } })
    const again = context.pages().filter((open) => open.url() === start).at(-1) as Page
    await again.waitForSelector('html[data-ready]')
    await again.getByRole('heading', { name: 'Credits' }).click()
    await send({ type: 'builder-approve-step' })
    await settle()
    expect((await state()).status, (await state()).error ?? '').toBe('confirm')
    await send({ type: 'builder-confirm-step' })
    expect(await state()).toMatchObject({ status: 'next-step', instruction: null })
    await download()

    const linksBefore = links
    await panelRequest(panel, { type: 'builder-standing-answers', nothingFound: 'stop', several: 'ask' })
    const end = await finished()
    expect(end, JSON.stringify({ status: end.status, error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
    expect(new Set(rows)).toEqual(new Set(['/link?row=0'])) // always the first invoice of the three
    expect(links).toBe(linksBefore + 1) // the click was repeated until it worked, never twice

    // The builder made the workflow, so its recording offers no second way to.
    const statusPanel = await openSidePanel(context, sessionExtension.extensionId)
    await openPanelPage(statusPanel, 'Recordings')
    const row = statusPanel.locator('.recording-row')
    await expect(row.getByRole('button')).toHaveText(['Open', 'Delete'])
    await row.getByRole('button', { name: 'Open' }).click()
    await expect(statusPanel.getByRole('heading', { name: 'What was recorded' })).toBeVisible()
    await expect(statusPanel.getByRole('button', { name: /draft/i })).toHaveCount(0)

    // It has nothing to fill in, so no trial is asked for: every check
    // passed, and the readiness view leads to the approval.
    const checks = await openSidePanel(context, sessionExtension.extensionId)
    await checks.locator('.workflow-open').click({ timeout: 10_000 })
    const job = checks.locator('.workflow-details')
    await job.locator('.menu-row', { hasText: 'Checks' }).click()
    await expect(checks.locator('li[data-readiness-id="trials-confirmed"]')).toContainText('no values to fill in')
    await expect(checks.getByRole('button', { name: 'Run a trial' })).toHaveCount(0)
    await expect(checks.locator('.readiness-status--pass')).toHaveCount(7)
    await checks.getByRole('button', { name: 'Approve this version' }).click({ timeout: 10_000 })
    await expect(checks.getByRole('button', { name: /^Approve/ })).toBeVisible()
    await expect(checks.locator('.readiness-gate')).toHaveCount(0)

    // Back in the builder before the approval: the draft, not a jump.
    const builder = await openSidePanel(context, sessionExtension.extensionId)
    const open = builder.getByRole('button', { name: 'New workflow' })
    await open.click()
    await expect(builder.getByRole('button', { name: 'Start a new workflow' })).toBeVisible()
    await checks.getByRole('button', { name: /^Approve/ }).click()
    // The review began on the workflow's page, so it ends there.
    // "Run now" runs at once, and the page says what happens.
    const linksBeforeRun = links
    await job.getByRole('button', { name: 'Run now' }).click()
    await expect(job.locator('[data-run-now]')).toContainText(/Starting|Running now/)
    await expect(job.locator('[data-run-now="running"]')).toBeVisible()
    // Over first: until then the row shows the self-test as the last run.
    await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 60_000 })
    await expect(job.locator('.last-run')).toContainText(/Succeeded · just now\. The file is in your Downloads folder/)
    expect(links).toBe(linksBeforeRun + 1)
    // A schedule picked in the panel really starts it: due within two minutes.
    const linksBeforeSchedule = links
    await job.locator('.menu-row', { hasText: 'Schedule' }).click()
    const due = new Date(Date.now() + 90_000)
    const time = `${String(due.getHours()).padStart(2, '0')}:${String(due.getMinutes()).padStart(2, '0')}`
    await job.locator('.schedule-form select').first().selectOption({ label: 'Every day' })
    await job.getByLabel('Time').fill(time)
    await job.getByRole('button', { name: 'Save' }).click()
    await expect(job.locator('[data-schedule]')).toContainText(`Runs by itself every day at ${time}. Next: `)
    await expect(job.locator('.workflow-state')).toHaveText('On schedule')
    await expect(job.getByText('Version 1 is in use', { exact: false })).toBeVisible() // a setting, not a new version
    await expect.poll(() => links, { timeout: 120_000 }).toBe(linksBeforeSchedule + 1)
    await expect(job.locator('[data-run-now]')).toHaveCount(0, { timeout: 60_000 })
    await expect(job.locator('.last-run')).toContainText('Succeeded · just now')
    await job.locator('.menu-row', { hasText: 'Schedule' }).click()
    await job.locator('.schedule-form select').first().selectOption({ index: 0 })
    await job.getByRole('button', { name: 'Save' }).click()
    await expect(job.locator('[data-schedule]')).toHaveCount(0)
    // Approved: the next visit is an empty start form.
    await builder.reload()
    await open.click()
    await expect(builder.getByRole('heading', { name: 'What should happen first?' })).toBeVisible()
    expect(await state()).toBeNull()
    server.closeAllConnections()
    server.close()
  })
})
