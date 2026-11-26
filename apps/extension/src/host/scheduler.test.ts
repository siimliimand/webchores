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
import { loadActiveRun, loadResultOutbox, loadRunHistory, loadRunQueue, loadScheduleWatermarks, loadSchedules } from '../lib/stores'
import { FakeAlarms, makeDoc, makeHarness, portalDomain, type HostHarness } from './fakes'
import { createScheduler, parseWorkflowAlarmName, workflowAlarmName, type Scheduler } from './scheduler'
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

const daily = (overrides: Partial<ScheduleTrigger> = {}): ScheduleTrigger => ({
  type: 'schedule',
  cron: '0 8 * * *',
  timezone: 'UTC',
  lateRunDays: 2,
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

    expect(await loadSchedules()).toEqual({ wf_sched: { version: 1 } })
    const watermarks = await loadScheduleWatermarks()
    expect(Date.parse(watermarks['wf_sched'] ?? '')).toBe(Date.parse('2026-04-28T12:00:00Z'))
    // One alarm, named workflow:<id>, at the next 08:00 due instant.
    expect([...h.alarms.created.keys()]).toEqual(['workflow:wf_sched'])
    expect(h.alarms.created.get('workflow:wf_sched')?.when).toBe(Date.parse('2026-04-29T08:00:00Z'))
  })

  test('unscheduleWorkflow removes the alarm, the schedule entry and the watermark', async () => {
    const doc = makeScheduledDoc('wf_uns', daily())
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_uns', 1)
    expect([...h.alarms.created.keys()]).toEqual(['workflow:wf_uns'])

    await scheduler.unscheduleWorkflow('wf_uns', 1)

    expect(await loadSchedules()).toEqual({})
    expect(await loadScheduleWatermarks()).toEqual({})
    expect(h.alarms.cleared).toEqual(['workflow:wf_uns'])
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
    const outbox = await loadResultOutbox()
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
