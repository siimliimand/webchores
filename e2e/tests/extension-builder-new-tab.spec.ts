import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Page } from 'playwright'

import { expect, seedOnboardingSeen, test as base } from '../support/fixtures.js'
import { E2E_OTHER_SITE_HOSTNAME, launchWithExtension, portalUrl, resolveRunnerExtensionPath, type ExtensionSession, type Portal } from '../support/harness.js'
import { openSidePanel, panelRequest } from '../support/runner.js'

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
    const extension = await launchWithExtension(copy)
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
      type: 'builder-start', name: 'Invoice', goal: 'download the invoice', provider: 'hosted', standingAnswers: { nothingFound: 'stop', several: 'ask' },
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
    await panel.getByRole('button', { name: 'Build a workflow with AI' }).click()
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
})
