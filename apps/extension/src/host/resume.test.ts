/**
 * Run-recovery tests (task 4.8): continue from the saved step when the tab
 * survived, restart from step 1 when the tab/window is gone, the machine's
 * restart budget of two, and the tab-removal interruption path.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { loadActiveRun, loadResultOutbox, loadRunHistory, loadWaitingRuns, isRunResultOutboxEntry, setActiveRun } from '../lib/stores'
import { FakeWindowsTabs, makeFetchDoc, makeHarness, makeSignInDoc, navigateStep, portalDomain, type HostHarness } from './fakes'

let h: HostHarness

beforeEach(async () => {
  h = await makeHarness()
})

/** Two navigate steps: every re-execution opens its own page (fresh adapters survive). */
function twoNavigateDoc(id: string) {
  return makeFetchDoc(id, [navigateStep()])
}

describe('recoverRuns (service-worker restart)', () => {
  test('a live tab continues the run from the saved step', async () => {
    await h.activate(twoNavigateDoc('wf_resume'))
    const started = await h.host.runOnDemand('wf_resume')
    const runId = started.ok ? started.runId : ''
    expect((await loadActiveRun())?.stepIndex).toBe(1)
    await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)

    // --- worker death, chrome lives on (same storage + browser) ---
    const revived = await makeHarness({ storage: h.driver, browser: h.browser, pages: h.pages })
    const resumed = await revived.host.recoverRuns()

    expect(resumed).toBe(1)
    // The saved step re-executed (restartCount 0 — a continuation, not a
    // restart) and finished the run; the slot is free again.
    expect(await loadActiveRun()).toBeNull()
    const recorded = (await loadRunHistory()).at(-1)?.state
    expect(recorded?.runId).toBe(runId)
    expect(recorded?.status).toBe('succeeded')
    expect(recorded?.restartCount).toBe(0)
  })

  test('a vanished window restarts the run from step 1', async () => {
    await h.activate(twoNavigateDoc('wf_restarted'))
    const started = await h.host.runOnDemand('wf_restarted')
    const runId = started.ok ? started.runId : ''
    await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)

    // The user closed the whole automation window; the worker then died.
    for (const windowId of [...h.browser.windows.keys()]) h.browser.closeWindow(windowId)
    const revived = await makeHarness({ storage: h.driver, browser: h.browser, pages: h.pages })

    const resumed = await revived.host.recoverRuns()
    expect(resumed).toBe(1)

    const active = await loadActiveRun()
    expect(active?.runId).toBe(runId)
    expect(active?.restartCount).toBe(1) // first interruption → restarted from step 1
    expect(active?.stepIndex).toBe(1) // the restarted pass already re-executed step 1
    expect(active?.status).toBe('running')
  })

  test('a waiting run stays waiting through recovery', async () => {
    // The page shows a sign-in form (the signed-out portal): the request_sign_in
    // step raises a sign-in request (task 6.1's signal gate is satisfied).
    const pages = [{ urlPrefix: `https://${portalDomain()}/`, elements: [], signInSignal: true as const }]
    const wh = await makeHarness({ pages })
    await wh.activate(makeSignInDoc('wf_waitrecover'))
    const started = await wh.host.runOnDemand('wf_waitrecover')
    const runId = started.ok ? started.runId : ''
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual([runId])

    const revived = await makeHarness({ pages, storage: wh.driver, browser: wh.browser })
    await revived.host.recoverRuns()
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual([runId]) // untouched, still waiting
    expect(await loadActiveRun()).toBeNull()
  })

  test('stale terminal state in the active slot is cleared, not resurrected', async () => {
    await h.activate(makeFetchDoc('wf_stale'))
    const started = await h.host.runOnDemand('wf_stale')
    const runId = started.ok ? started.runId : ''
    const finished = (await loadRunHistory()).find((record) => record.runId === runId)?.state
    if (finished !== undefined) await setActiveRun(finished) // simulate a crash mid-finalize

    const revived = await makeHarness({ storage: h.driver, browser: h.browser, pages: h.pages })
    await revived.host.recoverRuns()
    expect(await loadActiveRun()).toBeNull()
  })
})

describe('interruptions via tab removal (machine budget)', () => {
  test('two interruptions restart; the third ends failed-and-notified', async () => {
    await h.activate(twoNavigateDoc('wf_budget'))
    const started = await h.host.runOnDemand('wf_budget')
    const runId = started.ok ? started.runId : ''

    // Interruption 1: the user closes the run's automation tab.
    let tabId = await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    h.browser.closeTab(tabId)
    await h.host.handleTabRemoved(tabId)
    let active = await loadActiveRun()
    expect(active?.restartCount).toBe(1)
    expect(active?.stepIndex).toBe(1) // restarted from step 1; s1 already re-ran
    expect(active?.status).toBe('running')

    // Interruption 2: same story (the re-opened tab re-registers, as the real adapter does).
    tabId = await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    h.browser.closeTab(tabId)
    await h.host.handleTabRemoved(tabId)
    active = await loadActiveRun()
    expect(active?.restartCount).toBe(2)

    // Interruption 3: the budget of two is spent → failed-and-notified.
    tabId = await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    h.browser.closeTab(tabId)
    await h.host.handleTabRemoved(tabId)
    expect(await loadActiveRun()).toBeNull()

    const recorded = (await loadRunHistory()).at(-1)?.state
    expect(recorded?.status).toBe('failed-and-notified')
    expect(recorded?.failure?.code).toBe('RESTART_BUDGET_EXHAUSTED')
    expect((await loadResultOutbox()).filter(isRunResultOutboxEntry).at(-1)?.summary.failure?.code).toBe('RESTART_BUDGET_EXHAUSTED')
  })

  test('a browser restart reports chrome-restart (not tab-gone) when the budget is spent (task 9.13/B2)', async () => {
    await h.activate(twoNavigateDoc('wf_chrome_restart'))
    const started = await h.host.runOnDemand('wf_chrome_restart')
    const runId = started.ok ? started.runId : ''

    // Interruptions 1 + 2 while the browser lived on (tab closed each time).
    let tabId = await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    h.browser.closeTab(tabId)
    await h.host.handleTabRemoved(tabId)
    tabId = await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    h.browser.closeTab(tabId)
    await h.host.handleTabRemoved(tabId)
    expect((await loadActiveRun())?.restartCount).toBe(2)

    // --- the whole BROWSER restarts: tabs AND windows are gone, storage is kept ---
    const revived = await makeHarness({ storage: h.driver, browser: new FakeWindowsTabs(), pages: h.pages })
    const resumed = await revived.host.recoverRuns({ interruptionReason: 'chrome-restart' })
    expect(resumed).toBe(1) // the recovery RESTARTED the run (budget spent) → terminal

    // The failure REPORT names the real interruption reason (report fidelity
    // only — the machine's budget is reason-agnostic).
    const recorded = (await loadRunHistory()).at(-1)?.state
    expect(recorded?.status).toBe('failed-and-notified')
    expect(recorded?.failure?.code).toBe('RESTART_BUDGET_EXHAUSTED')
    expect(recorded?.failure?.message).toContain('chrome-restart')
    const outboxEntry = (await loadResultOutbox()).filter(isRunResultOutboxEntry).at(-1)
    expect(outboxEntry?.summary.status).toBe('failed-and-notified')
    expect(outboxEntry?.summary.failure?.message).toContain('chrome-restart')
  })

  test('a tab that is not the active run is forgotten without touching the run', async () => {
    await h.activate(twoNavigateDoc('wf_unrelated'))
    const started = await h.host.runOnDemand('wf_unrelated')
    const runId = started.ok ? started.runId : ''
    expect((await loadActiveRun())?.runId).toBe(runId)

    const tabId = await h.host.automation.openTab(`https://${portalDomain()}/statements`, 'run-someone-else')
    await h.host.handleTabRemoved(tabId)
    const active = await loadActiveRun()
    expect(active?.runId).toBe(runId)
    expect(active?.restartCount).toBe(0) // untouched
  })
})

describe('a closed second tab (design decision 8 of add-condition-paths-tabs-and-google-files)', () => {
  const url = () => `https://${portalDomain()}/prices`
  const tab = (id: string, name: string, withUrl: boolean) => ({ id, type: 'tab', name, ...(withUrl ? { url: url() } : {}), expect: {} })

  test('a tab no later step uses is only noted; the run goes on', async () => {
    await h.activate(makeFetchDoc('wf_tab_unused', [tab('open', 'Prices', true), tab('home', 'main', false)]))
    const started = await h.host.runOnDemand('wf_tab_unused')
    const runId = started.ok ? started.runId : ''
    await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    const prices = await h.host.automation.openTab(url(), runId, 'Prices')
    h.browser.closeTab(prices)
    await h.host.handleTabRemoved(prices)
    const active = await loadActiveRun()
    expect(active?.restartCount).toBe(0)
    expect(active?.log.at(-1)?.warnings?.join(' ')).toContain('"Prices" was closed')
  })

  test('a tab a later step goes back to interrupts the run', async () => {
    await h.activate(makeFetchDoc('wf_tab_needed', [tab('open', 'Prices', true), tab('home', 'main', false), tab('again', 'Prices', false)]))
    const started = await h.host.runOnDemand('wf_tab_needed')
    const runId = started.ok ? started.runId : ''
    await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    const prices = await h.host.automation.openTab(url(), runId, 'Prices')
    // The run is past "open" and "home": the next step goes back to Prices.
    const now = await loadActiveRun()
    if (now !== null) await setActiveRun({ ...now, stepIndex: 3, activeTab: 'main' })
    h.browser.closeTab(prices)
    await h.host.handleTabRemoved(prices)
    expect((await loadActiveRun())?.restartCount).toBe(1)
  })
})
