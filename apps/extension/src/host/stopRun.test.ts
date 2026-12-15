/**
 * The per-run user stop (add-waiting-run-stop, tasks 1.1–1.4): the spec
 * scenarios BY NAME — an on-demand sign-in wait stopped after three fake
 * days (state reported, no alarm fires), a stopped queued scheduled
 * occurrence that catch-up never re-runs, the last-run and shared-site
 * sign-in request cases, a held queued run, and a resume that races a stop
 * and loses.
 *
 * Same harness as the runner tests: REAL stores over MemoryDriver, REAL
 * machine over FakePageAdapter, FakeAlarms/FakeWindowsTabs/FakeBadge.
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
  loadScheduleWatermarks,
  loadSignInRequests,
  loadWaitingRuns,
  saveScheduleWatermark,
} from '../lib/stores'
import type { ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'
import { assertStep, makeDoc, makeFetchDoc, makeHarness, makeSignInDoc, portalDomain, type HostHarness } from './fakes'
import { makeQueueEntry } from './queue'
import { signInExpireAlarmName } from './signIn'
import { createScheduler } from './scheduler'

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

/** The newest history record and outbox entry for one run. */
async function lastRecordFor(runId: string) {
  return {
    history: (await loadRunHistory()).filter((record) => record.runId === runId).at(-1),
    outbox: (await loadResultOutbox()).filter(isRunResultOutboxEntry).filter((entry) => entry.runId === runId).at(-1),
  }
}

/** A daily-08:00 UTC scheduled fetch (two steps, so a started run stays active). */
function makeScheduledDoc(id: string, trigger: ScheduleTrigger): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Sched ${id}`,
    kind: 'fetch',
    trigger,
    permissions: { domains: [portal], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: STATEMENTS, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } },
    ],
  })
}

/** A two-step fetch doc against the FINE dashboard page: starts, then stays
 * active on its assert — occupies the slot. (The statements page is the
 * signed-out fixture; a doc against it would fail its first step.) */
function makeBlockerDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Blocker ${id}`,
    kind: 'fetch',
    permissions: { domains: [portal], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: `https://${portal}/dashboard`, expect: { textVisible: 'Dashboard' }, onFail: 'stop' },
      { id: 's2', type: 'assert', expect: { textVisible: 'Dashboard' } },
    ],
  })
}

beforeEach(async () => {
  wh = await makeHarness({ pages: signedOutPages() })
})

describe('stopping a waiting run (tasks 1.1 + 1.2)', () => {
  test('an on-demand sign-in wait stopped after 3 fake days ends stopped-by-user, reports the state, and no alarm fires', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_stop_wait'), 'run-stop-wait')
    const tabId = await wh.host.automation.openTab(STATEMENTS, 'run-stop-wait')
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-stop-wait'])
    // On-demand waits arm no expiry — and nothing else may fire for the run.
    expect(wh.alarms.created.has(signInExpireAlarmName('run-stop-wait'))).toBe(false)
    expect(await loadSignInRequests()).toHaveLength(1)
    expect(wh.badge.current.title).toBe('A site needs you to sign in')

    // Three fake days later the user stops it instead of signing in.
    wh.clock.set('2026-11-28T08:00:00.000Z')
    expect(await wh.host.stopRun('run-stop-wait')).toBe(true)

    expect(await loadWaitingRuns()).toHaveLength(0)
    expect(await loadActiveRun()).toBeNull()
    const { history, outbox } = await lastRecordFor('run-stop-wait')
    expect(history?.state.status).toBe('stopped-by-user')
    // The closing step-log entry names who ended the run (design decision 1).
    const lastLog = history?.state.log.at(-1)
    expect(lastLog?.type).toBe('stop')
    expect(lastLog?.status).toBe('skipped')
    expect(lastLog?.warnings).toEqual(['stopped by user'])
    // Reported to the backend like any terminal state (history + outbox).
    expect(outbox?.summary.status).toBe('stopped-by-user')
    expect(outbox?.finishedAt).not.toBeNull()
    expect(outbox?.noticeWanted).toBe(true)
    // The run's tab is closed and forgotten; no alarm was armed for it.
    expect(await wh.host.automation.tabAlive('run-stop-wait')).toBe(false)
    expect(wh.browser.tabs.has(tabId)).toBe(false)
    expect(wh.alarms.created.has(signInExpireAlarmName('run-stop-wait'))).toBe(false)
    // The run-sourced request had no other joined runs → closed; badge idle.
    expect(await loadSignInRequests()).toHaveLength(0)
    expect(wh.badge.current.text).toBeNull()
    expect(wh.badge.current.title).toBe('WebChores: Browser Workflow Automation') // idle
  })

  test('stopping the ONLY run waiting on a site closes the request and clears its badge contribution (last-run case)', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_last'), 'run-last')
    expect(await loadSignInRequests()).toHaveLength(1)
    expect(wh.badge.current.title).toBe('A site needs you to sign in')

    expect(await wh.host.stopRun('run-last')).toBe(true)

    expect(await loadSignInRequests()).toHaveLength(0)
    expect(wh.badge.current.text).toBeNull()
  })

  test('two runs waiting on the SAME site: stopping one keeps the request open for the other (shared-site case)', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_share_a'), 'run-a')
    await enqueueOnDemand(makeSignInDoc('wf_share_b'), 'run-b')
    expect(await loadSignInRequests()).toHaveLength(1)
    expect((await loadSignInRequests())[0]?.joinedRunIds).toEqual(['run-a', 'run-b'])

    expect(await wh.host.stopRun('run-a')).toBe(true)

    const requests = await loadSignInRequests()
    expect(requests).toHaveLength(1) // stays open …
    expect(requests[0]?.joinedRunIds).toEqual(['run-b']) // … for the other run
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual(['run-b'])
    expect(wh.badge.current.title).toBe('A site needs you to sign in') // still needs-sign-in
    // run-a is terminal; run-b untouched.
    expect((await lastRecordFor('run-a')).history?.state.status).toBe('stopped-by-user')
    expect((await loadRunHistory()).some((record) => record.runId === 'run-b')).toBe(true)
  })

  test('a resume that races a LOST stop is ignored: the stop wins when written first', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_race'), 'run-race')
    // The user signed in (the page would satisfy the resume)…
    wh.pages[0]?.elements?.push({ text: 'Statements' })
    // …but the stop is written first; the resume must refuse afterwards.
    expect(await wh.host.stopRun('run-race')).toBe(true)
    expect(await wh.host.resumeWaiting('run-race')).toBe(false)

    expect(await loadWaitingRuns()).toHaveLength(0)
    expect(await loadActiveRun()).toBeNull()
    expect((await lastRecordFor('run-race')).history?.state.status).toBe('stopped-by-user')
  })

  test('a stale stop (unknown or already-terminal run) is an honest no-op', async () => {
    await enqueueOnDemand(makeSignInDoc('wf_stale'), 'run-stale')
    expect(await wh.host.stopRun('run-stale')).toBe(true)
    const { history, outbox } = await lastRecordFor('run-stale')
    const historyLength = (await loadRunHistory()).length

    expect(await wh.host.stopRun('run-stale')).toBe(false) // already terminal
    expect(await wh.host.stopRun('run-unknown')).toBe(false) // never existed
    expect((await loadRunHistory()).length).toBe(historyLength)
    expect((await lastRecordFor('run-stale')).history).toEqual(history)
    expect((await lastRecordFor('run-stale')).outbox).toEqual(outbox)
  })
})

describe('stopping a queued or held run (task 1.1)', () => {
  test('a HELD queued run stopped by the user is dequeued, recorded, and never starts after the release', async () => {
    const doc = makeFetchDoc('wf_held_stop', [assertStep()])
    await wh.activate(doc)
    await engageKillSwitch() // hold BEFORE the run starts
    await enqueueRun(wh.entryFor(doc, 'run-held'))
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-held'])

    expect(await wh.host.stopRun('run-held')).toBe(true)

    expect(await loadRunQueue()).toHaveLength(0) // removed from the queue
    const { history, outbox } = await lastRecordFor('run-held')
    expect(history?.state.status).toBe('stopped-by-user')
    // The closing log entry names the first step the run never executed.
    expect(history?.state.log.at(-1)?.stepId).toBe('s1')
    expect(history?.state.log.at(-1)?.warnings).toEqual(['stopped by user'])
    expect(outbox?.summary.status).toBe('stopped-by-user')

    await wh.host.releaseKillSwitch()
    expect(await loadActiveRun()).toBeNull() // the stopped run never starts
    expect(await loadRunQueue()).toHaveLength(0)
  })

  test('a queued run stopped while ANOTHER run is active is dequeued and recorded; the active run is untouched', async () => {
    const later = makeFetchDoc('wf_later', [assertStep()])
    const blocker = makeBlockerDoc('wf_active')
    await wh.activate(blocker)
    await wh.activate(later)
    await wh.host.enqueue(wh.entryFor(blocker, 'run-active'))
    await wh.host.enqueue(wh.entryFor(later, 'run-later'))
    expect((await loadActiveRun())?.runId).toBe('run-active')
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-later'])

    expect(await wh.host.stopRun('run-later')).toBe(true)

    expect(await loadRunQueue()).toHaveLength(0)
    expect((await lastRecordFor('run-later')).history?.state.status).toBe('stopped-by-user')
    expect((await loadActiveRun())?.runId).toBe('run-active') // untouched
  })
})

describe('a stopped scheduled occurrence is never caught up (spec: stopped occurrence is not caught up)', () => {
  test('stopping a queued occurrence ends it stopped-by-user; a restart + rebuild inside the late window neither re-runs nor reports it missed', async () => {
    const trigger: ScheduleTrigger = { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', lateRunDays: 2, catchUp: 'each' }
    const doc = makeScheduledDoc('wf_sched_stop', trigger)
    wh.clock.set('2026-11-25T09:00:00.000Z')
    await wh.activate(doc)
    const scheduler = createScheduler({ now: () => wh.clock.now(), alarms: wh.alarms, host: wh.host })
    await scheduler.scheduleWorkflow('wf_sched_stop', 1)

    // Occupy the slot with a two-step on-demand run so the occurrence lands QUEUED.
    wh.clock.set('2026-11-26T07:00:00.000Z')
    await enqueueOnDemand(makeBlockerDoc('wf_blocker'), 'run-blocker')
    expect((await loadActiveRun())?.runId).toBe('run-blocker')

    // The occurrence comes due (08:00) and is caught up into the queue.
    wh.clock.set('2026-11-26T08:05:00.000Z')
    await scheduler.handleWorkflowAlarm('wf_sched_stop')
    const queued = await loadRunQueue()
    expect(queued.map((entry) => entry.runId)).toHaveLength(1)
    const occurrenceId = queued[0]?.occurrence?.id
    expect(occurrenceId).toBe(`wf_sched_stop@2026-11-26T08:00:00.000Z`)

    // The user stops the queued occurrence.
    const stoppedRunId = queued[0]?.runId ?? ''
    expect(await wh.host.stopRun(stoppedRunId)).toBe(true)
    expect(await loadRunQueue()).toHaveLength(0)
    const stopped = (await loadRunHistory()).find((record) => record.runId === stoppedRunId)
    expect(stopped?.state.status).toBe('stopped-by-user')
    expect(stopped?.state.occurrence?.id).toBe(occurrenceId) // occurrence identity kept on the report
    expect(stopped?.occurrenceId).toBe(occurrenceId)

    // --- Chrome restart inside the late-run window (alarms wiped, storage
    // kept). The restart's catch-up window would cover the occurrence again
    // only if the enqueue's watermark write was lost (the crash window the
    // catch-up's `known`-set skip exists for) — simulated by REWINDING the
    // watermark to the scheduling moment, so the re-consideration the pin is
    // about actually happens.
    await saveScheduleWatermark('wf_sched_stop', '2026-11-25T09:00:00.000Z')
    const restarted = await makeHarness({ pages: wh.pages, storage: wh.driver, browser: wh.browser })
    const schedulerAfterRestart = createScheduler({ now: () => restarted.clock.now(), alarms: restarted.alarms, host: restarted.host })
    restarted.clock.set('2026-11-26T09:00:00.000Z')
    await schedulerAfterRestart.rebuildSchedules()

    // The occurrence neither re-runs (nothing re-enqueued) nor is reported
    // missed (no second record for its identity).
    expect(await loadRunQueue()).toHaveLength(0)
    const recordsForOccurrence = (await loadRunHistory()).filter((record) => record.occurrenceId === occurrenceId)
    expect(recordsForOccurrence).toHaveLength(1)
    expect(recordsForOccurrence[0]?.state.status).toBe('stopped-by-user')
    expect((await loadRunHistory()).some((record) => record.occurrenceId === occurrenceId && record.state.status === 'expired-missed')).toBe(false)
    // The stopped run never starts (the blocker still owns the slot).
    expect((await loadActiveRun())?.runId).toBe('run-blocker')
    // The watermark moved past the handled occurrence again.
    const watermarks = await loadScheduleWatermarks()
    expect(Date.parse(watermarks['wf_sched_stop'] ?? '')).toBe(Date.parse('2026-11-26T08:00:00.000Z'))
  })
})
