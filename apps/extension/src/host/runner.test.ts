/**
 * Runner-host unit tests (tasks 4.6, 4.9, 4.11) — the delta-spec scenarios
 * BY NAME: queue survival, one run at a time, waiting runs do not block the
 * queue, stalled steps time out, restart budget, permission gate, precheck
 * refusal, idempotency, kill switch, on-demand end-to-end, badge recompute
 * points.
 *
 * Every test drives the REAL stores over MemoryDriver and the REAL machine
 * over FakePageAdapter; alarms/permissions/windows/tabs/badge are the fakes
 * from fakes.ts.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import {
  engageKillSwitch,
  enqueueRun,
  isRunResultOutboxEntry,
  loadActiveRun,
  loadResultOutbox,
  loadRunHistory,
  loadRunQueue,
  loadSucceededKeys,
  loadWaitingRuns,
} from '../lib/stores'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  assertStep,
  makeDoc,
  makeDownloadDoc,
  makeFetchDoc,
  makeHarness,
  makeSavePageDoc,
  makeSignInDoc,
  navigateStep,
  portalDomain,
  portalOrigins,
  type HostHarness,
} from './fakes'

let h: HostHarness

beforeEach(async () => {
  h = await makeHarness()
})

/** Doc with an idempotency key resolved from a month input. */
function makeIdempotentDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Idem ${id}`,
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: { month: { type: 'month', default: 'previous_month' } },
    idempotencyKey: 'fetch-{{month}}',
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${portalDomain()}/statements`,
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
    ],
  })
}

/** Doc whose item step finds nothing: the "Nothing to fetch this time" success (add-readiness-check task 2.2). */
function makeEmptyFetchDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Empty ${id}`,
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: { month: { type: 'month', default: 'previous_month' } },
    idempotencyKey: 'fetch-{{month}}',
    cases: { item: 's2', nothingFound: 'succeed_empty' },
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${portalDomain()}/statements`,
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
      { id: 's2', type: 'extract', set: 'row', target: { locators: ['css=.row'] }, expect: { elementPresent: 'css=.row' } },
    ],
  })
}

/** Doc declared against a DIFFERENT domain (permission-gate fixture). */
function makeOtherDomainDoc(id: string, domain: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Doc ${id}`,
    kind: 'fetch',
    permissions: { domains: [domain], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${domain}/page`,
        expect: { textVisible: 'Whatever' },
        onFail: 'stop',
      },
    ],
  })
}

/** Fetch doc for the portal's dashboard page (used alongside the empty statements page). */
function makeDashboardDoc(id: string, extraSteps: Array<Record<string, unknown>> = []): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Dashboard ${id}`,
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${portalDomain()}/dashboard`,
        expect: { textVisible: 'Dashboard' },
        onFail: 'stop',
      },
      ...extraSteps,
    ],
  })
}

/** The statements page (empty but showing a sign-in form — the signed-out
 * portal) + the dashboard page (text), matched by longest URL prefix. */
function twoPages() {
  return [
    { urlPrefix: `https://${portalDomain()}/statements`, elements: [] as Array<Record<string, unknown>>, signInSignal: true },
    { urlPrefix: `https://${portalDomain()}/dashboard`, elements: [{ text: 'Dashboard' }] },
    { urlPrefix: `https://${portalDomain()}/`, elements: [] },
  ]
}

/* ------------------------------------------------------------------ */
/* On-demand end-to-end (happy path through the host)                  */
/* ------------------------------------------------------------------ */

describe('on-demand run end-to-end', () => {
  test('runOnDemand executes with the fake adapter: succeeded, key recorded, history + outbox written', async () => {
    await h.activate(makeIdempotentDoc('wf_e2e'))

    const result = await h.host.runOnDemand('wf_e2e')
    expect(result.ok).toBe(true)

    // The single-step doc finished inside startRun: terminal, slot free.
    expect(await loadActiveRun()).toBeNull()
    expect(h.adapter.openedUrls).toEqual([`https://${portalDomain()}/statements`])
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-10'])

    const history = await loadRunHistory()
    expect(history).toHaveLength(1)
    expect(history[0]?.state.status).toBe('succeeded')
    expect(history[0]?.workflowId).toBe('wf_e2e')

    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.summary.status).toBe('succeeded')
    expect(outbox[0]?.summary.endedAt).toBeDefined()
    expect(outbox[0]?.attempts).toBe(0)
  })

  test('a two-step run reaches running after start and completes on the step-completed event', async () => {
    await h.activate(makeFetchDoc('wf_two', [assertStep()]))

    const result = await h.host.runOnDemand('wf_two')
    expect(result.ok).toBe(true)
    const runId = result.ok ? result.runId : ''

    const active = await loadActiveRun()
    expect(active?.status).toBe('running')
    expect(active?.stepIndex).toBe(1)
    expect(h.alarms.when(runId, 's2')).toBeDefined() // watchdog armed for the in-flight step

    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadActiveRun()).toBeNull()
    expect((await loadRunHistory()).map((record) => record.state.status)).toEqual(['succeeded'])
    expect(h.alarms.cleared).toContain(`step:${runId}:s2`) // finished run's watchdog cleared
  })

  test('a finished run closes every tab it opened', async () => {
    await h.activate(makeFetchDoc('wf_tabs', [assertStep()]))
    const result = await h.host.runOnDemand('wf_tabs')
    const runId = result.ok ? result.runId : ''
    const main = await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    const second = await h.host.automation.openTab(`https://${portalDomain()}/invoices`, runId, 'invoices')

    await h.host.advanceActive({ type: 'step-completed' })
    expect((await loadRunHistory()).map((record) => record.state.status)).toEqual(['succeeded'])
    expect(h.browser.tabs.has(main)).toBe(false)
    expect(h.browser.tabs.has(second)).toBe(false)
    expect(await h.host.automation.tabsOfRun(runId)).toEqual([])
  })

  test('runOnDemand without an active version is refused', async () => {
    const result = await h.host.runOnDemand('wf_missing')
    expect(result.ok).toBe(false)
    expect(await loadRunQueue()).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* One run at a time; queue survives restarts                          */
/* ------------------------------------------------------------------ */

describe('the queue', () => {
  test('one run at a time: the second entry starts after the first terminates, arrival order kept', async () => {
    const first = makeFetchDoc('wf_first', [assertStep()])
    const second = makeFetchDoc('wf_second', [assertStep()])
    await h.activate(first)
    await h.activate(second)

    await h.host.enqueue(h.entryFor(first, 'run-A'))
    expect((await loadActiveRun())?.runId).toBe('run-A') // arrival order: A first
    expect(await loadRunQueue()).toHaveLength(0)

    await h.host.enqueue(h.entryFor(second, 'run-B')) // busy slot → queued
    expect((await loadActiveRun())?.runId).toBe('run-A')
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-B'])

    await h.host.advanceActive({ type: 'step-completed' }) // A ends → slot freed
    expect((await loadActiveRun())?.runId).toBe('run-B') // B started, FIFO honoured
    expect(await loadRunQueue()).toHaveLength(0)
  })

  test('queued run survives a simulated service-worker restart (new Host over the same storage)', async () => {
    const pages = [{ urlPrefix: `https://${portalDomain()}/`, elements: [{ text: 'Statements' }] }]
    const first = makeFetchDoc('wf_a', [navigateStep()])
    const second = makeFetchDoc('wf_b', [assertStep()])
    const firstHarness = await makeHarness({ pages })
    await firstHarness.activate(first)
    await firstHarness.activate(second)
    await firstHarness.host.enqueue(firstHarness.entryFor(first, 'run-A'))
    await firstHarness.host.enqueue(firstHarness.entryFor(second, 'run-B'))
    expect((await loadActiveRun())?.runId).toBe('run-A')
    // The adapter "opened" the run's page → the registry (persisted) knows the tab.
    await firstHarness.host.automation.openTab(`https://${portalDomain()}/statements`, 'run-A')

    // --- simulated worker death: a brand-new Host over the SAME storage+browser ---
    const revived = await makeHarness({ pages, storage: firstHarness.driver, browser: firstHarness.browser })
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-B']) // queue intact
    expect((await loadActiveRun())?.runId).toBe('run-A') // active run persisted

    // The tab carries the page the run was reading (chrome keeps it alive).
    await revived.adapter.openPage(`https://${portalDomain()}/statements`)

    await revived.host.recoverRuns() // startup path: tab alive → continue from the saved step
    // The saved step re-executed (read-only), the run finished, and the slot
    // was freed immediately for the queued run.
    expect(await loadRunQueue()).toHaveLength(0)
    expect((await loadActiveRun())?.runId).toBe('run-B')
    expect((await loadActiveRun())?.stepIndex).toBe(1)
    expect(
      (await loadRunHistory()).find((record) => record.runId === 'run-A')?.state.status,
    ).toBe('succeeded')
  })

  test('a queued run does not vanish while the worker is down and the device is held', async () => {
    const doc = makeFetchDoc('wf_held', [assertStep()])
    await h.activate(doc)
    await engageKillSwitch() // hold BEFORE the run starts
    await enqueueRun(h.entryFor(doc, 'run-H'))

    const revived = await makeHarness({ storage: h.driver })
    await revived.host.recoverRuns()
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-H']) // still queued
    expect(await loadActiveRun()).toBeNull() // the hold kept it from starting

    await revived.host.releaseKillSwitch()
    expect((await loadActiveRun())?.runId).toBe('run-H') // starts when the device is free
  })
})

/* ------------------------------------------------------------------ */
/* Waiting runs do not block the queue                                 */
/* ------------------------------------------------------------------ */

describe('waiting runs', () => {
  test('a sign-in wait releases the slot; a queued run starts; the resumed run waits its turn', async () => {
    // The statements page LACKS the expected text → navigate fails → onFail
    // request_sign_in → sign-in-requested. The dashboard page is fine, so a
    // second workflow can run meanwhile.
    const pages = twoPages()
    const wh = await makeHarness({ pages })
    const runnerDoc = makeDashboardDoc('wf_next', [{ id: 's2', type: 'assert', expect: { textVisible: 'Dashboard' } }])
    await wh.activate(makeSignInDoc('wf_wait'))
    await wh.activate(runnerDoc)

    const waited = await wh.host.runOnDemand('wf_wait')
    expect(waited.ok).toBe(true)
    const waitRun = waited.ok ? waited.runId : ''

    expect(await loadActiveRun()).toBeNull() // the wait does NOT hold the slot
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual([waitRun])
    expect((await loadRunHistory()).at(-1)?.state.status).toBe('sign-in-requested')
    expect((await loadResultOutbox()).filter(isRunResultOutboxEntry).at(-1)?.summary.status).toBe('sign-in-requested')

    // The waiting run KEEPS its automation tab: register one (as the adapter
    // would have) and confirm the registry entry survives the wait.
    await wh.host.automation.openTab(`https://${portalDomain()}/statements`, waitRun)
    expect(await wh.host.automation.tabAlive(waitRun)).toBe(true)

    // Another workflow runs during the sign-in wait.
    await wh.host.enqueue(wh.entryFor(runnerDoc, 'run-R'))
    expect((await loadActiveRun())?.runId).toBe('run-R')

    // The user signs in while R is active: the resumed run WAITS ITS TURN.
    expect(await wh.host.resumeWaiting(waitRun)).toBe(false)
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual([waitRun])
    expect((await loadActiveRun())?.runId).toBe('run-R')

    await wh.host.advanceActive({ type: 'step-completed' }) // R ends → slot free
    expect(await loadActiveRun()).toBeNull()

    // Sign-in observed: the page now shows the expected text; the resume
    // re-executes the (single-step) workflow and finishes within the call.
    wh.adapter.pages[0]?.elements?.push({ text: 'Statements' })
    expect(await wh.host.resumeWaiting(waitRun)).toBe(true)
    expect(await loadActiveRun()).toBeNull()
    expect((await loadRunHistory()).filter((record) => record.runId === waitRun).at(-1)?.state.status).toBe('succeeded')
    expect(await loadWaitingRuns()).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* Stalled steps time out (watchdog, decision 6)                       */
/* ------------------------------------------------------------------ */

describe('stalled steps time out', () => {
  test('the deadline event fails-and-notifies naming the step; the next queued run starts', async () => {
    const stalled = makeFetchDoc('wf_stall', [assertStep()])
    const next = makeFetchDoc('wf_after', [assertStep()])
    await h.activate(stalled)
    await h.activate(next)
    await h.host.enqueue(h.entryFor(stalled, 'run-S'))
    await h.host.enqueue(h.entryFor(next, 'run-N'))
    expect((await loadActiveRun())?.runId).toBe('run-S')
    expect(h.alarms.when('run-S', 's2')).toBeDefined() // watchdog armed for the in-flight step

    // A deadline for another run is ignored…
    await h.host.handleAlarm('step:run-other:s1')
    expect((await loadActiveRun())?.runId).toBe('run-S')

    // …the run's own alarm wins: the page never reported back.
    await h.host.handleAlarm('step:run-S:s2')
    expect((await loadActiveRun())?.runId).toBe('run-N') // next queued run started

    const recorded = (await loadRunHistory()).find((record) => record.runId === 'run-S')
    expect(recorded?.state.status).toBe('failed-and-notified')
    expect(recorded?.state.failure?.code).toBe('STEP_DEADLINE')
    expect(recorded?.state.failure?.stepId).toBe('s2')
    expect(h.alarms.cleared).toContain('step:run-S:s2')
  })

  test('the deadline overtake cannot corrupt an already-terminal run', async () => {
    await h.activate(makeFetchDoc('wf_race', [assertStep()]))
    const result = await h.host.runOnDemand('wf_race')
    const runId = result.ok ? result.runId : ''

    await h.host.advanceActive({ type: 'step-completed' }) // run completes…
    expect(await loadActiveRun()).toBeNull()

    await h.host.handleAlarm(`step:${runId}:s2`) // …then the stale alarm fires
    const last = (await loadRunHistory()).at(-1)
    expect(last?.runId).toBe(runId)
    expect(last?.state.status).toBe('succeeded') // NOT overwritten by a late failure
    expect(await loadActiveRun()).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Permissions are verified at run start (decision 8)                  */
/* ------------------------------------------------------------------ */

describe('pre-run permission gate', () => {
  test('a missing origin fails-and-notified naming it; the run is dequeued; the next entry starts', async () => {
    const blocked = makeOtherDomainDoc('wf_blocked', 'other.site.example')
    const allowed = makeFetchDoc('wf_allowed', [assertStep()])
    const harness = await makeHarness({ grantedOrigins: portalOrigins() })
    await harness.activate(blocked)
    await harness.activate(allowed)

    await harness.host.enqueue(harness.entryFor(blocked, 'run-B1'))
    await harness.host.enqueue(harness.entryFor(allowed, 'run-A1'))

    expect(await loadRunQueue()).toHaveLength(0) // both drained: blocked rejected, allowed started
    expect((await loadActiveRun())?.runId).toBe('run-A1')

    const rejected = (await loadRunHistory()).find((record) => record.runId === 'run-B1')
    expect(rejected?.state.status).toBe('failed-and-notified')
    expect(rejected?.state.failure?.code).toBe('PERMISSION_MISSING')
    expect(rejected?.state.failure?.message).toContain('other.site.example')
    expect((await loadResultOutbox()).some((entry) => isRunResultOutboxEntry(entry) && entry.runId === 'run-B1')).toBe(true)
  })

  test('a missing downloads permission is named', async () => {
    const harness = await makeHarness({ grantedOrigins: portalOrigins(), grantedPermissions: [] })
    const doc = makeDownloadDoc('wf_dl')
    await harness.activate(doc)
    await harness.host.enqueue(harness.entryFor(doc, 'run-DL'))

    const rejected = (await loadRunHistory()).find((record) => record.runId === 'run-DL')
    expect(rejected?.state.status).toBe('failed-and-notified')
    expect(rejected?.state.failure?.code).toBe('PERMISSION_MISSING')
    expect(rejected?.state.failure?.message).toContain('downloads')
    expect(harness.adapter.openedUrls).toHaveLength(0) // never prompted, never started
  })
})

/* ------------------------------------------------------------------ */
/* Workflows the build cannot execute are refused before they start    */
/* ------------------------------------------------------------------ */

describe('downloads-stack availability', () => {
  test('a save_page run without real download hooks fails DOWNLOADS_UNAVAILABLE and is recorded', async () => {
    // save_page rides the downloads stack (decision 11): the recorded
    // `downloads` grant satisfies the pre-run permission gate, but the fake
    // adapter exposes no download hooks — the in-step defence refuses the
    // save naming the permission. (The precheck STEP_TYPE_REJECTED pin moved
    // to the engine: `compare` is the sole refused type since task 7.7.)
    const harness = await makeHarness({ grantedPermissions: ['downloads'] })
    const doc = makeSavePageDoc('wf_savepage')
    await harness.activate(doc)
    await harness.host.enqueue(harness.entryFor(doc, 'run-SP'))

    expect(await loadActiveRun()).toBeNull()
    expect(await loadRunQueue()).toHaveLength(0) // dequeued
    expect(harness.adapter.openedUrls).toHaveLength(0) // never touched a page

    const refused = (await loadRunHistory()).find((record) => record.runId === 'run-SP')
    expect(refused?.state.status).toBe('failed-and-notified')
    expect(refused?.state.failure?.code).toBe('DOWNLOADS_UNAVAILABLE')
    expect(refused?.state.failure?.message).toContain('"downloads"')
    expect(refused?.state.failure?.message).toContain('save_it')
    expect((await loadResultOutbox()).some((entry) => isRunResultOutboxEntry(entry) && entry.runId === 'run-SP')).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Idempotency                                                         */
/* ------------------------------------------------------------------ */

describe('idempotency', () => {
  test('a succeeded key turns the second run of the same doc+inputs into skipped-duplicate', async () => {
    await h.activate(makeIdempotentDoc('wf_idem'))

    const first = await h.host.runOnDemand('wf_idem')
    expect(first.ok).toBe(true)
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-10'])

    const second = await h.host.runOnDemand('wf_idem')
    expect(second.ok).toBe(true) // accepted into the queue, skipped there
    expect(h.adapter.openedUrls).toHaveLength(1) // no second execution

    expect((await loadRunHistory()).at(-1)?.state.status).toBe('skipped-duplicate')
    expect((await loadResultOutbox()).filter(isRunResultOutboxEntry).at(-1)?.summary.status).toBe('skipped-duplicate')
    expect(await loadActiveRun()).toBeNull()
  })

  test('a "Nothing to fetch this time" success records NO succeeded key — the month can be fetched later (add-readiness-check task 2.2)', async () => {
    await h.activate(makeEmptyFetchDoc('wf_empty'))

    const first = await h.host.runOnDemand('wf_empty')
    expect(first.ok).toBe(true)
    // Step 1 (navigate) ran inside startRun; step 2 (the item step) runs on
    // the next advance — and ends the run through succeed_empty.
    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadActiveRun()).toBeNull()

    // The run SUCCEEDED — with the nothing-found note, not a new status.
    const state = (await loadRunHistory()).at(-1)?.state
    expect(state?.status).toBe('succeeded')
    expect(state?.nothingFound).toBe(true)
    const itemEntry = state?.log.find((entry) => entry.stepId === 's2')
    expect(itemEntry?.outcome).toBe('nothing-found')
    expect(itemEntry?.warnings?.some((warning) => warning.includes('Nothing to fetch this time'))).toBe(true)
    // THE CONTRACT: no succeeded key was recorded for the empty success.
    expect(await loadSucceededKeys()).toEqual([])

    // A later run for the same month therefore EXECUTES again (it can
    // finally fetch the item once it appears) instead of skipping.
    const second = await h.host.runOnDemand('wf_empty')
    expect(second.ok).toBe(true)
    await h.host.advanceActive({ type: 'step-completed' })
    expect(h.adapter.openedUrls).toHaveLength(2)
    expect((await loadRunHistory()).at(-1)?.state.status).toBe('succeeded')
  })
})

/* ------------------------------------------------------------------ */
/* Kill switch                                                         */
/* ------------------------------------------------------------------ */

describe('kill switch', () => {
  test('engage mid-run stops the run; queued runs are held; release starts the next', async () => {
    const live = makeFetchDoc('wf_live', [assertStep()])
    const later = makeFetchDoc('wf_later', [assertStep()])
    await h.activate(live)
    await h.activate(later)
    await h.host.enqueue(h.entryFor(live, 'run-L'))
    await h.host.enqueue(h.entryFor(later, 'run-Q'))

    await h.host.engageKillSwitch()
    expect((await loadRunHistory()).find((record) => record.runId === 'run-L')?.state.status).toBe('stopped-by-user')
    expect((await loadResultOutbox()).filter(isRunResultOutboxEntry).find((entry) => entry.runId === 'run-L')?.summary.status).toBe('stopped-by-user')
    expect(await loadActiveRun()).toBeNull()
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-Q']) // HELD, not dropped
    expect(h.badge.current.title).toBe('Runs are on hold') // needs-attention

    // While held: nothing starts, even on an explicit trigger.
    await h.host.maybeStartNext('slot-freed')
    expect(await loadActiveRun()).toBeNull()

    await h.host.releaseKillSwitch()
    expect((await loadActiveRun())?.runId).toBe('run-Q') // release → the next run starts
    expect(h.badge.current.title).toBe('A workflow is running')
  })
})

/* ------------------------------------------------------------------ */
/* Badge recompute points (start / wait / terminal)                    */
/* ------------------------------------------------------------------ */

describe('badge recompute points', () => {
  test('after start → running; during a wait → needs-signin; after all terminal → idle', async () => {
    const wh = await makeHarness({ pages: twoPages() })
    const waitingDoc = makeSignInDoc('wf_badge_wait')
    const runningDoc = makeDashboardDoc('wf_badge_run', [{ id: 's2', type: 'assert', expect: { textVisible: 'Dashboard' } }])
    await wh.activate(waitingDoc)
    await wh.activate(runningDoc)

    // Phase 1: a run is active → running.
    await wh.host.enqueue(wh.entryFor(runningDoc, 'run-R'))
    expect(wh.badge.current.text).toBe('▶')
    expect(wh.badge.current.color).toBe('#1a73e8')
    expect((await wh.host.buildStatusSnapshot()).badge.title).toBe('A workflow is running')

    // Phase 2: a second workflow is enqueued while R runs → still running
    // (the queue holds W until the slot frees).
    await wh.host.enqueue(wh.entryFor(waitingDoc, 'run-W'))
    expect(wh.badge.current.text).toBe('▶')
    expect((await wh.host.buildStatusSnapshot()).queuedRuns.map((entry) => entry.runId)).toEqual(['run-W'])

    // Phase 3: R ends → W starts and immediately waits for sign-in.
    await wh.host.advanceActive({ type: 'step-completed' })
    expect(wh.badge.current.text).toBe('!')
    expect(wh.badge.current.color).toBe('#f9ab00')
    expect((await wh.host.buildStatusSnapshot()).badge.title).toBe('A site needs you to sign in')

    // Phase 4: sign-in observed → W resumes, succeeds → idle.
    wh.adapter.pages[0]?.elements?.push({ text: 'Statements' })
    await wh.host.resumeWaiting('run-W')
    // The APPLIED badge clears text and resets the title (chrome keeps the
    // last colour by design of applyBadge); the derived snapshot is idle.
    expect(wh.badge.current.text).toBeNull()
    expect(wh.badge.current.title).toBe('Open WebChores')
    const badge = (await wh.host.buildStatusSnapshot()).badge
    expect(badge.text).toBeNull()
    expect(badge.color).toBeNull()
    expect(badge.title).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Confirmed re-runs (task 3.4 — design decision 5)                     */
/* ------------------------------------------------------------------ */

describe('confirmed on-demand re-runs', () => {
  test('a succeeded key normally skips; the confirmed rerun executes and is recorded rerun', async () => {
    await h.activate(makeIdempotentDoc('wf_rerun'))
    const first = await h.host.runOnDemand('wf_rerun')
    expect(first.ok).toBe(true)
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-10'])

    // The plain second run is the duplicate guard (skipped-duplicate).
    const second = await h.host.runOnDemand('wf_rerun')
    expect(second.ok).toBe(true)
    expect((await loadRunHistory()).at(-1)?.state.status).toBe('skipped-duplicate')
    expect(h.adapter.openedUrls).toHaveLength(1)

    // The CONFIRMED re-run (the panel's "Fetch again") bypasses ONLY its
    // own key: it executes and its record carries the rerun marker.
    const rerun = await h.host.runOnDemand('wf_rerun', { rerun: true })
    expect(rerun.ok).toBe(true)
    expect(h.adapter.openedUrls).toHaveLength(2) // a second real execution
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('succeeded')
    expect(record?.state.rerun).toBe(true)
    // The other runs' records carry no marker.
    const history = await loadRunHistory()
    expect(history[0]?.state.rerun).toBeUndefined()
    expect(history[1]?.state.rerun).toBeUndefined()
    // The key stays recorded (a further plain run still skips).
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-10'])
  })

  test('a SCHEDULED entry never bypasses the key, rerun marker or not', async () => {
    await h.activate(makeIdempotentDoc('wf_sched_key'))
    // Prime the key with a plain on-demand success.
    await h.host.runOnDemand('wf_sched_key')
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-10'])

    // A scheduled occurrence whose inputs re-resolve the same key: even a
    // (nonsensical) rerun marker must not bypass — only on-demand runs can.
    await h.host.enqueue(
      makeQueueEntry({
        runId: 'run-sched-key',
        workflowId: 'wf_sched_key',
        version: 1,
        occurrence: { id: 'wf_sched_key@2026-10-01T08:00:00.000Z', dueTimeIso: '2026-10-01T08:00:00.000Z' },
        trigger: 'scheduled',
        resolvedInputs: { month: '2026-10' },
        now: h.clock.now(),
        rerun: true,
      }),
    )

    expect(await loadActiveRun()).toBeNull()
    expect(await loadRunQueue()).toEqual([])
    expect((await loadRunHistory()).at(-1)?.state.status).toBe('skipped-duplicate')
    expect(h.adapter.openedUrls).toHaveLength(1) // only the priming run executed
  })

  test('a rerun bypasses only ITS OWN key — other succeeded keys still gate', async () => {
    await h.activate(makeIdempotentDoc('wf_rerun_other'))
    // A different key of the SAME doc succeeds (a different month).
    const different = await h.host.runOnDemand('wf_rerun_other', { inputs: { month: '2026-09' } })
    expect(different.ok).toBe(true)
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-09'])

    // A confirmed rerun whose form value re-resolves a DIFFERENT (succeeded)
    // key: the bypass removes only that run's own key... which IS the
    // succeeded one here (the form prefilled 2026-09), so it executes.
    const rerun = await h.host.runOnDemand('wf_rerun_other', { inputs: { month: '2026-09' }, rerun: true })
    expect(rerun.ok).toBe(true)
    expect(h.adapter.openedUrls).toHaveLength(2)
    expect((await loadRunHistory()).at(-1)?.state.rerun).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Pause-on-failure (task 3.3 — the runner's host duty)                 */
/* ------------------------------------------------------------------ */

import { loadSchedules, loadDeviceNotices, saveSchedule, setSchedulePaused } from '../lib/stores'
import { makeQueueEntry } from './queue'
import { pauseWorkflowScheduleNow } from './scheduler'

/** Doc that fails its first step (the page never shows the expected text) under pause_and_notify. */
function makePausingDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Pausing ${id}`,
    kind: 'fetch',
    trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', lateRunDays: 2 },
    onFailure: { then: 'pause_and_notify', retry: 0 },
    permissions: { domains: [portalDomain()], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${portalDomain()}/statements`,
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
    ],
  })
}

describe('a pause_and_notify failure pauses the schedule (task 3.3)', () => {
  test('the failing run finalizes failed-and-notified with pauseSchedule and the schedule pauses', async () => {
    // An EMPTY portal page: the navigate never sees 'Statements' → stop.
    const pages = [{ urlPrefix: `https://${portalDomain()}/`, elements: [] }]
    const ph = await makeHarness({ pages })
    const doc = makePausingDoc('wf_pausing')
    await ph.activate(doc)
    await saveSchedule('wf_pausing', { version: 1, enabledAt: ph.clock.now().toISOString() })

    const result = await ph.host.runOnDemand('wf_pausing')
    expect(result.ok).toBe(true)

    // The run failed-and-notified with the engine's pauseSchedule marker...
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.pauseSchedule).toBe(true)
    // ...and the HOST paused the schedule (no more occurrences) with a notice.
    expect((await loadSchedules())['wf_pausing']).toMatchObject({ version: 1, paused: true })
    const notices = await loadDeviceNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'schedule-paused', workflowId: 'wf_pausing' })
    // Both alarms are cleared (nothing may fire while paused).
    expect(ph.alarms.cleared).toContain('workflow:wf_pausing')
    expect(ph.alarms.cleared).toContain('early-check:wf_pausing')
  })

  test('a failure WITHOUT pause_and_notify leaves the schedule alone', async () => {
    const pages = [{ urlPrefix: `https://${portalDomain()}/`, elements: [] }]
    const ph = await makeHarness({ pages })
    const doc = makeFetchDoc('wf_plain_fail', [{ id: 's2', type: 'assert', expect: { textVisible: 'Nope' } }])
    await ph.activate(doc)
    await saveSchedule('wf_plain_fail', { version: 1 })

    await ph.host.runOnDemand('wf_plain_fail')
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.pauseSchedule).toBeUndefined()
    expect((await loadSchedules())['wf_plain_fail']).toEqual({ version: 1 })
    expect(await loadDeviceNotices()).toHaveLength(0)
  })

  test('the pause helper no-ops for an unscheduled or already-paused workflow', async () => {
    expect(await pauseWorkflowScheduleNow('wf_never', h.alarms, h.clock.now())).toBe(false)
    await saveSchedule('wf_already', { version: 1, paused: true })
    expect(await pauseWorkflowScheduleNow('wf_already', h.alarms, h.clock.now())).toBe(false)
    expect((await loadSchedules())['wf_already']).toEqual({ version: 1, paused: true })
    expect(await loadDeviceNotices()).toHaveLength(0)
  })

  test('resume flips the store flag and moves enabledAt (the scheduler owns the alarms)', async () => {
    await saveSchedule('wf_resumable', { version: 2, enabledAt: '2026-11-01T00:00:00.000Z', paused: true })
    expect(await setSchedulePaused('wf_resumable', false, { enabledAt: '2026-11-25T08:00:00.000Z' })).toBe(true)
    expect((await loadSchedules())['wf_resumable']).toEqual({ version: 2, enabledAt: '2026-11-25T08:00:00.000Z' })
  })
})

/* ------------------------------------------------------------------ */
/* add-ratings-and-autonomy (tasks 3.3): TEST-CASE gate replays        */
/* ------------------------------------------------------------------ */

import { STORAGE_KEYS, addSucceededKey, importWorkflow, loadAutonomyEvents, loadAutonomyStates, loadCaseReplayResult, loadTestCasesFor, recordStoredAttachment, saveTestCase, setActiveVersion } from '../lib/stores'
import type { QueueEntry, TestCaseRecord } from '../lib/stores'

const CASE_WF = 'wf_case'

/** A failed-run test case captured from version 1 of CASE_WF (task 3.2 shape). */
function makeGateCase(overrides: Partial<TestCaseRecord> = {}): TestCaseRecord {
  return {
    id: 'run-old:failed-run',
    workflowId: CASE_WF,
    runId: 'run-old',
    version: 1,
    createdAt: '2026-11-01T00:00:00.000Z',
    dueTimeIso: null,
    origin: 'failed-run',
    problem: 'Run run-old failed: the page changed',
    inputs: {},
    outcome: { status: 'failed-and-notified' },
    expect: { mustSucceed: true },
    active: true,
    ...overrides,
  }
}

/** A stored version-2 candidate: a different step id than v1's 's1', so the log proves which doc ran. */
function makeCaseVersion2Doc(overrides: Record<string, unknown> = {}): WorkflowDocument {
  return makeDoc({
    id: CASE_WF,
    schema: '1.0',
    version: 2,
    name: 'Case v2',
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: {},
    steps: [
      {
        id: 'v2nav',
        type: 'navigate',
        url: `https://${portalDomain()}/statements`,
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
    ],
    ...overrides,
  })
}

/** A queue entry marked as the test-case gate replay of `doc.version`. */
function caseReplayEntry(doc: WorkflowDocument, caseId: string, runId: string, overrides: Partial<QueueEntry> = {}): QueueEntry {
  return {
    ...h.entryFor(doc, runId),
    replay: true as const,
    caseReplay: { caseId, version: doc.version },
    ...overrides,
  }
}

describe('test-case gate replays (add-ratings-and-autonomy task 3.3)', () => {
  test('the run document is the WORKFLOW STORE\'s pinned version — not a recording, not the active version', async () => {
    // Active version stays 1; the gate replays the pinned 2. The host has NO
    // recordings dep at all — a recording-store lookup would refuse the run.
    await h.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(makeCaseVersion2Doc())
    await setActiveVersion(CASE_WF, 1)
    await saveTestCase(makeGateCase())

    await h.host.enqueue(caseReplayEntry(makeCaseVersion2Doc(), 'run-old:failed-run', 'run-gate-1'))

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('succeeded')
    expect(record?.state.log.map((step) => step.stepId)).toEqual(['v2nav']) // version 2's doc ran, not v1's 's1'
    expect(record?.state.replay).toBe(true) // the diagnostic flag rode the state
    expect(record?.state.caseReplay).toEqual({ caseId: 'run-old:failed-run', version: 2 }) // the marker rode history
    // The verdict is cached under the RIGHT (version, case) pair — and no
    // other version got a verdict (the cache is per version).
    expect((await loadCaseReplayResult(2, 'run-old:failed-run'))?.status).toBe('pass')
    expect(await loadCaseReplayResult(1, 'run-old:failed-run')).toBeUndefined()
  })

  test('a missing version doc refuses the case replay pre-start with its own code', async () => {
    await h.activate(makeFetchDoc(CASE_WF))
    await saveTestCase(makeGateCase({ id: 'c1' }))

    const entry = caseReplayEntry(makeFetchDoc(CASE_WF), 'c1', 'run-gate-9', { version: 9, caseReplay: { caseId: 'c1', version: 9 } })
    await h.host.enqueue(entry)

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.failure?.code).toBe('CASE_REPLAY_VERSION_DOC_MISSING')
    expect(record?.state.failure?.message).toContain('version 9')
    expect(await loadRunQueue()).toHaveLength(0) // rejected entries dequeue; the next entry tries
    // No verdict was cached: the hook only runs for STARTED runs, so the
    // case honestly reads as pending (never as answered) in the gate.
    expect(await loadCaseReplayResult(9, 'c1')).toBeUndefined()
    // The rejected replay is DIAGNOSTIC: it carries the markers, so it sends
    // no failure notice, feeds no autonomy demotion and captures no case.
    expect(record?.state.replay).toBe(true)
    expect(record?.state.caseReplay).toEqual({ caseId: 'c1', version: 9 })
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry).filter((entry) => entry.runId === 'run-gate-9')
    expect(outbox.at(-1)).toMatchObject({ noticeWanted: false })
  })

  test('a write-workflow version refuses the case-replay gate — read-only by design', async () => {
    // importWorkflow trusts its caller: this is the (future, phase-5) shape
    // the current validator refuses, stored so the gate can refuse it
    // HONESTLY instead of running it.
    const writeDoc = {
      id: CASE_WF,
      schema: '1.0',
      version: 2,
      name: 'Writes',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: true },
      inputs: {},
      steps: [
        { id: 'v2nav', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      ],
    } as unknown as WorkflowDocument
    await h.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(writeDoc)
    await saveTestCase(makeGateCase())

    await h.host.enqueue(caseReplayEntry(writeDoc, 'run-old:failed-run', 'run-gate-w'))

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.failure?.code).toBe('CASE_REPLAY_WRITES_DOC')
    expect(record?.state.failure?.message).toContain('write access')
    expect(h.adapter.openedUrls).toEqual([]) // nothing ran
    expect(await loadCaseReplayResult(2, 'run-old:failed-run')).toBeUndefined()
  })

  test('the terminal hook caches a FAIL verdict naming the failing step — and replays never capture a case', async () => {
    // An empty portal page: the navigate never sees 'Statements' → the
    // gate replay fails → the case fails.
    const fh = await makeHarness({ pages: [{ urlPrefix: `https://${portalDomain()}/`, elements: [] }] })
    const doc = makeFetchDoc(CASE_WF)
    await fh.activate(doc)
    await saveTestCase(makeGateCase())

    await fh.host.enqueue(caseReplayEntry(doc, 'run-old:failed-run', 'run-gate-f'))

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    const cached = await loadCaseReplayResult(1, 'run-old:failed-run')
    expect(cached?.status).toBe('fail')
    expect(cached?.detail).toContain('"s1"') // the failing step is named
    // Replays never capture (decision 6): the failed diagnostic run did not
    // add a case — the store still holds exactly the original one.
    expect(await loadTestCasesFor(CASE_WF)).toHaveLength(1)
  })

  test('a gate replay whose TARGET locator misses ends failed-and-notified — never the repair wait (regression-1 fix)', async () => {
    // The navigate succeeds; the assert's target matches nothing — a
    // page-changed-classified miss (add-repair-flow task 1.2 would WAIT as
    // ask-human/page-changed, pending the verdict forever). The diagnostic
    // replay must take the OLD failed-and-notified path so the verdict lands
    // and the approval screen's Approve button unlocks/blocks honestly.
    const doc = makeDoc({
      id: CASE_WF,
      schema: '1.0',
      version: 2,
      name: 'Case v2 miss',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: {},
      steps: [
        {
          id: 'v2nav',
          type: 'navigate',
          url: `https://${portalDomain()}/statements`,
          expect: { textVisible: 'Statements' },
          onFail: 'stop',
        },
        { id: 'v2miss', type: 'assert', target: { locators: ['css=.row-gone'] }, expect: { elementPresent: 'css=.row-gone', timeoutMs: 5000 } },
      ],
    })
    await h.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(doc)
    await setActiveVersion(CASE_WF, 1)
    await saveTestCase(makeGateCase())

    await h.host.enqueue(caseReplayEntry(doc, 'run-old:failed-run', 'run-gate-miss'))
    // Step 1 (the navigate) finished inside startRun; drive the miss step.
    await h.host.advanceActive({ type: 'step-completed' })

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.waiting).toBeUndefined()
    expect(record?.state.failure?.code).toBe('LOCATOR_MISS')
    expect(record?.state.failure?.stepId).toBe('v2miss')
    expect(record?.state.failure?.pageChanged).toBeUndefined()
    // The verdict LANDED (the point of the fix): the case caches FAIL.
    const cached = await loadCaseReplayResult(2, 'run-old:failed-run')
    expect(cached?.status).toBe('fail')
    expect(cached?.detail).toContain('"v2miss"')
  })

  test('a SELF-TEST run whose target locator misses fails-and-notifies too (regression-1 fix)', async () => {
    // The selfTest marker takes the same diagnostic predicate as replays:
    // the drafting self-test must produce its honest failing report, not
    // park in the repair wait.
    const doc = makeDoc({
      id: 'wf_selftest_miss',
      schema: '1.0',
      version: 1,
      name: 'Self-test miss',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: {},
      steps: [
        {
          id: 's1',
          type: 'navigate',
          url: `https://${portalDomain()}/statements`,
          expect: { textVisible: 'Statements' },
          onFail: 'stop',
        },
        { id: 's2miss', type: 'assert', target: { locators: ['css=.row-gone'] }, expect: { elementPresent: 'css=.row-gone', timeoutMs: 5000 } },
      ],
    })
    await h.activate(doc)

    await h.host.enqueue({ ...h.entryFor(doc, 'run-st-miss'), selfTest: { version: 1 } })
    // Step 1 (the navigate) finished inside startRun; drive the miss step.
    await h.host.advanceActive({ type: 'step-completed' })

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.waiting).toBeUndefined()
    expect(record?.state.failure?.code).toBe('LOCATOR_MISS')
    expect(record?.state.failure?.pageChanged).toBeUndefined()
    expect(record?.state.selfTest).toEqual({ version: 1 })
  })

  test('an ordinary (non-diagnostic) run with the same miss still WAITS page-changed — the fix changed diagnostics only', async () => {
    const doc = makeDoc({
      id: 'wf_ordinary_miss',
      schema: '1.0',
      version: 1,
      name: 'Ordinary miss',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: {},
      steps: [
        {
          id: 's1',
          type: 'navigate',
          url: `https://${portalDomain()}/statements`,
          expect: { textVisible: 'Statements' },
          onFail: 'stop',
        },
        { id: 's2miss', type: 'assert', target: { locators: ['css=.row-gone'] }, expect: { elementPresent: 'css=.row-gone', timeoutMs: 5000 } },
      ],
    })
    await h.activate(doc)

    await h.host.enqueue(h.entryFor(doc, 'run-ordinary-miss'))
    // Step 1 (the navigate) finished inside startRun; drive the miss step.
    await h.host.advanceActive({ type: 'step-completed' })

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('ask-human')
    expect(record?.state.waiting?.reason).toBe('page-changed')
    expect(record?.state.failure?.pageChanged).toBe('not-found')
  })

  test('an existing succeeded key does not skip the gate replay (diagnostics bypass the duplicate gate)', async () => {
    const doc = makeDoc({
      id: CASE_WF,
      schema: '1.0',
      version: 2,
      name: 'Idem v2',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: { month: { type: 'month', default: 'previous_month' } },
      idempotencyKey: 'fetch-{{month}}',
      steps: [
        { id: 'v2nav', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      ],
    })
    await h.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(doc)
    await addSucceededKey('fetch-2024-01') // an earlier REAL run of the same key succeeded
    await saveTestCase(makeGateCase({ inputs: { month: '2024-01' } })) // the case replays the SAME month

    await h.host.enqueue(caseReplayEntry(doc, 'run-old:failed-run', 'run-gate-k', { resolvedInputs: { month: '2024-01' } }))

    // The replay EXECUTED (succeeded) instead of being refused
    // skipped-duplicate — an ordinary run with this key would have been.
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('succeeded')
    expect(record?.state.resolvedInputs).toEqual({ month: '2024-01' }) // the case's stored inputs, verbatim
    expect((await loadCaseReplayResult(2, 'run-old:failed-run'))?.status).toBe('pass')
  })

  test('PROOF of the three nevers: no notice, no autonomy write, no idempotency write', async () => {
    const doc = makeDoc({
      id: CASE_WF,
      schema: '1.0',
      version: 2,
      name: 'Idem v2',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: { month: { type: 'month', default: 'previous_month' } },
      idempotencyKey: 'fetch-{{month}}',
      steps: [
        { id: 'v2nav', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      ],
    })
    await h.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(doc)
    await addSucceededKey('fetch-2024-01') // the store is NON-empty: a replay write would be visible
    await saveTestCase(makeGateCase({ inputs: { month: '2025-03' } }))
    // Pre-seed the autonomy store: the workflow sits at level 3 (quiet) with
    // a five-run streak and exactly one history event.
    await h.driver.set(STORAGE_KEYS.autonomy, {
      states: { [CASE_WF]: { level: 3, cleanStreak: 5, since: '2026-11-01T00:00:00.000Z', reason: '5 clean runs' } },
      events: { [CASE_WF]: [{ at: '2026-11-01T00:00:00.000Z', kind: 'promote', from: 2, to: 3, reason: '5 clean runs' }] },
    })
    const keysBefore = await loadSucceededKeys()

    await h.host.enqueue(caseReplayEntry(doc, 'run-old:failed-run', 'run-gate-n', { resolvedInputs: { month: '2025-03' } }))

    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('succeeded')
    expect(record?.state.replay).toBe(true)
    expect(record?.state.caseReplay).toEqual({ caseId: 'run-old:failed-run', version: 2 })
    // 1. NO NOTICE: the outbox entry carries noticeWanted=false (the
    //    existing replay-flag path — asserted here for case replays).
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.noticeWanted).toBe(false)
    // 2. NO AUTONOMY WRITE: the level, streak and history are untouched —
    //    a successful replay counted no clean run, recorded no event.
    expect(await loadAutonomyStates()).toMatchObject({ [CASE_WF]: { level: 3, cleanStreak: 5 } })
    expect(await loadAutonomyEvents()).toMatchObject({ [CASE_WF]: [{ kind: 'promote' }] })
    // 3. NO IDEMPOTENCY WRITE: the succeeded-keys store still holds exactly
    //    what it held — the replay's own key ('fetch-2025-03') was never
    //    recorded, though the version doc declares one.
    expect(await loadSucceededKeys()).toEqual(keysBefore)
    // The verdict itself was cached pass.
    expect((await loadCaseReplayResult(2, 'run-old:failed-run'))?.status).toBe('pass')
  })

  test('file facts come from the run\'s kept attachment refs: a fingerprint reproduction fails the case', async () => {
    // Two steps so the run is still ACTIVE after start: the ref is recorded
    // mid-run, exactly where the download hooks would put it.
    const doc = makeCaseVersion2Doc({
      steps: [
        { id: 'v2nav', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
        { id: 'v2assert', type: 'assert', expect: { textVisible: 'Statements' } },
      ],
    })
    await h.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(doc)
    await saveTestCase(
      makeGateCase({
        id: 'c-file',
        origin: 'needs-fix',
        problem: 'the wrong file',
        expect: {
          mustSucceed: true,
          mustNotReproduce: [{ kind: 'file-fingerprint', stepId: 'dl', filename: 'statement.pdf', sizeBytes: 1234 }],
        },
      }),
    )

    await h.host.enqueue(caseReplayEntry(doc, 'c-file', 'run-gate-file'))
    expect((await loadActiveRun())?.status).toBe('running') // step 0 executed
    // The replay "saved" the flagged file again (same name, same size — the
    // honest fingerprint; the kept refs carry no SHA-256).
    await recordStoredAttachment({ runId: 'run-gate-file', stepId: 'dl', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1234 })
    await h.host.advanceActive({ type: 'step-completed' })

    const cached = await loadCaseReplayResult(2, 'c-file')
    expect(cached?.status).toBe('fail') // succeeded AND reproduced → fail
    expect(cached?.detail).toContain('statement.pdf')
    expect(cached?.detail).toContain('1234')
  })

  test('a saved file that does NOT match the fingerprint leaves the case passing', async () => {
    const doc = makeCaseVersion2Doc({
      steps: [
        { id: 'v2nav', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
        { id: 'v2assert', type: 'assert', expect: { textVisible: 'Statements' } },
      ],
    })
    await h.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(doc)
    await saveTestCase(
      makeGateCase({
        id: 'c-ok',
        origin: 'needs-fix',
        problem: 'the wrong file',
        expect: {
          mustSucceed: true,
          mustNotReproduce: [{ kind: 'file-fingerprint', stepId: 'dl', filename: 'statement.pdf', sizeBytes: 1234 }],
        },
      }),
    )

    await h.host.enqueue(caseReplayEntry(doc, 'c-ok', 'run-gate-ok'))
    await recordStoredAttachment({ runId: 'run-gate-ok', stepId: 'dl', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 999 })
    await h.host.advanceActive({ type: 'step-completed' })

    const cached = await loadCaseReplayResult(2, 'c-ok')
    expect(cached?.status).toBe('pass') // the new version saved something DIFFERENT: not reproduced
  })

  test('a waiting case replay keeps its markers and resumes on the pinned version doc', async () => {
    const doc = makeCaseVersion2Doc({
      steps: [
        {
          id: 'v2nav',
          type: 'navigate',
          url: `https://${portalDomain()}/statements`,
          expect: { textVisible: 'Statements' },
          onFail: 'request_sign_in',
        },
      ],
    })
    // A signed-out portal: the navigate asks for sign-in instead of passing.
    const sh = await makeHarness({ pages: [{ urlPrefix: `https://${portalDomain()}/`, elements: [], signInSignal: true }] })
    await sh.activate(makeFetchDoc(CASE_WF))
    await importWorkflow(doc)
    await saveTestCase(makeGateCase())

    await sh.host.enqueue(caseReplayEntry(doc, 'run-old:failed-run', 'run-gate-wait'))

    const waiting = await loadWaitingRuns()
    expect(waiting).toHaveLength(1)
    expect(waiting[0]?.status).toBe('sign-in-requested')
    expect(waiting[0]?.replay).toBe(true) // the diagnostic flag rode the wait
    expect(waiting[0]?.caseReplay).toEqual({ caseId: 'run-old:failed-run', version: 2 })
    // The user signs in: the page now shows the expected text.
    sh.adapter.pages[0]?.elements?.push({ text: 'Statements' })
    // Resume: the doc must come from the WORKFLOW store's version 2 — there
    // is no recording for this workflow, so a recording-store lookup would
    // fail the run instead of resuming it.
    expect(await sh.host.resumeWaiting('run-gate-wait')).toBe(true)
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('succeeded')
    // The machine's log keeps BOTH attempts honestly: the sign-in-failed
    // first pass and the resumed pass — same pinned-version step.
    expect(record?.state.log.map((step) => step.stepId)).toEqual(['v2nav', 'v2nav'])
    expect((await loadCaseReplayResult(2, 'run-old:failed-run'))?.status).toBe('pass')
  })
})

describe('planned pauses of a repeat (add-nested-repeats-pauses-and-live-rows 5.1)', () => {
  async function runWithPause(until: Date, runId = 'run-P'): Promise<string> {
    const doc = makeFetchDoc(`wf_${runId}`, [assertStep()])
    await h.activate(doc)
    await h.host.enqueue(h.entryFor(doc, runId))
    const active = await loadActiveRun()
    expect(active?.runId).toBe(runId)
    const { setActiveRun } = await import('../lib/stores')
    await setActiveRun({ ...(active as NonNullable<typeof active>), pause: { key: 'item:1:1', until: until.toISOString(), seconds: 3600 } })
    return runId
  }

  test('a pause that survives a restart: no step alarm, a pause alarm, and the pause end arms the step', async () => {
    const runId = await runWithPause(new Date(Date.now() + 3_600_000))
    await h.alarms.clear(`step:${runId}:s2`)
    await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)

    expect(await h.host.recoverRuns()).toBe(1)
    expect(h.alarms.when(runId, 's2')).toBeUndefined()
    expect(h.alarms.created.get(`pause:${runId}`)?.when).toBeGreaterThan(Date.now() + 3_000_000)
    expect((await loadActiveRun())?.runId).toBe(runId) // not interrupted, not restarted

    await h.host.handleAlarm(`pause:${runId}`)
    expect(h.alarms.when(runId, 's2')).toBeDefined()
    expect(h.alarms.created.has(`pause:${runId}`)).toBe(false)
  })

  test('"Go on now" ends only the pause that runs, and says so when none runs', async () => {
    expect(await h.host.goOnNow()).toBe(false)
    const runId = await runWithPause(new Date(Date.now() + 3_600_000), 'run-G')
    await h.alarms.clear(`step:${runId}:s2`)
    await h.host.automation.openTab(`https://${portalDomain()}/statements`, runId)
    await h.host.recoverRuns()
    expect(h.alarms.when(runId, 's2')).toBeUndefined()
    expect(await h.host.goOnNow()).toBe(true)
    expect(h.alarms.when(runId, 's2')).toBeDefined()
  })
})
