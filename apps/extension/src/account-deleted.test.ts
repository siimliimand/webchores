/**
 * The spec scenario of add-account-data-rights (tasks 3.1 + 3.2): a PAIRED
 * device whose account was deleted on the backend. The device-auth path
 * answers the next device call with `410 { error: 'account-deleted' }`; the
 * extension must then:
 *
 * - clear its pairing (the 410 branch in every sync loop — the unpaired
 *   no-op IS the stop-calling mechanism, so nothing new was invented),
 * - make ZERO further backend calls — the fetch spy answers the FIRST call
 *   with the pinned 410 and THROWS on every later call, and the call record
 *   names the one endpoint that was hit,
 * - keep ALL local state (schedules, watermarks, alarms, run history), and
 * - still run a scheduled workflow to completion locally when its alarm
 *   fires, the result parked in the local outbox undelivered — which is
 *   fine: a later pairing would flush it (the pair-then-flush path).
 *
 * Same recipe as local-only.test.ts: the REAL stores over MemoryDriver, the
 * REAL host over FakePageAdapter, FakeAlarms, a fake clock.
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'
import type { FetchLike } from './lib/backend'
import { ACCOUNT_DELETED_NOTICE } from './lib/backend'
import { isPairedSettings, isRunResultOutboxEntry, loadActiveRun, loadResultOutbox, loadRunHistory, loadScheduleWatermarks, loadSchedules, loadSettings, updateSettings } from './lib/stores'
import { FakeAlarms, makeDoc, makeHarness, portalDomain } from './host/fakes'
import { createScheduler, type Scheduler } from './host/scheduler'
import { createDelivery } from './host/delivery'
import { createHeartbeat } from './host/heartbeat'
import { createScheduleSync } from './host/schedule-sync'
import { createBackupSync } from './host/backup-sync'

/* ------------------------------------------------------------------ */
/* The 410-then-silent fetch spy                                        */
/* ------------------------------------------------------------------ */

/**
 * Answers the FIRST device call with the backend's `410 account-deleted`
 * (JSON body, exactly the contract) and THROWS on every call after — a
 * violation fails the driving step loudly, not just the trailing assertion.
 * Every call is RECORDED so the final enumeration can name the endpoint.
 */
class DeletedAccountFetch {
  readonly calls: Array<{ url: string; init?: RequestInit }> = []
  private answered = false

  readonly fetch: FetchLike = async (url, init) => {
    this.calls.push({ url, init })
    if (!this.answered) {
      this.answered = true
      return new Response(JSON.stringify({ error: 'account-deleted' }), {
        status: 410,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`ACCOUNT-DELETED VIOLATION: a backend call went out to ${url} after the 410 cleared the pairing`)
  }
}

let spy: DeletedAccountFetch
let originalFetch: typeof globalThis.fetch

beforeEach(() => {
  originalFetch = globalThis.fetch
  spy = new DeletedAccountFetch()
  // The ambient seam too (the backend client's fallback when a loop is
  // wired without an injected fetch — belt and braces).
  globalThis.fetch = spy.fetch as unknown as typeof globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

/* ------------------------------------------------------------------ */
/* Fixtures                                                             */
/* ------------------------------------------------------------------ */

/** Mirrors local-only.test.ts's trigger (catch-up 'latest' is the derived default). */
const daily = (overrides: Partial<ScheduleTrigger> = {}): ScheduleTrigger => ({
  type: 'schedule',
  cron: '0 8 * * *',
  timezone: 'UTC',
  lateRunDays: 2,
  catchUp: 'latest',
  ...overrides,
})

/** Navigate + assert: a read-only two-step doc, no optional permissions. */
function makeScheduledFetchDoc(id: string, trigger: ScheduleTrigger): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Sched ${id}`,
    kind: 'fetch',
    trigger,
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
      { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } },
    ],
  })
}

/* ------------------------------------------------------------------ */
/* The scenario                                                         */
/* ------------------------------------------------------------------ */

describe('a paired device whose account was deleted (add-account-data-rights)', () => {
  test('the 410 clears the pairing once, every later loop stays silent, and the scheduled run still fires locally', async () => {
    // The host harness owns the fresh MemoryDriver storage; pairing is
    // pre-set in storage afterwards (a device that has been running).
    const h = await makeHarness()
    await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.test' })
    expect(isPairedSettings(await loadSettings())).toBe(true)

    const alarms = new FakeAlarms()
    const schedulesSync = createScheduleSync({ now: () => h.clock.now(), alarms, fetch: spy.fetch, backendUrl: 'https://backend.test' })
    const backupSync = createBackupSync({ now: () => h.clock.now(), alarms, fetch: spy.fetch, backendUrl: 'https://backend.test' })
    const heartbeat = createHeartbeat({ now: () => h.clock.now(), alarms, fetch: spy.fetch, backendUrl: 'https://backend.test' })
    const delivery = createDelivery({ now: () => h.clock.now(), alarms, fetch: spy.fetch, backendUrl: 'https://backend.test' })
    const scheduler: Scheduler = createScheduler({ now: () => h.clock.now(), alarms, host: h.host, onSchedulesChanged: () => schedulesSync.onSchedulesChanged() })

    // Both full-state pushes are pending — they would contact the backend
    // on their worker-start paths if the device were still paired.
    await updateSettings({ schedulesDirty: true, backupDirty: true })

    // Worker start: the heartbeat contact is the FIRST device call — the
    // deleted account answers 410 and the loop clears the pairing.
    expect(await heartbeat.onWorkerStart()).toEqual({ outcome: 'account-deleted' })
    expect(spy.calls).toHaveLength(1)
    expect(spy.calls[0]?.url).toContain('/api/v1/sync/heartbeat')

    // The pairing is cleared, the deletion flagged for the panel's one-time
    // notice, and the honest text recorded.
    const settings = await loadSettings()
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.paired).toBe(false)
    expect(settings.accountDeleted).toBe(true)
    expect(settings.accountDeletedNoticeSeen).toBe(false)
    expect(settings.heartbeatError).toBe(ACCOUNT_DELETED_NOTICE)
    expect(isPairedSettings(await loadSettings())).toBe(false)

    // The other loops' worker-start attempts answer the unpaired no-op —
    // zero further calls (the spy has thrown on any second call; the call
    // record proves none happened).
    expect(await schedulesSync.onWorkerStart()).toEqual({ outcome: 'unpaired' })
    expect(await backupSync.onWorkerStart()).toEqual({ outcome: 'unpaired' })
    expect(await delivery.flushNow()).toEqual({ outcome: 'unpaired' })
    expect(spy.calls).toHaveLength(1)

    // ---- Local life goes on -----------------------------------------
    // The user creates a schedule (the on-device store + watermark + alarms;
    // the registration-sync dirty flag it marks stays — harmless unpaired).
    h.clock.set('2026-11-25T12:00:00Z')
    const doc = makeScheduledFetchDoc('wf_local', daily())
    await h.activate(doc)
    await scheduler.scheduleWorkflow('wf_local', 1)
    expect(await loadSchedules()).toEqual({ wf_local: { version: 1, enabledAt: '2026-11-25T12:00:00.000Z' } })
    expect((await loadScheduleWatermarks())['wf_local']).toBe('2026-11-25T12:00:00.000Z')
    expect(alarms.created.get('workflow:wf_local')?.when).toBe(Date.parse('2026-11-26T08:00:00Z'))
    expect(spy.calls).toHaveLength(1)

    // The alarm fires the next morning; the run completes locally.
    h.clock.set('2026-11-26T08:00:05Z')
    await scheduler.handleWorkflowAlarm('wf_local')
    expect((await loadActiveRun())?.occurrence?.id).toBe('wf_local@2026-11-26T08:00:00.000Z')
    await h.host.advanceActive({ type: 'step-completed' })
    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadActiveRun()).toBeNull()
    const succeeded = (await loadRunHistory()).filter((record) => record.state.status === 'succeeded')
    expect(succeeded).toHaveLength(1)
    expect(succeeded[0]?.occurrenceId).toBe('wf_local@2026-11-26T08:00:00.000Z')

    // The run result sits in the local outbox, undelivered — fine: the
    // flush attempt answers the unpaired no-op and the entry stays queued.
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.workflowId).toBe('wf_local')
    expect(await delivery.flushNow()).toEqual({ outcome: 'unpaired' })
    expect((await loadResultOutbox()).filter(isRunResultOutboxEntry)).toHaveLength(1)

    // Exactly ONE backend call ever went out: the heartbeat that got the 410.
    expect(spy.calls).toHaveLength(1)
    expect(spy.calls[0]?.url).toContain('/api/v1/sync/heartbeat')
  })
})
