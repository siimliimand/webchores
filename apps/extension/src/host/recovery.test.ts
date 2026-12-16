/**
 * The extension-update recovery test (task 9.13/B3): the onInstalled wiring
 * (background.ts runs `runWorkerRecovery` on every start path) must survive
 * an UPDATE — chrome wipes every alarm but keeps storage — so a fresh
 * FakeAlarms over the SAME storage must come back with:
 *
 * - the schedules' alarms recreated WITHOUT user action (scheduler.test.ts
 *   "rebuild recreates the future alarm" pattern), and
 * - queued/waiting runs recovered (runner.test.ts "queued run survives a
 *   simulated service-worker restart" pattern).
 *
 * This is the REAL shared helper the background's onInstalled listener calls
 * (`runWorkerRecovery` from host/recovery.ts), driven over the real stores.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { loadActiveRun, loadRunQueue, loadRunHistory, loadSchedules, loadWaitingRuns } from '../lib/stores'
import { makeDoc, makeHarness, portalDomain, type HostHarness } from './fakes'
import { createScheduler } from './scheduler'
import { runWorkerRecovery } from './recovery'
import { signInExpireAlarmName } from './signIn'
import type { ScheduleTrigger } from '@bwa/workflow-schema'

let h: HostHarness

/** The signed-out statements page (waiting leg) + the dashboard (running leg). */
function pages() {
  const portal = portalDomain()
  return [
    { urlPrefix: `https://${portal}/statements`, elements: [] as Array<Record<string, unknown>>, signInSignal: true as const },
    { urlPrefix: `https://${portal}/dashboard`, elements: [{ text: 'Dashboard' }] },
    { urlPrefix: `https://${portal}/`, elements: [] as Array<Record<string, unknown>> },
  ]
}

function scheduledDoc(id: string, trigger: ScheduleTrigger) {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Recovery ${id}`,
    kind: 'fetch',
    trigger,
    permissions: { domains: [portalDomain()], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: `https://${portalDomain()}/dashboard`, expect: { textVisible: 'Dashboard' }, onFail: 'stop' },
    ],
  })
}

function twoStepDoc(id: string) {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Runner ${id}`,
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: {},
    steps: [
      { id: 'n1', type: 'navigate', url: `https://${portalDomain()}/dashboard`, expect: { textVisible: 'Dashboard' }, onFail: 'stop' },
      { id: 'n2', type: 'navigate', url: `https://${portalDomain()}/dashboard`, expect: { textVisible: 'Dashboard' }, onFail: 'stop' },
    ],
  })
}

beforeEach(async () => {
  h = await makeHarness({ pages: pages() })
  h.clock.set('2026-04-15T12:00:00Z')
})

describe('extension update (onInstalled, reason "update"): alarms wiped, storage kept', () => {
  test('the recovery wiring recreates the schedule alarms AND recovers the queued + waiting runs', async () => {
    // 1. A scheduled workflow: its alarms exist pre-update and die with it.
    const scheduled = scheduledDoc('wf_rec_sched', { type: 'schedule', cron: '0 8 30 * *', timezone: 'UTC', lateRunDays: 2 })
    await h.activate(scheduled)
    const schedulerBefore = createScheduler({ now: () => h.clock.now(), alarms: h.alarms, host: h.host })
    await schedulerBefore.scheduleWorkflow('wf_rec_sched', 1)
    expect(h.alarms.created.get('workflow:wf_rec_sched')?.when).toBe(Date.parse('2026-04-30T08:00:00Z'))

    // 2. A sign-in run waits (keeps its tab). It is an ON-DEMAND run: no
    // occurrence → no late-run window → NO expiry alarm, ever (task 4.1 of
    // fix-offline-and-recorder-review). The occurrence-bearing recovery
    // re-arm lives in signInFlow.test.ts ("a worker restart RE-ARMS the
    // expiry alarms from the persisted waiting runs").
    const waiting = makeDoc({
      id: 'wf_rec_wait',
      schema: '1.0',
      version: 1,
      name: 'Waiter',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'request_sign_in' },
      ],
    })
    await h.activate(waiting)
    const waited = await h.host.runOnDemand('wf_rec_wait')
    const waitRunId = waited.ok ? waited.runId : ''
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual([waitRunId])
    expect(h.alarms.created.get(signInExpireAlarmName(waitRunId))).toBeUndefined()

    // 3. A two-step run occupies the slot (tab open) with a run queued behind it.
    const runner = twoStepDoc('wf_rec_runner')
    const queuedDoc = twoStepDoc('wf_rec_queued')
    await h.activate(runner)
    await h.activate(queuedDoc)
    const started = await h.host.runOnDemand('wf_rec_runner')
    const activeRunId = started.ok ? started.runId : ''
    expect((await loadActiveRun())?.runId).toBe(activeRunId)
    await h.host.enqueue(h.entryFor(queuedDoc, 'run-rec-next'))
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-rec-next'])
    // The adapter "opened" the run's page → the persisted registry knows the tab.
    await h.host.automation.openTab(`https://${portalDomain()}/dashboard`, activeRunId)

    // --- EXTENSION UPDATE: fresh alarms (all wiped), same storage + browser ---
    // One post-update alarm store for BOTH the scheduler and the revived
    // host — exactly the real update, where everything shares chrome.alarms.
    const revived = await makeHarness({ pages: h.pages, storage: h.driver, browser: h.browser })
    const alarmsAfterUpdate = revived.alarms
    const schedulerAfterUpdate = createScheduler({ now: () => h.clock.now(), alarms: alarmsAfterUpdate, host: revived.host })
    expect(alarmsAfterUpdate.created.get('workflow:wf_rec_sched')).toBeUndefined() // wiped, as on a real update
    expect(await loadSchedules()).toEqual({ wf_rec_sched: { version: 1, enabledAt: '2026-04-15T12:00:00.000Z' } }) // the schedule intent survived

    // THE onInstalled WIRING (host/recovery.ts — the exact helper the
    // listener calls): rebuild schedules, then recover runs.
    const result = await runWorkerRecovery({ scheduler: schedulerAfterUpdate, host: revived.host })

    // The schedule's alarms are recreated WITHOUT user action.
    expect(result.rebuilt).toBe(1)
    expect(alarmsAfterUpdate.created.get('workflow:wf_rec_sched')?.when).toBe(Date.parse('2026-04-30T08:00:00Z'))
    expect(alarmsAfterUpdate.created.get('early-check:wf_rec_sched')?.when).toBe(Date.parse('2026-04-30T06:00:00Z'))

    // Runs recovered: the waiting run stays waiting with still NO expiry
    // alarm (on-demand — it never expires by itself); the active run
    // resumed (tab alive) and finished; the queued run started.
    expect(result.resumed).toBe(1)
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual([waitRunId])
    expect(alarmsAfterUpdate.created.get(signInExpireAlarmName(waitRunId))).toBeUndefined()
    expect((await loadRunQueue())).toHaveLength(0)
    expect((await loadActiveRun())?.runId).toBe('run-rec-next')
    expect((await loadRunHistory()).find((record) => record.runId === activeRunId)?.state.status).toBe('succeeded')
  })
})

describe('runWorkerRecovery onSchedulesRebuilt', () => {
  test('fires after the rebuild settles and before run recovery, even when the rebuild fails', async () => {
    const order: string[] = []
    const scheduler = {
      rebuildSchedules: async () => {
        order.push('rebuild')
        throw new Error('boom')
      },
    }
    const host = {
      recoverRuns: async () => {
        order.push('recover')
        return 0
      },
    }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    await runWorkerRecovery({ scheduler, host }, { onSchedulesRebuilt: () => order.push('rebuilt') })
    quiet.mockRestore()
    expect(order).toEqual(['rebuild', 'rebuilt', 'recover'])
  })
})
