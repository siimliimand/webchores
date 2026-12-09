/**
 * The schedule-registration sync's unit tests (task 9.13/A2): fake alarms +
 * fake fetch + the REAL stores over MemoryDriver. Covered: the payload
 * builder (full set, verbatim trigger, unapproved/unschedulable strays
 * omitted), the disable→omit and delete→omit legs (absent → withdrawn
 * server-side — the missing leg of "a disabled workflow produces no
 * missed-run email"), the persisted dirty flag retrying on the cadence
 * alarm, success clearing dirty + error, unpaired skips, and the
 * arm-if-absent 30 s debounce.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { FetchLike, SyncSchedulesWirePayload } from '../lib/backend'
import { ACCOUNT_DELETED_NOTICE } from '../lib/backend'
import { loadSchedules, loadSettings, saveSchedule, updateSettings, type WorkflowStore } from '../lib/stores'
import {
  SCHEDULES_SYNC_ALARM,
  SCHEDULES_SYNC_DEBOUNCE_MS,
  SCHEDULES_SYNC_INTERVAL_MS,
  SCHEDULES_SYNC_SOON_ALARM,
  buildSchedulesPayload,
  createScheduleSync,
  type ScheduleSync,
  type ScheduleSyncOutcome,
} from './schedule-sync'
import { FakeAlarms, makeDoc } from './fakes'
import type { WorkflowDocument } from '@bwa/workflow-schema'

/* ------------------------------------------------------------------ */
/* Fakes + fixtures                                                     */
/* ------------------------------------------------------------------ */

class FakeFetch {
  readonly calls: Array<{ url: string; init?: RequestInit }> = []

  constructor(private readonly handler: (call: { url: string; init?: RequestInit }, nth: number) => Response | Promise<Response>) {}

  readonly fetch: FetchLike = async (url, init) => {
    const call = { url, init }
    const nth = this.calls.length
    this.calls.push(call)
    return this.handler(call, nth)
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** An approved, scheduled workflow record (as the panel's flow would leave it). */
async function seedScheduledWorkflow(id: string, trigger: WorkflowDocument['trigger']): Promise<void> {
  const doc = makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Sched ${id}`,
    kind: 'fetch',
    ...(trigger !== undefined ? { trigger } : {}),
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' }, onFail: 'stop' },
    ],
  })
  const { importWorkflow, recordApproval, setActiveVersion } = await import('../lib/stores')
  await importWorkflow(doc)
  await recordApproval(id, 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
  await setActiveVersion(id, 1)
  await saveSchedule(id, { version: 1 })
}

const DAILY_TRIGGER = { type: 'schedule' as const, cron: '0 8 * * *', timezone: 'UTC', lateRunDays: 2 }

/* ------------------------------------------------------------------ */
/* Harness                                                              */
/* ------------------------------------------------------------------ */

interface SyncHarness {
  clock: FakeClock
  alarms: FakeAlarms
  sync: ScheduleSync
  fetch: FakeFetch
  respond(handler: (call: { url: string; init?: RequestInit }, nth: number) => Response | Promise<Response>): void
}

let t: SyncHarness

async function pair(): Promise<void> {
  await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.test' })
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  const clock = new FakeClock('2026-11-25T08:00:00.000Z')
  const alarms = new FakeAlarms()
  const fetch = new FakeFetch(() => jsonResponse(200, { ok: true }))
  const sync = createScheduleSync({ now: () => clock.now(), alarms, fetch: fetch.fetch })
  t = {
    clock,
    alarms,
    sync,
    fetch,
    respond(handler) {
      const nextFetch = new FakeFetch(handler)
      t.fetch = nextFetch
      t.sync = createScheduleSync({ now: () => t.clock.now(), alarms: t.alarms, fetch: nextFetch.fetch })
    },
  }
})

/* ------------------------------------------------------------------ */
/* The payload builder                                                  */
/* ------------------------------------------------------------------ */

describe('buildSchedulesPayload', () => {
  test('the schedules store IS the full state: every scheduled workflow, trigger verbatim, withdrawn empty', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await seedScheduledWorkflow('wf_other', { type: 'schedule', cron: '30 12 * * 1', timezone: 'Europe/Berlin', lateRunHours: 6 })
    const { loadWorkflows } = await import('../lib/stores')
    const payload = buildSchedulesPayload(await loadWorkflows(), await loadSchedules())

    expect(payload.withdrawn).toEqual([])
    expect(payload.schedules.map((s) => s.workflowClientId).sort()).toEqual(['wf_daily', 'wf_other'])
    const daily = payload.schedules.find((s) => s.workflowClientId === 'wf_daily')
    expect(daily).toMatchObject({ workflowName: 'Sched wf_daily', workflowVersion: 1 })
    // The trigger JSON goes over the wire EXACTLY as stored (the backend
    // re-validates with the shared scheduleTriggerSchema).
    expect(daily?.trigger).toEqual(DAILY_TRIGGER)
    const other = payload.schedules.find((s) => s.workflowClientId === 'wf_other')
    expect(other?.trigger).toEqual({ type: 'schedule', cron: '30 12 * * 1', timezone: 'Europe/Berlin', lateRunHours: 6 })
  })

  test('a disabled (unscheduled) workflow is OMITTED — absence withdraws it server-side', async () => {
    await seedScheduledWorkflow('wf_disabled', DAILY_TRIGGER)
    await seedScheduledWorkflow('wf_still', DAILY_TRIGGER)
    // The user unschedules wf_disabled: the entry leaves the store.
    const { removeSchedule } = await import('../lib/stores')
    await removeSchedule('wf_disabled')

    const { loadWorkflows } = await import('../lib/stores')
    const payload = buildSchedulesPayload(await loadWorkflows(), await loadSchedules())
    expect(payload.schedules.map((s) => s.workflowClientId)).toEqual(['wf_still'])
  })

  test('a deleted workflow (record gone) is omitted even if a schedule entry lingered', async () => {
    await seedScheduledWorkflow('wf_gone', DAILY_TRIGGER)
    // Simulate deletion: remove the workflow record from the store, leave the schedule entry behind.
    const driverAny = await import('../lib/storage')
    const stored = (await driverAny.getStorageDriver().get<WorkflowStore>('workflows')) ?? {}
    delete stored['wf_gone']
    await driverAny.getStorageDriver().set('workflows', stored)

    const { loadWorkflows } = await import('../lib/stores')
    const payload = buildSchedulesPayload(await loadWorkflows(), await loadSchedules())
    expect(payload.schedules).toEqual([])
  })

  test('a schedule entry without an approval is never registered', async () => {
    await seedScheduledWorkflow('wf_stray', DAILY_TRIGGER)
    // Strip the approval record (a corrupted store must not register unapproved work).
    const driverAny = await import('../lib/storage')
    const { STORAGE_KEYS, loadWorkflows } = await import('../lib/stores')
    const stored = (await driverAny.getStorageDriver().get<WorkflowStore>(STORAGE_KEYS.workflows)) ?? {}
    const record = stored['wf_stray']
    if (record !== undefined) delete record.approvals[1]
    await driverAny.getStorageDriver().set(STORAGE_KEYS.workflows, stored)

    const payload = buildSchedulesPayload(await loadWorkflows(), await loadSchedules())
    expect(payload.schedules).toEqual([])
  })

  test('an empty schedule store builds an honest empty payload (full withdraw)', async () => {
    const { loadWorkflows } = await import('../lib/stores')
    const payload = buildSchedulesPayload(await loadWorkflows(), await loadSchedules())
    expect(payload).toEqual({ schedules: [], withdrawn: [] })
  })
})

/* ------------------------------------------------------------------ */
/* The dirty-flag retry lifecycle                                       */
/* ------------------------------------------------------------------ */

describe('the sync lifecycle', () => {
  test('a mutation marks the PERSISTED dirty flag and arms the 30 s debounce', async () => {
    t.sync.onSchedulesChanged()
    // Let the fire-and-forget mutation settle.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await loadSettings()).schedulesDirty).toBe(true)
    expect(t.alarms.created.get(SCHEDULES_SYNC_SOON_ALARM)?.when).toBe(t.clock.now().getTime() + SCHEDULES_SYNC_DEBOUNCE_MS)
  })

  test('the debounce is arm-if-absent: a burst never postpones it', async () => {
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const armed = t.alarms.created.get(SCHEDULES_SYNC_SOON_ALARM)?.when
    t.clock.advance(10_000)
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(t.alarms.created.get(SCHEDULES_SYNC_SOON_ALARM)?.when).toBe(armed)
  })

  test('an unpaired device skips the push and KEEPS the dirty flag (the pair-then-sync path delivers)', async () => {
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const outcome = await t.sync.pushNow()
    expect(outcome).toEqual({ outcome: 'unpaired' })
    expect(t.fetch.calls).toHaveLength(0)
    expect((await loadSettings()).schedulesDirty).toBe(true)
  })

  test('a clean device pushes nothing (the server already holds its exact state)', async () => {
    await pair()
    const outcome = await t.sync.pushNow()
    expect(outcome).toEqual({ outcome: 'clean' })
    expect(t.fetch.calls).toHaveLength(0)
  })

  test('the cadence alarm retries the dirty flag, pushes the full state and clears dirty + error', async () => {
    await pair()
    await seedScheduledWorkflow('wf_retry', DAILY_TRIGGER)
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const outcome = await t.sync.handleSyncAlarm(SCHEDULES_SYNC_ALARM)

    expect(outcome).toEqual({ outcome: 'synced', registered: 1 })
    expect(t.fetch.calls).toHaveLength(1)
    expect(t.fetch.calls[0]?.url).toBe('https://backend.test/api/v1/sync/schedules')
    const headers = t.fetch.calls[0]?.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer tok-1')
    const body = JSON.parse(String(t.fetch.calls[0]?.init?.body)) as SyncSchedulesWirePayload
    expect(body.schedules.map((s) => s.workflowClientId)).toEqual(['wf_retry'])
    expect(body.withdrawn).toEqual([])
    expect((await loadSettings()).schedulesDirty).toBe(false)
    expect((await loadSettings()).schedulesSyncError).toBeUndefined()
    // The 15-minute cadence re-arms AFTER the attempt.
    expect(t.alarms.created.get(SCHEDULES_SYNC_ALARM)?.when).toBe(t.clock.now().getTime() + SCHEDULES_SYNC_INTERVAL_MS)
  })

  test('a failed push persists the honest error and stays dirty; the next alarm retries', async () => {
    await pair()
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => {
      throw new TypeError('fetch failed')
    })

    const outcome = await t.sync.handleSyncAlarm(SCHEDULES_SYNC_ALARM)
    expect(outcome?.outcome).toBe('failed')
    expect((outcome as Extract<ScheduleSyncOutcome, { outcome: 'failed' }>).reason).toBe('network')
    expect((await loadSettings()).schedulesDirty).toBe(true)
    expect((await loadSettings()).schedulesSyncError).toContain('could not be reached')
    expect(t.alarms.created.get(SCHEDULES_SYNC_ALARM)?.when).toBe(t.clock.now().getTime() + SCHEDULES_SYNC_INTERVAL_MS)

    // The network heals: the retry succeeds and clears both.
    t.respond(() => jsonResponse(200, { ok: true }))
    const retried = await t.sync.handleSyncAlarm(SCHEDULES_SYNC_ALARM)
    expect(retried).toEqual({ outcome: 'synced', registered: 0 })
    expect((await loadSettings()).schedulesDirty).toBe(false)
    expect((await loadSettings()).schedulesSyncError).toBeUndefined()
  })

  test('a 400 (trigger-shape drift) is a named failure that keeps the flag dirty', async () => {
    await pair()
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => jsonResponse(400, { error: 'validation-error' }))

    const outcome = await t.sync.handleSyncAlarm(SCHEDULES_SYNC_ALARM)
    expect(outcome?.outcome).toBe('failed')
    expect((outcome as Extract<ScheduleSyncOutcome, { outcome: 'failed' }>).reason).toBe('bad-request')
    expect((await loadSettings()).schedulesSyncError).toContain('malformed')
    expect((await loadSettings()).schedulesDirty).toBe(true)
  })

  test('a 401 revocation clears the token, sets paired false and keeps the flag for the next pairing', async () => {
    await pair()
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => jsonResponse(401, { error: 'device-not-found' }))

    const outcome = await t.sync.handleSyncAlarm(SCHEDULES_SYNC_ALARM)
    expect(outcome).toEqual({ outcome: 'unauthorized' })
    const settings = await loadSettings()
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.paired).toBe(false)
    expect(settings.schedulesSyncError).toContain('revoked')
    expect(settings.schedulesDirty).toBe(true)
  })

  test('a 410 (account deleted) clears the token, sets paired false and flags the deletion', async () => {
    await pair()
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => jsonResponse(410, { error: 'account-deleted' }))

    const outcome = await t.sync.handleSyncAlarm(SCHEDULES_SYNC_ALARM)
    expect(outcome).toEqual({ outcome: 'account-deleted' })
    const settings = await loadSettings()
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.paired).toBe(false)
    expect(settings.accountDeleted).toBe(true)
    expect(settings.accountDeletedNoticeSeen).toBe(false)
    expect(settings.schedulesSyncError).toBe(ACCOUNT_DELETED_NOTICE)
    expect(settings.schedulesDirty).toBe(true) // local state untouched — stays for a later pairing
  })

  test('a mutation DURING an in-flight push is not clobbered by the success-clear', async () => {
    await pair()
    await seedScheduledWorkflow('wf_race', DAILY_TRIGGER)
    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The push hangs until the test releases it — a mutation lands mid-flight.
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    t.respond(async () => {
      await gate
      return jsonResponse(200, { ok: true })
    })

    const inFlight = t.sync.pushNow()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.sync.onSchedulesChanged() // the mutation while the push is in the air
    await new Promise((resolve) => setTimeout(resolve, 0))
    release()
    expect((await inFlight).outcome).toBe('synced')
    // The post-success mutation's dirty flag must SURVIVE the success-clear.
    expect((await loadSettings()).schedulesDirty).toBe(true)
  })

  test('a foreign alarm is not ours (null)', async () => {
    expect(await t.sync.handleSyncAlarm('workflow:wf_1')).toBeNull()
    expect(await t.sync.handleSyncAlarm('outbox-flush')).toBeNull()
    expect(t.fetch.calls).toHaveLength(0)
  })

  test('worker start re-arms the cadence and pushes only when dirty', async () => {
    await pair()
    const clean = await t.sync.onWorkerStart()
    expect(clean).toEqual({ outcome: 'clean' })
    expect(t.fetch.calls).toHaveLength(0)
    expect(t.alarms.created.get(SCHEDULES_SYNC_ALARM)?.when).toBe(t.clock.now().getTime() + SCHEDULES_SYNC_INTERVAL_MS)

    t.sync.onSchedulesChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const dirty = await t.sync.onWorkerStart()
    expect(dirty).toEqual({ outcome: 'synced', registered: 0 })
    expect(t.fetch.calls).toHaveLength(1)
  })

  test('a forced push (pairing) runs even when clean', async () => {
    await pair()
    await seedScheduledWorkflow('wf_initial', DAILY_TRIGGER)
    const outcome = await t.sync.pushNow({ force: true })
    expect(outcome).toEqual({ outcome: 'synced', registered: 1 })
    expect(t.fetch.calls).toHaveLength(1)
  })
})

/* ------------------------------------------------------------------ */
/* Withdrawals in the schedules response (task 5.2, design decision 8)  */
/* ------------------------------------------------------------------ */

describe('withdrawn workflows in the schedules response', () => {
  test('a stale payload naming a moved schedule: the entry is disabled locally, noticed, and the next push omits it (the ack)', async () => {
    await seedScheduledWorkflow('wf_moved', DAILY_TRIGGER)
    await pair()
    t.respond(() =>
      jsonResponse(200, {
        ok: true,
        withdrawnWorkflows: [{ clientId: 'wf_moved', name: 'Sched wf_moved', withdrawnAtIso: '2026-11-25T08:30:00.000Z' }],
      }),
    )
    await updateSettings({ schedulesDirty: true })

    const outcome = await t.sync.pushNow()

    expect(outcome).toEqual({ outcome: 'synced', registered: 1 })
    // The local schedule is GONE — the next payload omits it, which is the
    // backend's ack condition.
    expect(await loadSchedules()).toEqual({})
    expect(t.alarms.cleared).toContain('workflow:wf_moved')
    expect(t.alarms.cleared).toContain('early-check:wf_moved')
    // The side panel notice names the workflow.
    const { loadDeviceNotices } = await import('../lib/stores')
    expect(await loadDeviceNotices()).toMatchObject([{ kind: 'withdrawn', workflowId: 'wf_moved', workflowName: 'Sched wf_moved' }])
    // The withdrawal re-marked dirty (generation bump): the ack push follows.
    // (The hook is fire-and-forget by contract — flush its writes first.)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect((await loadSettings()).schedulesDirty).toBe(true)
  })

  test('an empty withdrawnWorkflows list changes nothing', async () => {
    await seedScheduledWorkflow('wf_stays', DAILY_TRIGGER)
    await pair()
    await updateSettings({ schedulesDirty: true })
    const outcome = await t.sync.pushNow()
    expect(outcome).toEqual({ outcome: 'synced', registered: 1 })
    expect(await loadSchedules()).toEqual({ wf_stays: { version: 1 } })
    const { loadDeviceNotices } = await import('../lib/stores')
    expect(await loadDeviceNotices()).toEqual([])
  })

  test('a paused schedule is OMITTED from the payload (task 3.3: no armed alarm, no server-side schedule)', async () => {
    await seedScheduledWorkflow('wf_paused', DAILY_TRIGGER)
    const { setSchedulePaused } = await import('../lib/stores')
    await setSchedulePaused('wf_paused', true)
    const { loadWorkflows } = await import('../lib/stores')
    const payload = buildSchedulesPayload(await loadWorkflows(), await loadSchedules())
    expect(payload.schedules).toEqual([])
  })
})
