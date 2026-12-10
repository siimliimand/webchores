/**
 * Sign-in flow tests (tasks 6.4): the late-window expiry, the resume chain
 * for a resolved site (oldest first, one after the other), the re-wait
 * self-correction WITHOUT a second email, the page-ready observation path
 * and the expiry re-arm on worker restart.
 *
 * Expiry semantics (task 4.2 of fix-offline-and-recorder-review): an
 * OCCURRENCE-BEARING (scheduled) wait expires at its window end; an
 * on-demand wait has no occurrence and no window, so it arms no expiry and
 * is still waiting no matter how much time passes — it ends only when the
 * user signs in or stops it.
 *
 * Same harness as the runner tests: REAL stores over MemoryDriver, REAL
 * machine over FakePageAdapter, FakeAlarms/FakeWindowsTabs/FakeBadge.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import {
  enqueueRun,
  isRunResultOutboxEntry,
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

describe('the late-window expiry (task 6.4; on-demand waits never expire — task 4.2 of fix-offline-and-recorder-review)', () => {
  test('finalizing a sign-in wait adopts the pending first-navigate tab (settleRunTab — fix regression)', async () => {
    // A run that pauses `sign-in-requested` at its FIRST step arms no step
    // watchdog (waiting settles arm nothing) and — on demand, no occurrence,
    // no window — no expiry alarm either, so the adapter's alarm-driven tab
    // settle can never fire. The WAIT finalization must adopt the tab
    // itself: the page-ready observation maps tabs to runs THROUGH that
    // registry, and without it a signed-in user's run would wait forever.
    await enqueueOnDemand(makeSignInDoc('wf_first_step_wait'), 'run-first')
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-first'])
    expect(wh.settledRunTabs).toEqual(['run-first'])
  })

  test('an on-demand sign-in wait arms NO expiry alarm and is still waiting after 3 days; it ends when the user acts, not when time passes', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_wait_forever'), 'run-wait')
    const tabId = await wh.host.automation.openTab(STATEMENTS, 'run-wait')

    // On-demand run: NO occurrence → NO late-run window → NO expiry alarm.
    // (The former flat 2-day static fallback armed one at due + 2 days and
    // expired the wait behind the user's back; the run-observability spec
    // says an on-demand run waits until the user responds or stops it — the
    // only allowed ends are user actions.)
    expect(wh.alarms.created.has(signInExpireAlarmName('run-wait'))).toBe(false)

    // Three days of fake time later the run is STILL waiting, untouched.
    wh.clock.set('2026-11-28T08:00:00.000Z')
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-wait'])
    expect((await loadWaitingRuns())[0]?.status).toBe('sign-in-requested')
    expect((await loadRunHistory()).some((record) => record.state.status === 'expired-missed')).toBe(false)

    // A worker restart (alarms wiped) re-arms NOTHING for the
    // occurrence-less wait — the restart path skips it exactly like the
    // wait path, so no expiry can resurrect from persisted state either.
    const revived = await makeHarness({ pages: wh.pages, storage: wh.driver, browser: wh.browser })
    await revived.host.recoverRuns()
    expect(revived.alarms.created.has(signInExpireAlarmName('run-wait'))).toBe(false)
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-wait']) // still waiting

    // The user finally signs in: the run ends through THEIR action (here
    // the sign-in observation; a stop is the other allowed end, machine-
    // tested in the interpreter's stop-request tests) — never an expiry.
    wh.pages[0]?.elements?.push({ text: 'Statements' })
    await revived.host.handlePageReady(tabId, STATEMENTS)
    expect(await loadWaitingRuns()).toHaveLength(0)
    const final = (await loadRunHistory()).filter((record) => record.runId === 'run-wait').at(-1)?.state
    expect(final?.status).toBe('succeeded')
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

    // Past the window end: the run is still waiting → expired-missed.
    const tabId = await wh.host.automation.openTab(STATEMENTS, 'run-sched')
    wh.clock.set('2026-11-25T14:00:00.000Z')
    await wh.host.handleSignInExpiry('run-sched')

    expect(await loadWaitingRuns()).toHaveLength(0)
    const recorded = (await loadRunHistory()).filter((record) => record.runId === 'run-sched').at(-1)?.state
    expect(recorded?.status).toBe('expired-missed')
    expect(recorded?.occurrence?.id).toBe(`${doc.id}@2026-11-25T08:00:00.000Z`) // occurrence identity kept
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    expect(outbox.some((entry) => entry.runId === 'run-sched' && entry.summary.status === 'expired-missed')).toBe(true)
    // The tab is closed AND forgotten (registry honest).
    expect(wh.browser.tabs.has(tabId)).toBe(false)
    expect(await wh.host.automation.tabAlive('run-sched')).toBe(false)
    // The run-sourced request had no joined runs left → closed; badge idle.
    expect(await loadSignInRequests()).toHaveLength(0)
    expect(wh.badge.current.text).toBeNull()
    // The fired alarm is cleared.
    expect(wh.alarms.created.has(signInExpireAlarmName('run-sched'))).toBe(false)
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
    // An occurrence-bearing (scheduled) wait: there is an alarm to re-arm.
    // An on-demand wait arms nothing, so a restart re-arms nothing for it
    // (covered by the never-expire test above).
    const doc = makeDoc({
      id: 'wf_rearm',
      schema: '1.0',
      version: 1,
      name: 'Scheduled rearm sign-in',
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
        runId: 'run-rearm',
        workflowId: doc.id,
        version: doc.version,
        occurrence: { id: `${doc.id}@2026-11-25T08:00:00.000Z`, dueTimeIso: '2026-11-25T08:00:00.000Z' },
        trigger: 'scheduled',
        resolvedInputs: {},
        now: wh.clock.now(),
      }),
    )
    await wh.host.maybeStartNext('enqueued')
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-rearm'])
    const armedAt = wh.alarms.created.get(signInExpireAlarmName('run-rearm'))?.when

    // Extension update: alarms wiped, storage + browser persist.
    const revived = await makeHarness({ pages: wh.pages, storage: wh.driver, browser: wh.browser })
    await revived.host.recoverRuns()

    // Rebuilt from the PERSISTED occurrence's due time + its window (the
    // revived host's clock is irrelevant to the window arithmetic), so the
    // re-armed instant is identical.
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
    // The re-wait arms NO expiry: the run is on-demand (no occurrence, no
    // window), so even a repeated wait never expires by itself.
    expect(wh.alarms.created.has(signInExpireAlarmName('run-rewait'))).toBe(false)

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
