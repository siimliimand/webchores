/**
 * Scheduler tests (tasks 5.1, 5.2, 5.6) — the delta scenarios BY NAME, with
 * a fake clock: computer off for several days, extension update inside a
 * late window, month boundary, DST fall-back, alarm re-creation after
 * rebuild, early-fire skew, watermark correctness.
 *
 * Like the runner tests, every scenario runs the REAL stores over
 * MemoryDriver, the REAL machine over FakePageAdapter and the REAL queue
 * drain (the scheduler enqueues through `host.enqueue`, so runs actually
 * start oldest-first, one at a time). Alarms are the recording FakeAlarms.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { loadActiveRun, loadResultOutbox, loadRunHistory, loadRunQueue, loadScheduleWatermarks, loadSchedules, loadWaitingRuns, isRunResultOutboxEntry } from '../lib/stores'
import { FakeAlarms, makeDoc, makeHarness, portalDomain, type HostHarness } from './fakes'
import { createScheduler, parseWorkflowAlarmName, rearmScheduleAlarmFromStores, workflowAlarmName, type Scheduler } from './scheduler'
import type { ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'

let h: HostHarness
let scheduler: Scheduler

beforeEach(async () => {
  h = await makeHarness()
  scheduler = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host })
})

/** A two-step fetch doc (a started run stays ACTIVE until one step-completed) with a schedule trigger. */
function makeScheduledDoc(id: string, trigger: ScheduleTrigger, inputs: Record<string, { type: string; default?: string }> = {}): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Sched ${id}`,
    kind: 'fetch',
    trigger,
    permissions: { domains: [portalDomain()], writes: false },
    inputs,
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${portalDomain()}/statements`,
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
      { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } },
    ],
  })
}

/**
 * The daily trigger helper. `catchUp: 'each'` is DECLARED on purpose: the
 * derived default for an input-less doc is `latest` (task 2.1 — design
 * decision 6 of add-offline-aware-scheduling), and the scenarios below pin
 * the legacy catch-up-everything behaviour. The `latest` policy and the
 * derivation have their own describes further down.
 */
const daily = (overrides: Partial<ScheduleTrigger> = {}): ScheduleTrigger => ({
  type: 'schedule',
  cron: '0 8 * * *',
  timezone: 'UTC',
  lateRunDays: 2,
  catchUp: 'each',
  ...overrides,
})

describe('alarm names', () => {
  test('workflow:<id> round-trips; watchdog names are not workflow alarms', () => {
    expect(workflowAlarmName('wf_x')).toBe('workflow:wf_x')
    expect(parseWorkflowAlarmName('workflow:wf_x')).toBe('wf_x')
    expect(parseWorkflowAlarmName('workflow:')).toBeNull()
    expect(parseWorkflowAlarmName('step:run-1:s1')).toBeNull()
  })
})

describe('schedule store + alarm creation (task 5.1)', () => {
  test('scheduleWorkflow stores the schedule, seeds the watermark and arms the next occurrence', async () => {
    const doc = makeScheduledDoc('wf_sched', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_sched', 1)

    expect(await loadSchedules()).toEqual({ wf_sched: { version: 1, enabledAt: '2026-04-28T12:00:00.000Z' } })
    const watermarks = await loadScheduleWatermarks()
    expect(Date.parse(watermarks['wf_sched'] ?? '')).toBe(Date.parse('2026-04-28T12:00:00Z'))
    // Two alarms: the occurrence (`workflow:<id>`, next 08:00 due instant)
    // and the morning session check (`early-check:<id>`, 06:00 the same due
    // day — task 4.1).
    expect([...h.alarms.created.keys()].sort()).toEqual(['early-check:wf_sched', 'workflow:wf_sched'].sort())
    expect(h.alarms.created.get('workflow:wf_sched')?.when).toBe(Date.parse('2026-04-29T08:00:00Z'))
    expect(h.alarms.created.get('early-check:wf_sched')?.when).toBe(Date.parse('2026-04-29T06:00:00Z'))
  })

  test('unscheduleWorkflow removes the alarms, the schedule entry and the watermark', async () => {
    const doc = makeScheduledDoc('wf_uns', daily())
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_uns', 1)
    expect([...h.alarms.created.keys()].sort()).toEqual(['early-check:wf_uns', 'workflow:wf_uns'].sort())

    await scheduler.unscheduleWorkflow('wf_uns', 1)

    expect(await loadSchedules()).toEqual({})
    expect(await loadScheduleWatermarks()).toEqual({})
    expect(h.alarms.cleared.sort()).toEqual(['early-check:wf_uns', 'workflow:wf_uns'].sort())
  })

  test('rebuild recreates the future alarm WITHOUT user action (fake alarms store the `when`)', async () => {
    const doc = makeScheduledDoc('wf_re', daily({ cron: '0 8 30 * *' }))
    h.clock.set('2026-04-15T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_re', 1)
    expect(h.alarms.created.get('workflow:wf_re')?.when).toBe(Date.parse('2026-04-30T08:00:00Z'))

    // Chrome restart cleared every alarm (fresh FakeAlarms, same storage).
    const alarmsAfterRestart = new FakeAlarms()
    const schedulerAfterRestart = createScheduler({ now: () => h.clock.now(), alarms: alarmsAfterRestart, host: h.host })

    const rebuilt = await schedulerAfterRestart.rebuildSchedules()

    expect(rebuilt).toBe(1)
    expect(alarmsAfterRestart.created.get('workflow:wf_re')?.when).toBe(Date.parse('2026-04-30T08:00:00Z'))
  })
})

describe('computer off for several days (task 5.6)', () => {
  test('watermark 5 days old, late window 2 days: two in-window occurrences run oldest first, three older are expired-missed', async () => {
    const doc = makeScheduledDoc('wf_off', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_off', 1)

    // The computer is OFF across five daily due times; Chrome restarts on
    // 3 May 09:00 — rebuildSchedules is the onStartup path.
    h.clock.set('2026-05-03T09:00:00Z')
    await scheduler.rebuildSchedules()

    // The oldest runnable occurrence STARTED (one at a time); the next one
    // waits in the queue in arrival order.
    const active = await loadActiveRun()
    expect(active?.occurrence?.id).toBe('wf_off@2026-05-02T08:00:00.000Z')
    const queued = await loadRunQueue()
    expect(queued.map((entry) => entry.occurrence?.id)).toEqual(['wf_off@2026-05-03T08:00:00.000Z'])

    // The three out-of-window occurrences are recorded expired, not run.
    const history = await loadRunHistory()
    expect(history.filter((record) => record.state.status === 'expired-missed').map((record) => record.occurrenceId)).toEqual([
      'wf_off@2026-04-29T08:00:00.000Z',
      'wf_off@2026-04-30T08:00:00.000Z',
      'wf_off@2026-05-01T08:00:00.000Z',
    ])
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    expect(outbox.filter((entry) => entry.summary.status === 'expired-missed')).toHaveLength(3)
    // The watermark advanced past EVERYTHING handled (runnable AND expired).
    const watermarks = await loadScheduleWatermarks()
    expect(watermarks['wf_off']).toBe('2026-05-03T08:00:00.000Z')

    // The alarm is armed again for the next future occurrence.
    expect(h.alarms.created.get('workflow:wf_off')?.when).toBe(Date.parse('2026-05-04T08:00:00Z'))

    // Runs start one at a time, oldest first: the active run finishes →
    // the queued May 3 run starts.
    await h.host.advanceActive({ type: 'step-completed' })
    const next = await loadActiveRun()
    expect(next?.occurrence?.id).toBe('wf_off@2026-05-03T08:00:00.000Z')
  })
})

describe('extension update inside a late window (task 5.6)', () => {
  test('a fresh scheduler over the same storage catches the missed occurrence; inputs resolve against the DUE time', async () => {
    const doc = makeScheduledDoc(
      'wf_upd',
      daily({ cron: '0 8 30 * *', lateRunDays: 5 }),
      { month: { type: 'month', default: 'previous_month' } },
    )
    h.clock.set('2026-04-01T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_upd', 1)

    // The extension updates on 2 May (between the 30 April due time and the
    // end of its 5-day window): alarms are cleared, the worker restarts,
    // storage persists.
    h.clock.set('2026-05-02T09:00:00Z')
    const alarmsAfterUpdate = new FakeAlarms()
    const schedulerAfterUpdate = createScheduler({ now: () => h.clock.now(), alarms: alarmsAfterUpdate, host: h.host })
    await schedulerAfterUpdate.rebuildSchedules()

    // The occurrence runs late — and its `previous_month` input resolved
    // against the DUE time (30 April → March), not against the actual
    // start moment (2 May → would have been April).
    const active = await loadActiveRun()
    expect(active?.occurrence?.id).toBe('wf_upd@2026-04-30T08:00:00.000Z')
    expect(active?.resolvedInputs['month']).toBe('2026-03')
    // The watermark advanced and the FRESH alarms dep carries the next
    // month's occurrence — recreated without user action.
    expect((await loadScheduleWatermarks())['wf_upd']).toBe('2026-04-30T08:00:00.000Z')
    expect(alarmsAfterUpdate.created.get('workflow:wf_upd')?.when).toBe(Date.parse('2026-05-30T08:00:00Z'))
    const watermarks = await loadScheduleWatermarks()
    expect(watermarks['wf_upd']).toBe('2026-04-30T08:00:00.000Z')
  })
})

describe('month boundary (task 5.6)', () => {
  const monthly = daily({ cron: '0 8 30 * *', lateRunDays: 5 })

  test('due 30 April, window 5 days, now 2 May → the occurrence still runs', async () => {
    const doc = makeScheduledDoc('wf_month', monthly)
    h.clock.set('2026-04-01T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_month', 1)
    h.clock.set('2026-05-02T09:00:00Z')
    await scheduler.rebuildSchedules()

    const active = await loadActiveRun()
    expect(active?.occurrence?.id).toBe('wf_month@2026-04-30T08:00:00.000Z')
    expect(await loadRunQueue()).toEqual([]) // the first (and only) catch-up run started
  })

  test('now 8 May → the occurrence is recorded expired-missed, not run', async () => {
    const doc = makeScheduledDoc('wf_month', monthly)
    h.clock.set('2026-04-01T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_month', 1)
    h.clock.set('2026-05-08T09:00:00Z')
    await scheduler.rebuildSchedules()

    expect(await loadActiveRun()).toBeNull()
    expect(await loadRunQueue()).toEqual([])
    const history = await loadRunHistory()
    expect(history.map((record) => record.state.status)).toEqual(['expired-missed'])
    expect(history[0]?.occurrenceId).toBe('wf_month@2026-04-30T08:00:00.000Z')
    // Both runnable AND expired handling advance the watermark.
    expect((await loadScheduleWatermarks())['wf_month']).toBe('2026-04-30T08:00:00.000Z')
  })
})

describe('daylight-saving fall-back (task 5.6)', () => {
  test('Europe/Berlin daily 02:30 across 2026-10-25: exactly one run for that day', async () => {
    const doc = makeScheduledDoc('wf_dst', daily({ cron: '30 2 * * *', timezone: 'Europe/Berlin' }))
    h.clock.set('2026-10-24T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_dst', 1)
    // The armed occurrence is the fall-back day's FIRST instant (02:30 CEST = 00:30Z), not the 01:30Z twin.
    expect(h.alarms.created.get('workflow:wf_dst')?.when).toBe(Date.parse('2026-10-25T00:30:00Z'))

    // The computer is off across the change; Chrome restarts on the 26th.
    h.clock.set('2026-10-26T12:00:00Z')
    await scheduler.rebuildSchedules()

    // Exactly one occurrence per day, and never the repeated hour's second
    // instant: Oct 25 appears ONCE (00:30Z), Oct 26 once (01:30Z CET).
    const active = await loadActiveRun()
    const queued = await loadRunQueue()
    const ids = [active?.occurrence?.id, ...queued.map((entry) => entry.occurrence?.id)].filter((id) => typeof id === 'string')
    expect(ids).toEqual(['wf_dst@2026-10-25T00:30:00.000Z', 'wf_dst@2026-10-26T01:30:00.000Z'])
    expect(new Set(ids).size).toBe(2)
  })
})

describe('early-fire skew (task 5.6)', () => {
  test('an alarm firing 30 s before the due time still catches the occurrence up', async () => {
    const doc = makeScheduledDoc('wf_skew', daily({ cron: '0 8 30 * *', lateRunDays: 5 }))
    h.clock.set('2026-04-01T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_skew', 1)

    // Chrome delivers the alarm 30 s early (timer coalescing).
    h.clock.set('2026-04-30T07:59:30Z')
    await scheduler.handleWorkflowAlarm('wf_skew')

    // The occurrence due within the 60 s skew window counts as due.
    const active = await loadActiveRun()
    expect(active?.occurrence?.id).toBe('wf_skew@2026-04-30T08:00:00.000Z')
    // The watermark moved to the (not-yet-reached) due instant, and the
    // re-armed alarm targets the FOLLOWING occurrence, not this one again.
    expect((await loadScheduleWatermarks())['wf_skew']).toBe('2026-04-30T08:00:00.000Z')
    expect(h.alarms.created.get('workflow:wf_skew')?.when).toBe(Date.parse('2026-05-30T08:00:00Z'))
  })

  test('a fired alarm for an unscheduled workflow is a silent no-op', async () => {
    await scheduler.handleWorkflowAlarm('wf_never_scheduled')
    expect(await loadActiveRun()).toBeNull()
    expect(await loadRunQueue()).toEqual([])
    expect(await loadRunHistory()).toEqual([])
  })
})

describe('watermark correctness (task 5.6)', () => {
  test('after a catch-up, firing the alarm again re-enqueues nothing', async () => {
    const doc = makeScheduledDoc('wf_once', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_once', 1)
    h.clock.set('2026-05-03T09:00:00Z')
    await scheduler.rebuildSchedules()

    const queueAfterCatchUp = await loadRunQueue()
    const historyAfterCatchUp = await loadRunHistory()
    const activeAfterCatchUp = await loadActiveRun()
    expect(queueAfterCatchUp).toHaveLength(1) // May 3 held while May 2 runs

    // The alarm fires again moments later (stale or skewed delivery).
    await scheduler.handleWorkflowAlarm('wf_once')

    expect(await loadRunQueue()).toEqual(queueAfterCatchUp)
    expect(await loadRunHistory()).toEqual(historyAfterCatchUp)
    expect((await loadActiveRun())?.runId).toBe(activeAfterCatchUp?.runId)
  })
})

/* ------------------------------------------------------------------ */
/* Arm-before-yield + missing-alarm re-arm (fix-offline-and-recorder-   */
/* review tasks 1.2/1.3 — design decision 1's heartbeat race note)      */
/* ------------------------------------------------------------------ */

describe('the heartbeat race (fix-offline-and-recorder-review tasks 1.2/1.3)', () => {
  test('the next occurrence is armed BEFORE the catch-up yields — a beat slipping into the catch-up never sees an alarm-free schedule', async () => {
    const doc = makeScheduledDoc('wf_arm_first', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_arm_first', 1)

    // Fire the alarm just past a due time and observe the pending alarm at
    // the moment the catch-up's FIRST enqueue runs — the exact yield a
    // heartbeat beat can slip into and read the alarms through.
    const observedAtEnqueue: Array<number | undefined> = []
    const schedulerRacing = createScheduler({
      now: () => h.clock.now(),
      alarms: h.alarms,
      host: {
        enqueue: async (entry) => {
          observedAtEnqueue.push(h.alarms.created.get('workflow:wf_arm_first')?.when)
          await h.host.enqueue(entry)
        },
      },
    })
    h.clock.set('2026-04-29T08:05:00Z')
    await schedulerRacing.handleWorkflowAlarm('wf_arm_first')

    // Already pointed at the FOLLOWING occurrence when the catch-up
    // yielded — not only after it settled.
    expect(observedAtEnqueue).toEqual([Date.parse('2026-04-30T08:00:00Z')])
  })

  test('an early-fire (skew) alarm still ends up pointing at the FOLLOWING occurrence', async () => {
    const doc = makeScheduledDoc('wf_arm_skew', daily({ lateRunDays: 5 }))
    h.clock.set('2026-04-01T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_arm_skew', 1)

    // Delivered 30 s before the due time: the pre-catch-up arm cannot know
    // the occurrence is about to be handled, so the post-catch-up arm (from
    // the watermark it advanced) must fix the pointer.
    h.clock.set('2026-04-30T07:59:30Z')
    await scheduler.handleWorkflowAlarm('wf_arm_skew')

    expect((await loadScheduleWatermarks())['wf_arm_skew']).toBe('2026-04-30T08:00:00.000Z')
    expect(h.alarms.created.get('workflow:wf_arm_skew')?.when).toBe(Date.parse('2026-05-01T08:00:00Z'))
  })

  test('rearmScheduleAlarmFromStores re-arms from storage at the next occurrence and refuses contract-no-alarm entries', async () => {
    const doc = makeScheduledDoc('wf_rearm', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    // The helper mirrors the payload builder's filters, approval included —
    // record one (the approval flow's click) so the schedule is healable.
    const { recordApproval } = await import('../lib/stores')
    await recordApproval('wf_rearm', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await scheduler.scheduleWorkflow('wf_rearm', 1)
    h.alarms.created.delete('workflow:wf_rearm') // the lost-alarm state the heartbeat reported

    // Healed from storage: the next occurrence after now.
    expect(await rearmScheduleAlarmFromStores('wf_rearm', h.alarms, h.clock.now())).toBe(true)
    expect(h.alarms.created.get('workflow:wf_rearm')?.when).toBe(Date.parse('2026-04-29T08:00:00Z'))

    // A future watermark (an early-fire skew catch-up) wins as the window
    // start — the re-arm never resurrects a handled occurrence.
    h.alarms.created.delete('workflow:wf_rearm')
    const { saveScheduleWatermark } = await import('../lib/stores')
    await saveScheduleWatermark('wf_rearm', '2026-04-29T08:00:00.000Z')
    expect(await rearmScheduleAlarmFromStores('wf_rearm', h.alarms, h.clock.now())).toBe(true)
    expect(h.alarms.created.get('workflow:wf_rearm')?.when).toBe(Date.parse('2026-04-30T08:00:00Z'))

    // Contract-no-alarm entries arm nothing: paused, unscheduled, or
    // approval-less schedules are not healed (the next contact reports them
    // honestly again only when the contract expects an alarm).
    await scheduler.unscheduleWorkflow('wf_rearm', 1)
    expect(await rearmScheduleAlarmFromStores('wf_rearm', h.alarms, h.clock.now())).toBe(false)
    expect(h.alarms.created.has('workflow:wf_rearm')).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* Catch-up policy latest (task 2.1 — design decision 6)                */
/* ------------------------------------------------------------------ */

import { loadAwaySummary } from '../lib/stores'
import { effectiveCatchUp } from '@bwa/workflow-schema'

describe('catch-up policy latest (task 2.1)', () => {
  test('the long-weekend scenario: only Monday runs; Saturday and Sunday end skipped-superseded referring to Monday', async () => {
    // Daily 08:00 UTC with the spec's three-day window, policy latest.
    const doc = makeScheduledDoc('wf_long_weekend', daily({ lateRunDays: 3, catchUp: 'latest' }))
    h.clock.set('2026-05-01T12:00:00Z') // Friday — scheduling moment
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_long_weekend', 1)

    // Chrome starts TUESDAY 07:00 — before Tuesday's due time, so exactly
    // Saturday, Sunday and Monday were missed, all inside their 3-day
    // windows (Saturday's window closes Tuesday 08:00, after the restart).
    h.clock.set('2026-05-05T07:00:00Z')
    await scheduler.rebuildSchedules()

    // Only the NEWEST runnable occurrence (Monday) runs.
    const active = await loadActiveRun()
    expect(active?.occurrence?.id).toBe('wf_long_weekend@2026-05-04T08:00:00.000Z')
    expect(await loadRunQueue()).toEqual([])

    // Saturday and Sunday end `skipped-superseded` NAMING Monday's
    // occurrence — history AND outbox, exactly like the expired records.
    const history = await loadRunHistory()
    const superseded = history.filter((record) => record.state.status === 'skipped-superseded')
    expect(superseded.map((record) => record.occurrenceId)).toEqual([
      'wf_long_weekend@2026-05-02T08:00:00.000Z',
      'wf_long_weekend@2026-05-03T08:00:00.000Z',
    ])
    for (const record of superseded) {
      expect(record.state.supersededBy).toEqual({ id: 'wf_long_weekend@2026-05-04T08:00:00.000Z', dueTimeIso: '2026-05-04T08:00:00.000Z' })
    }
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    const supersededEntries = outbox.filter((entry) => entry.summary.status === 'skipped-superseded')
    expect(supersededEntries).toHaveLength(2)
    for (const entry of supersededEntries) {
      expect(entry.supersededBy).toEqual({ id: 'wf_long_weekend@2026-05-04T08:00:00.000Z', dueTimeIso: '2026-05-04T08:00:00.000Z' })
    }

    // The watermark advanced past EVERYTHING handled (superseded AND run).
    expect((await loadScheduleWatermarks())['wf_long_weekend']).toBe('2026-05-04T08:00:00.000Z')
    // The alarm targets the NEXT occurrence (Tuesday), not a superseded one.
    expect(h.alarms.created.get('workflow:wf_long_weekend')?.when).toBe(Date.parse('2026-05-05T08:00:00Z'))
  })

  test('occurrences outside their windows stay expired-missed under latest; the newest IN-WINDOW one runs', async () => {
    const doc = makeScheduledDoc('wf_latest_window', daily({ lateRunDays: 2, catchUp: 'latest' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_latest_window', 1)

    // Restart 3 May 09:00 — five missed dues; with a 2-day window the
    // Apr 29–May 1 occurrences are OUTSIDE their windows (expired), while
    // May 2 and May 3 are still runnable. Policy latest: only May 3 runs.
    h.clock.set('2026-05-03T09:00:00Z')
    await scheduler.rebuildSchedules()

    const active = await loadActiveRun()
    expect(active?.occurrence?.id).toBe('wf_latest_window@2026-05-03T08:00:00.000Z')
    const history = await loadRunHistory()
    expect(history.filter((record) => record.state.status === 'expired-missed').map((record) => record.occurrenceId)).toEqual([
      'wf_latest_window@2026-04-29T08:00:00.000Z',
      'wf_latest_window@2026-04-30T08:00:00.000Z',
      'wf_latest_window@2026-05-01T08:00:00.000Z',
    ])
    expect(history.filter((record) => record.state.status === 'skipped-superseded').map((record) => record.occurrenceId)).toEqual([
      'wf_latest_window@2026-05-02T08:00:00.000Z',
    ])
    // The watermark still covers ALL handled dues in both partitions.
    expect((await loadScheduleWatermarks())['wf_latest_window']).toBe('2026-05-03T08:00:00.000Z')
  })

  test('a derived policy (no time-relative inputs) is latest; a previous_month input derives each', async () => {
    const plain = makeScheduledDoc('wf_derived_latest', daily({ catchUp: undefined }))
    expect(effectiveCatchUp(plain)).toBe('latest')
    const monthInput = makeScheduledDoc('wf_derived_each', daily({ catchUp: undefined }), {
      month: { type: 'month', default: 'previous_month' },
    })
    expect(effectiveCatchUp(monthInput)).toBe('each')
    // An explicit declaration always wins over the derivation.
    expect(effectiveCatchUp(makeScheduledDoc('wf_explicit', daily({ catchUp: 'each' })))).toBe('each')
  })

  test('a crash before the watermark write: a re-pass over known occurrences records nothing new', async () => {
    const doc = makeScheduledDoc('wf_known_newest', daily({ lateRunDays: 5, catchUp: 'latest' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_known_newest', 1)

    // First catch-up: Apr 29–May 2 handled under latest (May 2 runs), but
    // the watermark write is "lost" (rewound to the schedule start) — the
    // exact crash window the identity filter exists for.
    h.clock.set('2026-05-03T09:00:00Z')
    await scheduler.rebuildSchedules()
    const historyAfterFirstPass = await loadRunHistory()
    expect(historyAfterFirstPass.filter((record) => record.state.status === 'skipped-superseded')).toHaveLength(4)
    const summaryAfterFirstPass = await loadAwaySummary()
    const { saveScheduleWatermark } = await import('../lib/stores')
    await saveScheduleWatermark('wf_known_newest', '2026-04-28T12:00:00.000Z')

    await scheduler.handleWorkflowAlarm('wf_known_newest')

    // Every identity is now known (history/queue/active) — the re-pass
    // skips them in BOTH partitions: no new records, no new away items.
    expect(await loadRunHistory()).toEqual(historyAfterFirstPass)
    expect(await loadAwaySummary()).toEqual(summaryAfterFirstPass)
  })
})

/* ------------------------------------------------------------------ */
/* Away summary (task 2.3 — design decision 5)                          */
/* ------------------------------------------------------------------ */

describe('away summary (task 2.3)', () => {
  test('a catch-up pass that ran, superseded and expired occurrences records all three kinds', async () => {
    const doc = makeScheduledDoc('wf_away', daily({ lateRunDays: 2, catchUp: 'latest' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_away', 1)

    h.clock.set('2026-05-03T09:00:00Z')
    await scheduler.rebuildSchedules()

    const summary = await loadAwaySummary()
    expect(summary).not.toBeNull()
    expect(summary?.seen).toBe(false)
    // One expired (Apr 29–May 1 → three), one superseded (May 2), one ran
    // late (May 3, the enqueued run's id).
    expect(summary?.items.filter((item) => item.kind === 'expired')).toHaveLength(3)
    expect(summary?.items.filter((item) => item.kind === 'superseded')).toHaveLength(1)
    const ranLate = summary?.items.filter((item) => item.kind === 'ran-late') ?? []
    expect(ranLate).toHaveLength(1)
    expect(ranLate[0]?.workflowName).toBe('Sched wf_away')
    expect(ranLate[0]?.dueTimeIso).toBe('2026-05-03T08:00:00.000Z')
    // Every item's runId is a real recorded/enqueued run.
    const historyRunIds = new Set((await loadRunHistory()).map((record) => record.runId))
    for (const item of summary?.items.filter((candidate) => candidate.kind !== 'ran-late') ?? []) {
      expect(historyRunIds.has(item.runId)).toBe(true)
    }
    const queue = await loadRunQueue()
    expect(ranLate[0]?.runId).toBe((await loadActiveRun())?.runId ?? queue[0]?.runId)
  })

  test('an unseen summary keeps accumulating across restarts (deduped by runId); a seen one is replaced', async () => {
    const doc = makeScheduledDoc('wf_away_merge', daily({ lateRunDays: 2, catchUp: 'each' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_away_merge', 1)

    // First away period: Apr 29 missed-expired + Apr 30 and May 1 enqueued
    // late (the 09:00 restart is past May 1's 08:00 due).
    h.clock.set('2026-05-01T09:00:00Z')
    await scheduler.rebuildSchedules()
    const first = await loadAwaySummary()
    expect(first?.items).toHaveLength(3)

    // Second restart WITHOUT the panel ever being opened (two more dues):
    // the items merge, deduped by runId.
    h.clock.set('2026-05-02T09:00:00Z')
    await scheduler.rebuildSchedules()
    const merged = await loadAwaySummary()
    expect(merged?.items).toHaveLength(4)
    const runIds = merged?.items.map((item) => item.runId) ?? []
    expect(new Set(runIds).size).toBe(runIds.length)
    expect(merged?.seen).toBe(false)

    // The user opens the panel (seen flips), then a THIRD away period
    // happens: the seen summary is replaced, not merged.
    const { markAwaySummarySeen } = await import('../lib/stores')
    await markAwaySummarySeen()
    h.clock.set('2026-05-04T09:00:00Z')
    await scheduler.rebuildSchedules()
    const replaced = await loadAwaySummary()
    expect(replaced?.seen).toBe(false)
    expect(replaced?.items.map((item) => item.dueTimeIso)).toEqual(['2026-05-03T08:00:00.000Z', '2026-05-04T08:00:00.000Z'])
  })

  test('a pass where everything was already known records no away summary', async () => {
    const doc = makeScheduledDoc('wf_away_known', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_away_known', 1)
    h.clock.set('2026-05-03T09:00:00Z')
    await scheduler.rebuildSchedules()
    expect(await loadAwaySummary()).not.toBeNull()

    // A second pass over the SAME handled dues (rewound watermark): every
    // identity is known → no items → the stored summary is untouched.
    const { saveScheduleWatermark } = await import('../lib/stores')
    await saveScheduleWatermark('wf_away_known', '2026-04-28T12:00:00.000Z')
    await scheduler.handleWorkflowAlarm('wf_away_known')
    const summary = await loadAwaySummary()
    expect(summary?.items).toHaveLength(5) // 3 expired + 2 ran-late from the FIRST pass
  })
})

/* ------------------------------------------------------------------ */
/* Early check (task 6.5)                                               */
/* ------------------------------------------------------------------ */

import { loadSignInRequests } from '../lib/stores'
import { earlyCheckAlarmName, GROUPED_EMAIL_ALARM } from './signIn'
import type { SignInProbeDep } from './types'

/** A recording probe fake: every probe answers with the SAME scripted page. */
function makeProbe(page: { signal: boolean; url?: string; textVisible?: boolean }): { dep: SignInProbeDep; calls: Array<{ url: string; expected?: string }>; closedTabs: number[] } {
  const calls: Array<{ url: string; expected?: string }> = []
  const closedTabs: number[] = []
  let nextTabId = 500
  const dep: SignInProbeDep = {
    probe: async (url, expectedTextVisible) => {
      calls.push({ url, ...(expectedTextVisible !== undefined ? { expected: expectedTextVisible } : {}) })
      return {
        tabId: nextTabId++,
        url: page.url ?? url,
        signal: { present: page.signal, ...(page.signal ? { detail: 'visible input[type=password]' } : {}) },
        expectedTextVisible: expectedTextVisible === undefined ? null : (page.textVisible ?? false),
      }
    },
    close: async (tabId) => {
      closedTabs.push(tabId)
    },
  }
  return { dep, calls, closedTabs }
}

describe('early check (tasks 6.5 + 4.1): alarm placement', () => {
  test('a non-UTC trigger arms the check at 06:00 of the due DAY in that timezone — before the due time', async () => {
    const doc = makeScheduledDoc('wf_tz', daily({ cron: '30 10 * * *', timezone: 'Europe/Berlin' }))
    h.clock.set('2026-10-24T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_tz', 1)

    // The next occurrence is 10:30 Berlin on Oct 25 (fall-back day — the
    // whole morning is CET, UTC+1: 09:30Z); the early check is 06:00 BERLIN
    // on Oct 25 = 05:00Z (the day is placed by the occurrence, the hour by
    // the trigger's timezone — task 4.1's "at or after 06:00 in the
    // workflow timezone").
    expect(h.alarms.created.get(earlyCheckAlarmName('wf_tz'))?.when).toBe(Date.parse('2026-10-25T05:00:00Z'))
    // The occurrence alarm points at the due instant itself.
    expect(h.alarms.created.get('workflow:wf_tz')?.when).toBe(Date.parse('2026-10-25T09:30:00Z'))
  })

  test('a rebuild recreates the early-check alarm without user action', async () => {
    const doc = makeScheduledDoc('wf_e_re', daily({ cron: '0 8 30 * *' }))
    h.clock.set('2026-04-15T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_e_re', 1)

    const alarmsAfterRestart = new FakeAlarms()
    const schedulerAfterRestart = createScheduler({ now: () => h.clock.now(), alarms: alarmsAfterRestart, host: h.host })
    await schedulerAfterRestart.rebuildSchedules()

    expect(alarmsAfterRestart.created.get(earlyCheckAlarmName('wf_e_re'))?.when).toBe(Date.parse('2026-04-30T06:00:00Z'))
  })

  test('when the due time comes FIRST (05:00 daily), no check alarm is armed — the run IS the check', async () => {
    const doc = makeScheduledDoc('wf_due_first', daily({ cron: '0 5 * * *' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_due_first', 1)

    // 06:00 UTC on the due day is AFTER the 05:00 due instant → no alarm.
    expect(h.alarms.created.has(earlyCheckAlarmName('wf_due_first'))).toBe(false)
    expect(h.alarms.created.get('workflow:wf_due_first')?.when).toBe(Date.parse('2026-04-29T05:00:00Z'))

    // And the same rule holds on the rebuild path.
    const alarmsAfterRestart = new FakeAlarms()
    const schedulerAfterRestart = createScheduler({ now: () => h.clock.now(), alarms: alarmsAfterRestart, host: h.host })
    await schedulerAfterRestart.rebuildSchedules()
    expect(alarmsAfterRestart.created.has(earlyCheckAlarmName('wf_due_first'))).toBe(false)
  })

  test('`trigger.earlyCheck: false` arms no check alarm and clears a stale one (task 4.2)', async () => {
    const doc = makeScheduledDoc('wf_optout', daily({ earlyCheck: false }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_optout', 1)

    expect([...h.alarms.created.keys()]).toEqual(['workflow:wf_optout'])
    expect(h.alarms.created.get('workflow:wf_optout')?.when).toBe(Date.parse('2026-04-29T08:00:00Z'))

    // A version flip may leave a stale alarm behind: firing it clears it.
    h.alarms.created.set(earlyCheckAlarmName('wf_optout'), { when: 0 })
    await scheduler.handleEarlyCheck('wf_optout')
    expect(h.alarms.cleared).toContain(earlyCheckAlarmName('wf_optout'))
  })
  test('the approval’s switch arms no check either (add-ai-led-building 3.6)', async () => {
    const doc = makeScheduledDoc('wf_switched', daily({}))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await setEarlyCheckOff('wf_switched', true)
    await scheduler.scheduleWorkflow('wf_switched', 1)
    expect([...h.alarms.created.keys()]).toEqual(['workflow:wf_switched'])
    await setEarlyCheckOff('wf_switched', false)
    await scheduler.scheduleWorkflow('wf_switched', 1)
    expect(h.alarms.created.has(earlyCheckAlarmName('wf_switched'))).toBe(true)
  })

})

describe('early check (tasks 6.5 + 4.1): the probe + the grouped email', () => {
  /** The due morning for a daily 08:00 UTC trigger: after 06:00, before the due time. */
  function dueMorning(day: string): string {
    return `${day}T06:30:00Z`
  }

  test('a signed-out probe raises the early-check request and schedules the grouped email; the probe tab is closed', async () => {
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: probe.dep })
    const doc = makeScheduledDoc('wf_ec', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduled.scheduleWorkflow('wf_ec', 1)

    // The check fires on the DUE morning (Apr 29), between 06:00 and the
    // 08:00 due instant (its inputs resolve against NOW, on the probe).
    h.clock.set(dueMorning('2026-04-29'))
    await scheduled.handleEarlyCheck('wf_ec')

    expect(probe.calls).toEqual([{ url: `https://${portalDomain()}/statements`, expected: 'Statements' }])
    expect(probe.closedTabs).toHaveLength(1) // the throwaway probe tab was closed
    const requests = await loadSignInRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ site: portalDomain(), source: 'early-check', joinedRunIds: [] })
    // The debounce alarm is armed; no email was sent per-raise.
    expect(h.alarms.created.get(GROUPED_EMAIL_ALARM)?.when).toBe(Date.parse('2026-04-29T06:31:00Z'))
    expect((await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')).toHaveLength(0)
    // Re-armed for the NEXT due day's 06:00 (today's check instant is past).
    expect(h.alarms.created.get(earlyCheckAlarmName('wf_ec'))?.when).toBe(Date.parse('2026-04-30T06:00:00Z'))
  })

  test('off the due day (or before 06:00, or after the due time) the alarm probes nothing', async () => {
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: probe.dep })
    const doc = makeScheduledDoc('wf_ec_window', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduled.scheduleWorkflow('wf_ec_window', 1)

    // Not the due day (the alarm fired stale a day early).
    await scheduled.handleEarlyCheck('wf_ec_window')
    expect(probe.calls).toHaveLength(0)
    expect(await loadSignInRequests()).toHaveLength(0)

    // Due day but BEFORE 06:00 — the alarm owns the check; a stale fire now
    // must not probe either.
    h.clock.set('2026-04-29T05:00:00Z')
    await scheduled.handleEarlyCheck('wf_ec_window')
    expect(probe.calls).toHaveLength(0)

    // Due day but AFTER the due time — the run IS the check.
    h.clock.set('2026-04-29T08:05:00Z')
    await scheduled.handleEarlyCheck('wf_ec_window')
    expect(probe.calls).toHaveLength(0)
    expect(await loadSignInRequests()).toHaveLength(0)
  })

  test('a signed-in probe does nothing; a broken page (no signal, no expected text) does not raise either', async () => {
    const signedIn = makeProbe({ signal: true, textVisible: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: signedIn.dep })
    const doc = makeScheduledDoc('wf_ec_ok', daily())
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_ec_ok', 1)

    h.clock.set(dueMorning('2026-11-25'))
    await scheduled.handleEarlyCheck('wf_ec_ok')

    expect(await loadSignInRequests()).toHaveLength(0) // page fine → nothing
    expect((await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')).toHaveLength(0)

    // A DOWN page: no signal, no expected text — broken, not signed out; the
    // scheduled run will report it (task 6.1), the check raises nothing.
    // (A fresh day so the site-day claim does not swallow the probe.)
    h.clock.set(dueMorning('2026-11-26'))
    const broken = makeProbe({ signal: false })
    const withBroken = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: broken.dep })
    await withBroken.handleEarlyCheck('wf_ec_ok')
    expect(await loadSignInRequests()).toHaveLength(0)
  })

  test('two SITES signed out the same morning → ONE grouped email listing both; the scheduled run later JOINS (no second email)', async () => {
    // A signed-out portal so the scheduled run's first navigate fails into a
    // sign-in wait and JOINS the early-check request.
    const otherDomain = 'other.portal.example'
    const pages = [
      { urlPrefix: `https://${portalDomain()}/`, elements: [] as Array<Record<string, unknown>>, signInSignal: true },
      { urlPrefix: `https://${otherDomain}/`, elements: [] as Array<Record<string, unknown>>, signInSignal: true },
    ]
    const flowHarness = await makeHarness({
      pages,
      grantedOrigins: [
        `http://*.${portalDomain()}/*`,
        `https://*.${portalDomain()}/*`,
        `http://*.${otherDomain}/*`,
        `https://*.${otherDomain}/*`,
      ],
    })
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => flowHarness.clock.now(), alarms: flowHarness.alarms, host: flowHarness.host, probe: probe.dep })
    const docA = makeDoc({
      id: 'wf_g_a',
      schema: '1.0',
      version: 1,
      name: 'Sched wf_g_a',
      kind: 'fetch',
      trigger: daily(),
      permissions: { domains: [portalDomain()], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'request_sign_in' },
        { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } },
      ],
    })
    const docB = makeDoc({
      id: 'wf_g_b',
      schema: '1.0',
      version: 1,
      name: 'Sched wf_g_b',
      kind: 'fetch',
      trigger: daily(),
      permissions: { domains: [otherDomain], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: `https://${otherDomain}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
        { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } },
      ],
    })
    await flowHarness.activate(docA)
    await flowHarness.activate(docB)
    await scheduled.scheduleWorkflow('wf_g_a', 1)
    await scheduled.scheduleWorkflow('wf_g_b', 1)

    // Both morning checks fire on the due day (they raise, no per-raise email).
    flowHarness.clock.set('2026-11-25T06:30:00Z')
    await scheduled.handleEarlyCheck('wf_g_a')
    await scheduled.handleEarlyCheck('wf_g_b')
    const openRequests = await loadSignInRequests()
    expect(openRequests).toHaveLength(2)
    expect(openRequests.map((request) => request.site).sort()).toEqual([otherDomain, portalDomain()].sort())

    // The debounce alarm fires → ONE email listing BOTH sites.
    const covered = await scheduled.sendGroupedEarlyCheckEmail()
    expect(covered.sort()).toEqual([otherDomain, portalDomain()].sort())
    const emails = (await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')
    expect(emails).toHaveLength(1)
    const payload = emails[0]?.kind === 'sign-in-email' ? emails[0].payload : undefined
    expect(payload?.reason).toBe('early-check')
    expect(payload?.sites.sort()).toEqual([otherDomain, portalDomain()].sort())

    // Re-firing the grouped alarm the SAME morning sends nothing more.
    expect(await scheduled.sendGroupedEarlyCheckEmail()).toEqual([])
    expect((await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')).toHaveLength(1)

    // The scheduled run starts the next morning, finds the portal still
    // signed out, and JOINS the open request — the join never emails.
    flowHarness.clock.set('2026-11-26T08:05:00Z')
    await scheduled.handleWorkflowAlarm('wf_g_a')
    expect((await loadWaitingRuns()).length).toBe(1)
    expect((await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')).toHaveLength(1)
  })

  test('an early-check alarm for an unscheduled workflow is a silent no-op', async () => {
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: probe.dep })
    await scheduled.handleEarlyCheck('wf_never_scheduled')
    expect(probe.calls).toHaveLength(0)
    expect(await loadSignInRequests()).toHaveLength(0)
  })

  test('without a probe dep wired, the check re-arms and does nothing else', async () => {
    const doc = makeScheduledDoc('wf_noprobe', daily())
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_noprobe', 1)
    h.alarms.created.clear()

    await scheduler.handleEarlyCheck('wf_noprobe')

    expect(await loadSignInRequests()).toHaveLength(0)
    expect(h.alarms.created.get(earlyCheckAlarmName('wf_noprobe'))?.when).toBe(Date.parse('2026-11-26T06:00:00Z'))
  })
})

/* ------------------------------------------------------------------ */
/* Enablement (tasks 3.1/3.5 — design decision 6)                       */
/* ------------------------------------------------------------------ */

import { importWorkflow, recordApproval, setActiveVersion, saveSchedule, removeScheduleWatermark, saveScheduleWatermark, loadDeviceNotices, setSchedulePaused, claimEarlyCheckDay, loadEarlyCheckDays, setEarlyCheckOff } from '../lib/stores'
import { pauseWorkflowScheduleNow } from './scheduler'

const monthly = daily({ cron: '0 8 1 * *', lateRunDays: 40 })

describe('occurrences start at enablement (task 3.1/3.5)', () => {
  test('a restored monthly `each` workflow approved on a new device does not fetch backwards', async () => {
    // The workflow was backed up months ago; the new device imports
    // (restores) it and approves + schedules it on 20 May. With `each` and a
    // 40-day window, every monthly due since February would be runnable —
    // none of them may run or be recorded missed.
    const doc = makeScheduledDoc('wf_restore', monthly)
    h.clock.set('2026-05-20T09:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_restore', 1)
    await scheduler.rebuildSchedules()

    expect(await loadRunQueue()).toEqual([])
    expect(await loadActiveRun()).toBeNull()
    expect(await loadRunHistory()).toEqual([])
    // The enabledAt + watermark both sit at the approval moment, and the
    // alarm targets the FIRST due AFTER it.
    expect(await loadSchedules()).toEqual({ wf_restore: { version: 1, enabledAt: '2026-05-20T09:00:00.000Z' } })
    expect((await loadScheduleWatermarks())['wf_restore']).toBe('2026-05-20T09:00:00.000Z')
    expect(h.alarms.created.get('workflow:wf_restore')?.when).toBe(Date.parse('2026-06-01T08:00:00Z'))
  })

  test('the enabledAt clamp holds even against a stale watermark (a lost watermark never fetches backwards)', async () => {
    const doc = makeScheduledDoc('wf_clamp', monthly)
    h.clock.set('2026-05-20T09:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_clamp', 1)

    // Simulate the pre-enablement watermark surviving (a hand-restored
    // store, a partial migration): the catch-up window start is clamped to
    // `enabledAt` regardless, so the missed dues BEFORE enablement are
    // invisible — not run, not missed.
    await removeScheduleWatermark('wf_clamp')
    await saveScheduleWatermark('wf_clamp', '2026-02-01T08:00:00.000Z')
    await scheduler.rebuildSchedules()

    expect(await loadRunQueue()).toEqual([])
    expect(await loadRunHistory()).toEqual([])
    expect(await loadActiveRun()).toBeNull()
    // The next occurrence is still June — never a backwards catch-up.
    expect(h.alarms.created.get('workflow:wf_clamp')?.when).toBe(Date.parse('2026-06-01T08:00:00Z'))
  })
})

describe('paused schedules (task 3.3 — design decisions 6/7)', () => {
  test('pause clears the alarms and catches nothing up; the fire is a no-op; rebuild skips it', async () => {
    const doc = makeScheduledDoc('wf_pause', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_pause', 1)

    // Several dues missed, then the failure-driven pause (the runner calls
    // the shared helper the moment a `pause_and_notify` run finalizes).
    h.clock.set('2026-05-03T09:00:00Z')
    const paused = await pauseWorkflowScheduleNow('wf_pause', h.alarms, h.clock.now())
    expect(paused).toBe(true)
    expect(await loadSchedules()).toEqual({ wf_pause: { version: 1, enabledAt: '2026-04-28T12:00:00.000Z', paused: true } })
    expect(h.alarms.cleared).toContain('workflow:wf_pause')
    expect(h.alarms.cleared).toContain('early-check:wf_pause')
    const notices = await loadDeviceNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'schedule-paused', workflowId: 'wf_pause' })
    expect(notices[0]?.text).toContain('paused')

    // While paused: neither an alarm fire nor a rebuild handles the missed
    // dues — due times while paused are NOT occurrences.
    await scheduler.handleWorkflowAlarm('wf_pause')
    expect(await loadRunQueue()).toEqual([])
    expect(await loadRunHistory()).toEqual([])
    expect(await scheduler.rebuildSchedules()).toBe(0)

    // The shared helper is idempotent (an engine re-entry cannot double-pause).
    expect(await pauseWorkflowScheduleNow('wf_pause', h.alarms, h.clock.now())).toBe(false)
    expect(await loadDeviceNotices()).toHaveLength(1)
  })

  test('resume clears the pause, sets enabledAt and re-arms — pre-resume dues stay invisible', async () => {
    const doc = makeScheduledDoc('wf_resume', daily())
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_resume', 1)
    h.clock.set('2026-05-03T09:00:00Z')
    await pauseWorkflowScheduleNow('wf_resume', h.alarms, h.clock.now())

    // The user resumes on 5 May: enabledAt moves to NOW, so the dues missed
    // while paused (May 3–5) neither run nor are recorded missed (decision
    // 6: occurrences start at enablement — not even as expired).
    h.clock.set('2026-05-05T09:00:00Z')
    const resumed = await scheduler.resumeSchedule('wf_resume')
    expect(resumed).toBe(true)
    expect(await loadSchedules()).toEqual({ wf_resume: { version: 1, enabledAt: '2026-05-05T09:00:00.000Z' } })
    expect(await loadRunQueue()).toEqual([])
    expect(await loadRunHistory()).toEqual([])
    // Both alarms are re-armed for the NEXT occurrence (May 6).
    expect(h.alarms.created.get('workflow:wf_resume')?.when).toBe(Date.parse('2026-05-06T08:00:00Z'))
    expect(h.alarms.created.get('early-check:wf_resume')?.when).toBe(Date.parse('2026-05-06T06:00:00Z'))

    // The next due (May 6) still runs normally after the resume.
    h.clock.set('2026-05-06T08:05:00Z')
    await scheduler.handleWorkflowAlarm('wf_resume')
    expect((await loadActiveRun())?.occurrence?.id).toBe('wf_resume@2026-05-06T08:00:00.000Z')
  })

  test('resuming (or pausing) a workflow without a schedule answers honestly', async () => {
    expect(await scheduler.resumeSchedule('wf_never')).toBe(false)
    await pauseWorkflowScheduleNow('wf_never', h.alarms, h.clock.now()) // must not throw
    expect(await loadDeviceNotices()).toHaveLength(0)
  })

  test('the store helpers keep the schedule entry honest (flag flips, enabledAt moves)', async () => {
    await saveSchedule('wf_store', { version: 3, enabledAt: '2026-01-01T00:00:00.000Z' })
    expect(await setSchedulePaused('wf_store', true)).toBe(true)
    expect((await loadSchedules())['wf_store']).toEqual({ version: 3, enabledAt: '2026-01-01T00:00:00.000Z', paused: true })
    expect(await setSchedulePaused('wf_store', false, { enabledAt: '2026-02-02T00:00:00.000Z' })).toBe(true)
    expect((await loadSchedules())['wf_store']).toEqual({ version: 3, enabledAt: '2026-02-02T00:00:00.000Z' })
    expect(await setSchedulePaused('wf_missing', true)).toBe(false)
  })
})

describe('version change with a pending occurrence (task 3.2/3.5)', () => {
  test('the occurrence enqueued under v1 runs with the version current when it starts; its due-time inputs stand', async () => {
    const docV1 = makeScheduledDoc('wf_ver', daily({ cron: '0 8 30 * *', lateRunDays: 45, catchUp: 'each' }), {
      month: { type: 'month', default: 'previous_month' },
    })
    h.clock.set('2026-02-20T12:00:00Z')
    await h.activate(docV1)
    await scheduler.scheduleWorkflow('wf_ver', 1)

    // Two monthly occurrences are in their 45-day windows on 2 May: March
    // 30 STARTS (oldest first) and April 30 WAITS in the queue (its inputs
    // resolved against its DUE time: month 2026-03). While it waits, the
    // user approves v2 and schedules it.
    h.clock.set('2026-05-02T09:00:00Z')
    await scheduler.rebuildSchedules()
    expect((await loadActiveRun())?.occurrence?.id).toBe('wf_ver@2026-03-30T08:00:00.000Z')
    expect((await loadRunQueue()).map((entry) => entry.occurrence?.id)).toEqual(['wf_ver@2026-04-30T08:00:00.000Z'])

    const docV2 = makeScheduledDoc('wf_ver', daily({ cron: '0 8 30 * *', lateRunDays: 45, catchUp: 'each' }), {
      month: { type: 'month', default: 'previous_month' },
    })
    await importWorkflow(makeDoc({ ...docV2, version: 2, name: 'Sched wf_ver v2' } as unknown as Record<string, unknown>))
    await recordApproval('wf_ver', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_ver', 2)
    await scheduler.scheduleWorkflow('wf_ver', 2)

    // The v1 run finishes → the PENDING occurrence starts NOW — with the
    // CURRENT version (v2). Its due time and due-time inputs stand (month
    // 2026-03, resolved against 30 April, never re-resolved at start).
    await h.host.advanceActive({ type: 'step-completed' })
    const started = await loadActiveRun()
    expect(started?.occurrence?.id).toBe('wf_ver@2026-04-30T08:00:00.000Z')
    expect(started?.resolvedInputs['month']).toBe('2026-03')
    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadActiveRun()).toBeNull()
    expect(await loadRunQueue()).toEqual([])
  })

  test('a changed trigger applies only to due times after the new version\u2019s approval', async () => {
    const docV1 = makeScheduledDoc('wf_trigger', daily({ cron: '0 8 30 * *', lateRunDays: 5 }))
    h.clock.set('2026-04-01T12:00:00Z')
    await h.activate(docV1)
    await scheduler.scheduleWorkflow('wf_trigger', 1)

    // v2 changes the cron (30th 09:00). Approved on 20 April: the April 30
    // due is AFTER the approval → the new trigger owns it.
    h.clock.set('2026-04-20T12:00:00Z')
    const docV2 = makeScheduledDoc('wf_trigger', daily({ cron: '0 9 30 * *', lateRunDays: 5 }))
    await importWorkflow(makeDoc({ ...docV2, version: 2 } as unknown as Record<string, unknown>))
    await recordApproval('wf_trigger', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_trigger', 2)
    await scheduler.scheduleWorkflow('wf_trigger', 2)

    // The armed alarm targets the NEW trigger's next occurrence — the old
    // 08:00 instant is not owed (the approval moved the enablement past it).
    expect(h.alarms.created.get('workflow:wf_trigger')?.when).toBe(Date.parse('2026-04-30T09:00:00Z'))

    h.clock.set('2026-05-01T09:30:00Z')
    await scheduler.rebuildSchedules()
    const ids = [
      (await loadActiveRun())?.occurrence?.id,
      ...(await loadRunQueue()).map((entry) => entry.occurrence?.id),
    ].filter((id) => typeof id === 'string')
    expect(ids).toEqual(['wf_trigger@2026-04-30T09:00:00.000Z'])
    // Nothing from the OLD trigger's due instant ever ran or was missed.
    expect(ids.every((id) => id?.endsWith('09:00:00.000Z'))).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Early-check timing (task 4.1/4.3 — design decision 10)               */
/* ------------------------------------------------------------------ */

describe('early-check timing (tasks 4.1/4.3)', () => {
  test('Chrome starts at 05:30 on the due day: no probe — the 06:00 alarm owns the check', async () => {
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: probe.dep })
    const doc = makeScheduledDoc('wf_530', daily({ cron: '30 10 * * *' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduled.scheduleWorkflow('wf_530', 1)

    // First worker start of the due day is 05:30 — BEFORE 06:00.
    h.clock.set('2026-04-29T05:30:00Z')
    expect(await scheduled.rebuildSchedules()).toBe(1)
    expect(probe.calls).toHaveLength(0)
    // The alarm is placed at 06:00 local (UTC here) — before the 10:30 due.
    expect(h.alarms.created.get(earlyCheckAlarmName('wf_530'))?.when).toBe(Date.parse('2026-04-29T06:00:00Z'))

    // Chrome already runs at 06:00: the alarm fires and the check runs.
    h.clock.set('2026-04-29T06:00:00Z')
    await scheduled.handleEarlyCheck('wf_530')
    expect(probe.calls).toHaveLength(1)
  })

  test('Chrome starts at 09:00 on the due day: the first worker start IS the check', async () => {
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: probe.dep })
    const doc = makeScheduledDoc('wf_900', daily({ cron: '30 10 * * *' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(doc)
    await scheduled.scheduleWorkflow('wf_900', 1)

    // First start of the due day is 09:00 — past 06:00, before the 10:30
    // due: the rebuild itself performs the check (no waiting for a 06:00
    // alarm that Chrome slept through).
    h.clock.set('2026-04-29T09:00:00Z')
    expect(await scheduled.rebuildSchedules()).toBe(1)
    expect(probe.calls).toHaveLength(1)
    expect(await loadSignInRequests()).toHaveLength(1)
    expect(await loadSignInRequests()).toMatchObject([{ site: portalDomain(), source: 'early-check' }])
    // The site-day claim is recorded, and the alarm targets the NEXT day.
    expect((await loadEarlyCheckDays())[portalDomain()]).toBe('2026-04-29')
    expect(h.alarms.created.get(earlyCheckAlarmName('wf_900'))?.when).toBe(Date.parse('2026-04-30T06:00:00Z'))
  })

  test('two workflows on one site are due the same day: the site is checked ONCE (task 4.3)', async () => {
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: probe.dep })
    const docA = makeScheduledDoc('wf_site_a', daily({ cron: '30 10 * * *' }))
    const docB = makeScheduledDoc('wf_site_b', daily({ cron: '45 11 * * *' }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(docA)
    await h.activate(docB)
    await scheduled.scheduleWorkflow('wf_site_a', 1)
    await scheduled.scheduleWorkflow('wf_site_b', 1)

    // First start of the due day: both rebuild paths want to check, the
    // site-day claim lets exactly ONE probe through.
    h.clock.set('2026-04-29T09:00:00Z')
    expect(await scheduled.rebuildSchedules()).toBe(2)
    expect(probe.calls).toHaveLength(1)
    expect(await loadSignInRequests()).toHaveLength(1)

    // Even an explicit second fire (a stale alarm) probes nothing more.
    await scheduled.handleEarlyCheck('wf_site_b')
    expect(probe.calls).toHaveLength(1)
    expect(await loadSignInRequests()).toHaveLength(1)
  })

  test('two workflows on DIFFERENT sites are both checked; `earlyCheck: false` skips one (task 4.2/4.3)', async () => {
    const probe = makeProbe({ signal: true })
    const scheduled = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host, probe: probe.dep })
    const docA = makeScheduledDoc('wf_diff_a', daily({ cron: '30 10 * * *' }))
    const docB = makeScheduledDoc('wf_diff_b', daily({ cron: '30 10 * * *', earlyCheck: false }))
    h.clock.set('2026-04-28T12:00:00Z')
    await h.activate(docA)
    await h.activate(docB)
    await scheduled.scheduleWorkflow('wf_diff_a', 1)
    await scheduled.scheduleWorkflow('wf_diff_b', 1)

    // docB opted out: no early-check alarm, no probe for it.
    expect(h.alarms.created.has(earlyCheckAlarmName('wf_diff_b'))).toBe(false)
    h.clock.set('2026-04-29T09:00:00Z')
    expect(await scheduled.rebuildSchedules()).toBe(2)
    expect(probe.calls).toHaveLength(1)
    expect(probe.calls[0]?.url).toContain(portalDomain())
    expect((await loadEarlyCheckDays())[portalDomain()]).toBe('2026-04-29')
    expect((await loadEarlyCheckDays())[portalDomain() === docB.permissions.domains[0] ? portalDomain() : portalDomain()]).toBeDefined()
  })

  test('the site-day claim store is keyed once per site per day across workflows', async () => {
    expect(await claimEarlyCheckDay('portal.example', '2026-04-29')).toBe(true)
    expect(await claimEarlyCheckDay('portal.example', '2026-04-29')).toBe(false)
    expect(await claimEarlyCheckDay('portal.example', '2026-04-30')).toBe(true)
    expect(await claimEarlyCheckDay('other.example', '2026-04-29')).toBe(true)
    expect(await loadEarlyCheckDays()).toEqual({ 'portal.example': '2026-04-30', 'other.example': '2026-04-29' })
  })
})

describe('an occurrence while the same job still goes on (add-nested-repeats-pauses-and-live-rows 5.4)', () => {
  test('the next day\'s occurrence is skipped as a duplicate and names the earlier run', async () => {
    const doc = makeScheduledDoc('wf_pausing', daily({ lateRunDays: 3, catchUp: 'latest' }))
    h.clock.set('2026-05-01T12:00:00Z')
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_pausing', 1)
    h.clock.set('2026-05-05T07:00:00Z')
    await scheduler.rebuildSchedules() // Monday's occurrence starts a run that is still going on (a long pause)
    const first = await loadActiveRun()
    expect(first?.occurrence?.id).toBe('wf_pausing@2026-05-04T08:00:00.000Z')

    h.clock.set('2026-05-05T08:00:01Z')
    await scheduler.handleWorkflowAlarm('wf_pausing')

    expect((await loadActiveRun())?.runId).toBe(first?.runId) // no second run
    expect(await loadRunQueue()).toEqual([])
    const skipped = (await loadRunHistory()).filter((record) => record.state.status === 'skipped-duplicate')
    expect(skipped.map((record) => record.occurrenceId)).toEqual(['wf_pausing@2026-05-05T08:00:00.000Z'])
    expect(skipped[0]?.state.failure?.message).toContain(first?.runId ?? '?')
  })
})
