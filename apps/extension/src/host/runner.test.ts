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
    inputs: { month: { type: 'month', default: '2026-11' } },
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
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-11'])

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
    const harness = await makeHarness({ grantedOrigins: [`*://*.${portalDomain()}/*`] })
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
    const harness = await makeHarness({ grantedOrigins: [`*://*.${portalDomain()}/*`], grantedPermissions: [] })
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
    expect(await loadSucceededKeys()).toEqual(['fetch-2026-11'])

    const second = await h.host.runOnDemand('wf_idem')
    expect(second.ok).toBe(true) // accepted into the queue, skipped there
    expect(h.adapter.openedUrls).toHaveLength(1) // no second execution

    expect((await loadRunHistory()).at(-1)?.state.status).toBe('skipped-duplicate')
    expect((await loadResultOutbox()).filter(isRunResultOutboxEntry).at(-1)?.summary.status).toBe('skipped-duplicate')
    expect(await loadActiveRun()).toBeNull()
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
    expect(wh.badge.current.title).toBe('Browser Workflow Automation')
    const badge = (await wh.host.buildStatusSnapshot()).badge
    expect(badge.text).toBeNull()
    expect(badge.color).toBeNull()
    expect(badge.title).toBeNull()
  })
})
