import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'

/**
 * The guided builder FOLLOWS A NEW TAB on a site it cannot read yet, in a
 * real headless Chromium with the REAL e2e extension build (the OpenRouter →
 * Stripe invoice case). The fixture portal (portal.e2e.test, granted) gets a
 * "View invoice" control that opens 127.0.0.1 — a host the extension has NO
 * access to, so Chrome hides the new tab's address from it — in a new tab;
 * the background's real one-step run (`builderRunStep` on the e2e test
 * surface) must report that tab WITH its address, learned from the page
 * that opened it.
 *
 * Measured here and the reason the lookup ranks rather than filters:
 * Chrome's `openerTabId` names the tab that was ACTIVE, not the page that
 * called window.open — the second test clicks while another tab is in front.
 */

interface RunOutcome {
  ok: boolean
  error?: string
  openedTab?: { tabId: number; url: string }
}

const CONTROLS = (target: string): string => `(() => {
  const late = document.createElement('button'); late.id = 'view-invoice'; late.textContent = 'View invoice';
  late.onclick = () => { setTimeout(() => { window.open('${target}/notices?invoice=1#k' + Math.random().toString(36).slice(2), '_blank') }, 600) };
  const link = document.createElement('a'); link.id = 'invoice-link'; link.textContent = 'Invoice link';
  link.href = '${target}/notices?invoice=2'; link.target = '_blank';
  link.onclick = (event) => { event.preventDefault(); window.open(link.href, '_blank', 'noopener') };
  document.querySelector('main')?.append(late, link)
})()`

test.describe('guided builder — following a tab a click opens', () => {
  for (const scenario of [
    { name: 'a button that opens the tab after a moment (address made per click)', locator: 'css=#view-invoice', expectUrl: '/notices?invoice=1#k' },
    { name: 'a noopener new-tab link', locator: 'css=#invoice-link', expectUrl: '/notices?invoice=2' },
  ]) {
    for (const inFront of [true, false]) {
      test(`${scenario.name} — session tab ${inFront ? 'in front' : 'behind another tab'}`, async ({ runnerExtension, portal }) => {
        const { context, background } = runnerExtension
        const page = await context.newPage()
        await page.goto(`${portalUrl(portal)}/notices`)
        await expect(page.getByRole('table', { name: 'Notices' })).toBeVisible()
        const tabId = await background.evaluate(async () => (await chrome.tabs.query({ url: '*://portal.e2e.test/*' }))[0]?.id ?? -1)
        expect(tabId).toBeGreaterThan(0)
        await background.evaluate(async (id) => {
          await chrome.scripting.executeScript({ target: { tabId: id }, files: ['/recorder-observe.js'], world: 'MAIN' })
          await chrome.scripting.executeScript({ target: { tabId: id }, files: ['/builder-frame.js'] })
        }, tabId)
        await page.evaluate(CONTROLS(portal.baseUrl))
        if (!inFront) {
          const other = await context.newPage()
          await other.goto('about:blank')
          await other.bringToFront()
        }
        const outcome = (await background.evaluate(
          async ({ id, locator }) => {
            const surface = (globalThis as unknown as { __bwa_test: { builderRunStep(tab: unknown, request: unknown): Promise<unknown> } }).__bwa_test
            return surface.builderRunStep({ tabId: id, sessionId: 'e2e-session' }, { step: 1, kind: 'click', locators: [locator], expect: { urlIncludes: '127.0.0.1' } })
          },
          { id: tabId, locator: scenario.locator },
        )) as RunOutcome
        expect(outcome.openedTab, JSON.stringify(outcome)).toBeDefined()
        expect(outcome.openedTab?.tabId).not.toBe(tabId)
        expect(outcome.openedTab?.url).toContain(`127.0.0.1`)
        expect(outcome.openedTab?.url).toContain(scenario.expectUrl)
      })
    }
  }
})
