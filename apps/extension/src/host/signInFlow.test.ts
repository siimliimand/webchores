/**
 * Sign-in flow tests (tasks 6.4): the late-window expiry, the resume chain
 * for a resolved site (oldest first, one after the other), the re-wait
 * self-correction WITHOUT a second email, the page-ready observation path
 * and the expiry re-arm on worker restart.
 *
 * Same harness as the runner tests: REAL stores over MemoryDriver, REAL
 * machine over FakePageAdapter, FakeAlarms/FakeWindowsTabs/FakeBadge.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import {
  enqueueRun,
  loadActiveRun,
  loadResultOutbox,
  loadRunHistory,
  loadSignInRequests,
  loadSignInResolvedSites,
  loadWaitingRuns,
} from '../lib/stores'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { makeDoc, makeHarness, makeSignInDoc, portalDomain, type HostHarness } from './fakes'
import { makeQueueEntry } from './queue'
import { newRunId } from './ids'
import { signInExpireAlarmName } from './signIn'

let wh: HostHarness
const portal = portalDomain()
const STATEMENTS = `https://${portal}/statements`

/** The signed-out portal: no expected text anywhere, but a sign-in form. */
function signedOutPages() {
  return [
    { urlPrefix: STATEMENTS, elements: [] as Array<Record<string, unknown>>, signInSignal: true },
    { urlPrefix: `https://${portal}/dashboard`, elements: [{ text: 'Dashboard' }] },
    { urlPrefix: `https://${portal}/`, elements: [] },
  ]
}

/** A two-step variant so a resumed run STAYS ACTIVE until one step-completed. */
function makeTwoStepSignInDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Sign-in ${id}`,
    kind: 'fetch',
    permissions: { domains: [portal], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: STATEMENTS, expect: { textVisible: 'Statements' }, onFail: 'request_sign_in' },
      { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } },
    ],
  })
}

/** Enqueue one on-demand run of `doc` (explicit run id, controlled start). */
async function enqueueOnDemand(doc: WorkflowDocument, runId: string): Promise<void> {
  await wh.activate(doc)
  await enqueueRun(
    makeQueueEntry({
      runId,
      workflowId: doc.id,
      version: doc.version,
      occurrence: null,
      trigger: 'on-demand',
      resolvedInputs: {},
      now: wh.clock.now(),
    }),
  )
  await wh.host.maybeStartNext('enqueued')
}

async function signInEmails() {
  return (await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')
}

beforeEach(async () => {
  wh = await makeHarness({ pages: signedOutPages() })
})

describe('the late-window expiry (task 6.4)', () => {
  test('a sign-in wait arms signin-expire at the occurrence window end; firing it ends expired-missed, closes the tab, closes the request', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_expire'), 'run-exp')
    const tabId = await wh.host.automation.openTab(STATEMENTS, 'run-exp')

    // On-demand run: the due instant is the enqueue moment (decision 7).
    // No occurrence exists, so the expiry uses the LEGACY static fallback
    // (`lateWindowMs`, 2 days — task 2.1 keeps it for occurrence-less runs);
    // occurrence-bearing runs use the contractual `lateWindowEnd`.
    expect(wh.alarms.created.get(signInExpireAlarmName('run-exp'))?.when).toBe(Date.parse('2026-11-27T08:00:00.000Z'))

    // Past the window end: the run is still waiting → expired-missed.
    wh.clock.set('2026-11-27T08:00:00.000Z')
    await wh.host.handleSignInExpiry('run-exp')

    expect(await loadWaitingRuns()).toHaveLength(0)
    const recorded = (await loadRunHistory()).filter((record) => record.runId === 'run-exp').at(-1)?.state
    expect(recorded?.status).toBe('expired-missed')
    expect(recorded?.waiting).toBeUndefined()
    const outbox = (await loadResultOutbox()).filter((entry) => entry.kind !== 'sign-in-email')
    expect(outbox.some((entry) => entry.runId === 'run-exp' && entry.summary.status === 'expired-missed')).toBe(true)
    // The tab is closed AND forgotten (registry honest).
    expect(wh.browser.tabs.has(tabId)).toBe(false)
    expect(await wh.host.automation.tabAlive('run-exp')).toBe(false)
    // The run-sourced request had no joined runs left → closed; badge idle.
    expect(await loadSignInRequests()).toHaveLength(0)
    expect(wh.badge.current.text).toBeNull()
    // The fired alarm is cleared.
    expect(wh.alarms.created.has(signInExpireAlarmName('run-exp'))).toBe(false)
  })

  test('a scheduled run expires at its occurrence due time + the trigger window', async () => {
    // Daily 08:00 UTC, late window 6 HOURS (decision-log 002: hours XOR days).
    const doc = makeDoc({
      id: 'wf_sched_expire',
      schema: '1.0',
      version: 1,
      name: 'Scheduled sign-in',
      kind: 'fetch',
      trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', lateRunHours: 6 },
      permissions: { domains: [portal], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: STATEMENTS, expect: { textVisible: 'Statements' }, onFail: 'request_sign_in' },
      ],
    })
    await wh.activate(doc)
    await enqueueRun(
      makeQueueEntry({
        runId: 'run-sched',
        workflowId: doc.id,
        version: doc.version,
        occurrence: { id: `${doc.id}@2026-11-25T08:00:00.000Z`, dueTimeIso: '2026-11-25T08:00:00.000Z' },
        trigger: 'scheduled',
        resolvedInputs: {},
        now: wh.clock.now(),
      }),
    )
    await wh.host.maybeStartNext('enqueued')
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-sched'])

    // due (08:00Z) + 6h = 14:00Z.
    expect(wh.alarms.created.get(signInExpireAlarmName('run-sched'))?.when).toBe(Date.parse('2026-11-25T14:00:00.000Z'))

    wh.clock.set('2026-11-25T14:00:00.000Z')
    await wh.host.handleSignInExpiry('run-sched')
    const recorded = (await loadRunHistory()).filter((record) => record.runId === 'run-sched').at(-1)?.state
    expect(recorded?.status).toBe('expired-missed')
    expect(recorded?.occurrence?.id).toBe(`${doc.id}@2026-11-25T08:00:00.000Z`) // occurrence identity kept
  })

  test('a scheduled run with NO declared window expires at the contractual default (due + gap to next occurrence, task 2.1)', async () => {
    // Daily 08:00 UTC, NO lateRunDays/lateRunHours: the occurrence-based
    // `lateWindowEnd` (design decision 7 of add-offline-aware-scheduling)
    // gives the gap to the NEXT occurrence — 1 day — instead of the legacy
    // static 2 days.
    const doc = makeDoc({
      id: 'wf_default_window',
      schema: '1.0',
      version: 1,
      name: 'Default window sign-in',
      kind: 'fetch',
      trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', catchUp: 'each' },
      permissions: { domains: [portal], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: STATEMENTS, expect: { textVisible: 'Statements' }, onFail: 'request_sign_in' },
      ],
    })
    await wh.activate(doc)
    await enqueueRun(
      makeQueueEntry({
        runId: 'run-default',
        workflowId: doc.id,
        version: doc.version,
        occurrence: { id: `${doc.id}@2026-11-25T08:00:00.000Z`, dueTimeIso: '2026-11-25T08:00:00.000Z' },
        trigger: 'scheduled',
        resolvedInputs: {},
        now: wh.clock.now(),
      }),
    )
    await wh.host.maybeStartNext('enqueued')
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-default'])

    // due + 1 day (the next occurrence's gap) — NOT the legacy due + 2 days.
    expect(wh.alarms.created.get(signInExpireAlarmName('run-default'))?.when).toBe(Date.parse('2026-11-26T08:00:00.000Z'))
  })

  test('a stale expiry alarm (resumed run, unknown run) is a no-op', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_stale'), 'run-stale')
    // The user signed in during the wait: the resume succeeds, alarm cleared.
    wh.pages[0]?.elements?.push({ text: 'Statements' })
    expect(await wh.host.resumeWaiting('run-stale')).toBe(true)
    expect(wh.alarms.created.has(signInExpireAlarmName('run-stale'))).toBe(false)

    const historyLength = (await loadRunHistory()).length
    await wh.host.handleSignInExpiry('run-stale') // resumed + terminal: stale
    await wh.host.handleSignInExpiry('run-unknown') // never existed
    expect(await loadRunHistory()).toHaveLength(historyLength)
    expect(await loadWaitingRuns()).toHaveLength(0)
  })

  test('a worker restart RE-ARMS the expiry alarms from the persisted waiting runs', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_rearm'), 'run-rearm')
    const armedAt = wh.alarms.created.get(signInExpireAlarmName('run-rearm'))?.when

    // Extension update: alarms wiped, storage + browser persist.
    const revived = await makeHarness({ pages: wh.pages, storage: wh.driver, browser: wh.browser })
    await revived.host.recoverRuns()

    expect(revived.alarms.created.get(signInExpireAlarmName('run-rearm'))?.when).toBe(armedAt)
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-rearm']) // still waiting
  })
})

describe('observation + the resume chain (task 6.4)', () => {
  test('a page-ready INSIDE the workflow sites resolves the request and resumes the joined runs, oldest first, ONE AFTER THE OTHER', async () => {
    const idA = newRunId(wh.clock.now())
    const idB = newRunId(wh.clock.now())
    await enqueueOnDemand(makeTwoStepSignInDoc('wf_chain_a'), idA)
    expect((await loadWaitingRuns()).map((r) => r.runId)).toEqual([idA]) // A waits

    await enqueueOnDemand(makeSignInDoc('wf_chain_b'), idB)
    expect((await loadWaitingRuns()).map((r) => r.runId)).toEqual([idA, idB]) // B joined the wait
    expect((await loadSignInRequests())[0]?.joinedRunIds).toEqual([idA, idB])

    // The user signs in: both runs' tabs land back inside the workflow's
    // sites. The observation fires through A's tab.
    wh.pages[0]?.elements?.push({ text: 'Statements' })
    const tabA = await wh.host.automation.openTab(STATEMENTS, idA)
    await wh.host.handlePageReady(tabA, STATEMENTS)

    // A resumed first; its two-step doc keeps the slot ACTIVE until the
    // step-completed event — B is still waiting (one after the other).
    expect((await loadActiveRun())?.runId).toBe(idA)
    expect((await loadWaitingRuns()).map((r) => r.runId)).toEqual([idB])

    await wh.host.advanceActive({ type: 'step-completed' }) // A finishes → B resumes
    expect(await loadWaitingRuns()).toHaveLength(0)
    expect(await loadActiveRun()).toBeNull()

    const statuses = (await loadRunHistory())
      .filter((record) => record.runId === idA || record.runId === idB)
      .map((record) => record.state.status)
    expect(statuses.filter((status) => status === 'succeeded')).toHaveLength(2)
    // The request resolved; the resolved-site tail was consumed.
    expect(await loadSignInRequests()).toHaveLength(0)
    expect(await loadSignInResolvedSites()).toEqual([])
    // Exactly ONE email covered both runs (the join never emails).
    expect(await signInEmails()).toHaveLength(1)
  })

  test('an off-site page-ready (SSO provider) is not an observation', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_sso'), 'run-sso')
    const tabId = await wh.host.automation.openTab(STATEMENTS, 'run-sso')

    await wh.host.handlePageReady(tabId, 'https://login.provider.example/signin')

    expect(await loadSignInRequests()).toHaveLength(1) // untouched
    expect(await loadSignInResolvedSites()).toEqual([])
    expect((await loadWaitingRuns()).map((r) => r.runId)).toEqual(['run-sso'])
  })

  test('a resumed run that finds itself STILL signed out re-raises/joins WITHOUT a second email', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_rewait'), 'run-rewait')
    expect(await signInEmails()).toHaveLength(1) // the first wait emailed

    // The user wanders the signed-out portal: a page INSIDE the sites (the
    // dashboard) announces itself — observed, request resolved, resume. The
    // resume re-executes synchronously inside handlePageReady, so by the time
    // it returns the run has already been through the whole cycle below.
    const tabId = await wh.host.automation.openTab(`https://${portal}/dashboard`, 'run-rewait')
    await wh.host.handlePageReady(tabId, `https://${portal}/dashboard`)

    // The run's own page (/statements) is still the sign-in form: the resumed
    // run failed its check again and waited AGAIN.
    expect((await loadWaitingRuns()).map((r) => r.runId)).toEqual(['run-rewait'])
    const requests = await loadSignInRequests()
    expect(requests).toHaveLength(1) // re-raised after the observation resolved the first
    expect(requests[0]?.joinedRunIds).toEqual(['run-rewait'])
    // NO second email — the re-raise after a resume is silent.
    expect(await signInEmails()).toHaveLength(1)
    // The re-wait re-armed the expiry.
    expect(wh.alarms.created.get(signInExpireAlarmName('run-rewait'))).toBeDefined()

    // The user signs in FOR REAL now (the portal lands on /statements): the
    // NEW resolution lifts the wave guard and the run resumes — and SUCCEEDS.
    wh.pages[0]?.elements?.push({ text: 'Statements' })
    await wh.host.handlePageReady(tabId, STATEMENTS)
    expect(await loadWaitingRuns()).toHaveLength(0)
    const finalRecord = (await loadRunHistory()).filter((record) => record.runId === 'run-rewait').at(-1)?.state
    expect(finalRecord?.status).toBe('succeeded')
    expect(await loadSignInRequests()).toHaveLength(0) // resolved by the observation
  })

  test('a resume → re-wait across a SERVICE-WORKER RESTART still costs no second email (task 9.13/B1: the persisted resumedOnce flag)', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_rewait_rs'), 'run-rewait-rs')
    expect(await signInEmails()).toHaveLength(1) // the first wait emailed

    // Resume #1 (original host): the dashboard page-ready observes the site,
    // the resume re-executes, the run is STILL signed out → re-wait, silent.
    const tabId = await wh.host.automation.openTab(`https://${portal}/dashboard`, 'run-rewait-rs')
    await wh.host.handlePageReady(tabId, `https://${portal}/dashboard`)
    expect(await signInEmails()).toHaveLength(1)
    // The flag is ON the persisted waiting entry now.
    expect((await loadWaitingRuns())[0]?.resumedOnce).toBe(true)

    // --- simulated worker death: a brand-new Host over the SAME storage ---
    const revived = await makeHarness({ pages: wh.pages, storage: wh.driver, browser: wh.browser })
    expect((await loadWaitingRuns())[0]?.resumedOnce).toBe(true) // survives the restart

    // Resume #2 in the REVIVED host (its in-memory bookkeeping is empty —
    // the old in-memory-Set behaviour would email again here): the persisted
    // flag keeps the re-raise silent. Still exactly one email.
    await revived.host.handlePageReady(tabId, `https://${portal}/dashboard`)
    expect((await loadWaitingRuns()).map((r) => r.runId)).toEqual(['run-rewait-rs'])
    expect(await signInEmails()).toHaveLength(1)
  })

  test('the active run tab and unknown tabs are not observations', async () => {
    const runner = makeDoc({
      id: 'wf_runner',
      schema: '1.0',
      version: 1,
      name: 'Runner',
      kind: 'fetch',
      permissions: { domains: [portal], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: `https://${portal}/dashboard`, expect: { textVisible: 'Dashboard' }, onFail: 'stop' },
        { id: 's2', type: 'assert', expect: { textVisible: 'Dashboard' } },
      ],
    })
    await enqueueOnDemand(runner, 'run-active')
    const activeTab = await wh.host.automation.openTab(`https://${portal}/dashboard`, 'run-active')

    // The ACTIVE run's own page-ready resolves nothing.
    await wh.host.handlePageReady(activeTab, `https://${portal}/dashboard`)
    expect(await loadSignInRequests()).toHaveLength(0)
    expect(await loadSignInResolvedSites()).toEqual([])

    // A tab the registry does not know: no-op.
    await wh.host.handlePageReady(999999, STATEMENTS)
    expect(await loadSignInResolvedSites()).toEqual([])
  })
})
