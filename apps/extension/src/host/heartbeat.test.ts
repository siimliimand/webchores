/**
 * The device heartbeat's unit tests (task 2.2 — design decision 1 of
 * add-offline-aware-scheduling; the alarm-reading payload per
 * fix-offline-and-recorder-review design decision 1): the payload builder
 * (reads the ALARMS Chrome holds — armed schedules report the alarm's
 * `scheduledTime`, schedules without one land in `missing`), the unpaired
 * no-op, the paired POST carrying exactly `{ nextDue: [...], missing: [...] }`,
 * the `200 { withdrawnWorkflows }` success vs the typed failures
 * (harden-run-correctness task 5.2 tests the withdrawal duty), the persisted
 * `heartbeatError` (cleared on success), the 401 revocation, the worker-start
 * arming of the 15-minute PERIODIC alarm, and the post-contact re-arm of the
 * reported-missing schedules. Fake alarms + fake fetch + the REAL stores over
 * MemoryDriver — the schedule-sync.test harness pattern.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { FetchLike } from '../lib/backend'
import { ACCOUNT_DELETED_NOTICE, BackendError } from '../lib/backend'
import { loadDeviceNotices, loadSchedules, loadSettings, saveSchedule, updateSettings } from '../lib/stores'
import { HEARTBEAT_ALARM, HEARTBEAT_INTERVAL_MINUTES, buildHeartbeatNextDue, createHeartbeat, type Heartbeat, type HeartbeatOutcome } from './heartbeat'
import { FakeAlarms, makeDoc } from './fakes'
import type { ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'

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
async function seedScheduledWorkflow(id: string, trigger: ScheduleTrigger): Promise<WorkflowDocument> {
  const doc = makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Sched ${id}`,
    kind: 'fetch',
    trigger,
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
  return doc
}

const DAILY_TRIGGER: ScheduleTrigger = { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', lateRunDays: 2 }
const WEEKLY_TRIGGER: ScheduleTrigger = { type: 'schedule', cron: '30 12 * * 1', timezone: 'UTC', lateRunHours: 6 }

/* ------------------------------------------------------------------ */
/* Harness                                                              */
/* ------------------------------------------------------------------ */

interface HeartbeatHarness {
  clock: FakeClock
  alarms: FakeAlarms
  heartbeat: Heartbeat
  fetch: FakeFetch
  respond(handler: (call: { url: string; init?: RequestInit }, nth: number) => Response | Promise<Response>): void
}

let t: HeartbeatHarness

async function pair(): Promise<void> {
  await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.test' })
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  const clock = new FakeClock('2026-11-25T08:00:00.000Z')
  const alarms = new FakeAlarms()
  const fetch = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [] }))
  const heartbeat = createHeartbeat({ now: () => clock.now(), alarms, fetch: fetch.fetch })
  t = {
    clock,
    alarms,
    heartbeat,
    fetch,
    respond(handler) {
      const nextFetch = new FakeFetch(handler)
      t.fetch = nextFetch
      t.heartbeat = createHeartbeat({ now: () => t.clock.now(), alarms: t.alarms, fetch: nextFetch.fetch })
    },
  }
})

/* ------------------------------------------------------------------ */
/* The payload builder                                                  */
/* ------------------------------------------------------------------ */

describe('buildHeartbeatNextDue', () => {
  test('one entry per armed schedule: the ALARM\'s scheduledTime, not a recomputation', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await seedScheduledWorkflow('wf_weekly', WEEKLY_TRIGGER)
    const { loadWorkflows, loadSchedules } = await import('../lib/stores')
    // Armed exactly where the scheduler would place them (the next daily /
    // weekly occurrences from the snapshot moment).
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-26T08:00:00.000Z') })
    t.alarms.create('workflow:wf_weekly', { when: Date.parse('2026-11-30T12:30:00.000Z') })
    const payload = await buildHeartbeatNextDue(await loadWorkflows(), await loadSchedules(), t.alarms)

    expect(payload.nextDue).toEqual([
      { workflowClientId: 'wf_daily', nextDueTime: '2026-11-26T08:00:00.000Z' },
      { workflowClientId: 'wf_weekly', nextDueTime: '2026-11-30T12:30:00.000Z' },
    ])
    expect(payload.missing).toEqual([])
  })

  test('the payload reports the alarm Chrome HOLDS — a drifted alarm wins over the store', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    const { loadWorkflows, loadSchedules } = await import('../lib/stores')
    // The pending alarm disagrees with what `nextOccurrence` would compute
    // (an armed-then-trigger-changed alarm is stale until the rebuild): the
    // contact must say what Chrome actually holds — that is the whole point
    // of reading the alarms (fix-offline-and-recorder-review decision 1).
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-26T07:00:00.000Z') })
    const payload = await buildHeartbeatNextDue(await loadWorkflows(), await loadSchedules(), t.alarms)
    expect(payload.nextDue).toEqual([{ workflowClientId: 'wf_daily', nextDueTime: '2026-11-26T07:00:00.000Z' }])
  })

  test('an approved+triggered schedule without a pending alarm lands in `missing`; contract-no-alarm entries appear in neither list', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    // Its alarm was lost (cleared on a running Chrome — the drill): no
    // nextDue entry, but the schedule is NAMED.
    t.alarms.created.delete('workflow:wf_daily')
    // Scheduled but NOT approved: the device holds no alarm AND must not —
    // contract-no-alarm → omitted from both lists.
    const { importWorkflow, saveSchedule, loadWorkflows, loadSchedules } = await import('../lib/stores')
    const doc: WorkflowDocument = makeDoc({
      id: 'wf_unapproved',
      schema: '1.0',
      version: 1,
      name: 'Unapproved',
      kind: 'fetch',
      trigger: DAILY_TRIGGER,
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: {},
      steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: { textVisible: 'x' } }],
    })
    await importWorkflow(doc)
    await saveSchedule('wf_unapproved', { version: 1 })

    const payload = await buildHeartbeatNextDue(await loadWorkflows(), await loadSchedules(), t.alarms)
    expect(payload.missing).toEqual(['wf_daily'])
    expect(payload.nextDue).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* The beat                                                             */
/* ------------------------------------------------------------------ */

describe('beatNow / handleHeartbeatAlarm / onWorkerStart', () => {
  test('unpaired: a silent no-op — no fetch, no alarm state change', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    const outcome = await t.heartbeat.beatNow()
    expect(outcome).toEqual({ outcome: 'unpaired' })
    expect(t.fetch.calls).toHaveLength(0)
    expect((await loadSettings()).heartbeatError).toBeUndefined()
  })

  test('paired: POSTs exactly `{ nextDue: [...], missing: [...] }` with the bearer token and clears the error on success', async () => {
    await updateSettings({ heartbeatError: 'stale failure from an earlier beat' })
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-26T08:00:00.000Z') })
    await pair()

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 1 })
    expect(t.fetch.calls).toHaveLength(1)
    expect(t.fetch.calls[0]?.url).toBe('https://backend.test/api/v1/sync/heartbeat')
    expect(t.fetch.calls[0]?.init?.method).toBe('POST')
    expect((t.fetch.calls[0]?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    expect(JSON.parse(String(t.fetch.calls[0]?.init?.body))).toEqual({
      nextDue: [{ workflowClientId: 'wf_daily', nextDueTime: '2026-11-26T08:00:00.000Z' }],
      missing: [],
    })
    expect((await loadSettings()).heartbeatError).toBeUndefined()
  })

  test('an alarm cleared on a running Chrome: the contact names it `missing` FIRST, then the beat re-arms it', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await pair()
    // Arm, then lose the alarm the way a running Chrome can (a drill, an
    // extension page, a bug): schedule stays, alarm is gone.
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-26T08:00:00.000Z') })
    t.alarms.created.delete('workflow:wf_daily')

    // Observe the alarm state DURING the contact: the heal must not have
    // happened yet, or the backend could never learn of a lost alarm.
    let alarmPresentAtContact: boolean | undefined
    t.respond(() => {
      alarmPresentAtContact = t.alarms.created.has('workflow:wf_daily')
      return jsonResponse(200, { withdrawnWorkflows: [] })
    })

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 0 })
    const body = JSON.parse(String(t.fetch.calls[0]?.init?.body))
    expect(body).toEqual({ nextDue: [], missing: ['wf_daily'] })
    expect(alarmPresentAtContact).toBe(false)
    // After the contact: re-armed from storage at the next occurrence.
    expect(t.alarms.created.get('workflow:wf_daily')?.when).toBe(Date.parse('2026-11-26T08:00:00.000Z'))
    // And the healed schedule is reported normally by the next beat.
    const next = await t.heartbeat.beatNow()
    expect(next).toEqual({ outcome: 'sent', schedules: 1 })
    expect(JSON.parse(String(t.fetch.calls[1]?.init?.body)).missing).toEqual([])
  })

  test('a failed contact re-arms nothing: the missing list survives for the retry', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await pair()
    t.alarms.created.delete('workflow:wf_daily') // seeded without an alarm
    t.respond(() => jsonResponse(500, { error: 'overloaded' }))

    const outcome = await t.heartbeat.beatNow()

    expect(outcome.outcome).toBe('failed')
    expect(t.alarms.created.has('workflow:wf_daily')).toBe(false)
  })

  test('an alarm that just fired is not reported missing: a pending alarm counts even when its `when` is past', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await pair()
    // The scheduler arms the next occurrence the moment the alarm fires
    // (task 1.2 — before the catch-up yields), so a beat racing the handler
    // sees a PENDING alarm. Simulated with an already-overdue `when`: still
    // held by Chrome, still an honest due time — never `missing`.
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-25T08:00:00.000Z') })

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 1 })
    const body = JSON.parse(String(t.fetch.calls[0]?.init?.body))
    expect(body.nextDue).toEqual([{ workflowClientId: 'wf_daily', nextDueTime: '2026-11-25T08:00:00.000Z' }])
    expect(body.missing).toEqual([])
  })

  test('a non-2xx reply is a typed failure and persists the honest text', async () => {
    await pair()
    t.respond(() => jsonResponse(500, { error: 'overloaded' }))
    const outcome = await t.heartbeat.beatNow()
    expect(outcome).toEqual({ outcome: 'failed', message: 'The backend could not process the request (server error). It will retry automatically.' })
    expect((await loadSettings()).heartbeatError).toContain('server error')
  })

  test('a network failure never throws — the outcome carries the message', async () => {
    await pair()
    t.respond(() => {
      throw new TypeError('fetch failed')
    })
    const outcome: HeartbeatOutcome = await t.heartbeat.beatNow()
    expect(outcome.outcome).toBe('failed')
    expect((await loadSettings()).heartbeatError).toContain('could not be reached')
  })

  test('a 401 revocation clears the token, flips paired off and records the honest text', async () => {
    await pair()
    t.respond(() => jsonResponse(401, { error: 'revoked' }))
    const outcome = await t.heartbeat.beatNow()
    expect(outcome).toEqual({ outcome: 'unauthorized' })
    const settings = await loadSettings()
    expect(settings.paired).toBe(false)
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.heartbeatError).toContain('revoked')
  })

  test('a 410 (account deleted) clears the token, flips paired off and flags the deletion', async () => {
    await pair()
    t.respond(() => jsonResponse(410, { error: 'account-deleted' }))
    const outcome = await t.heartbeat.beatNow()
    expect(outcome).toEqual({ outcome: 'account-deleted' })
    const settings = await loadSettings()
    expect(settings.paired).toBe(false)
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.accountDeleted).toBe(true)
    expect(settings.accountDeletedNoticeSeen).toBe(false)
    expect(settings.heartbeatError).toBe(ACCOUNT_DELETED_NOTICE)
  })

  test('handleHeartbeatAlarm answers only the heartbeat alarm', async () => {
    await pair()
    expect(await t.heartbeat.handleHeartbeatAlarm('workflow:wf_x')).toBeNull()
    const outcome = await t.heartbeat.handleHeartbeatAlarm(HEARTBEAT_ALARM)
    expect(outcome).toEqual({ outcome: 'sent', schedules: 0 })
    expect(t.fetch.calls).toHaveLength(1)
  })

  test('onWorkerStart arms the 15-minute PERIODIC alarm (not a one-shot) and beats once', async () => {
    await pair()
    const outcome = await t.heartbeat.onWorkerStart()
    expect(outcome).toEqual({ outcome: 'sent', schedules: 0 })
    const armed = t.alarms.created.get(HEARTBEAT_ALARM)
    expect(armed?.periodInMinutes).toBe(HEARTBEAT_INTERVAL_MINUTES)
    expect(armed?.when).toBeUndefined()
    expect(t.fetch.calls).toHaveLength(1)
  })

  test('the backend client contract: `200 { withdrawnWorkflows }` ok, non-2xx BackendError (pinned wire shapes)', async () => {
    const { createBackendClient } = await import('../lib/backend')
    const ok = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [] }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok', fetch: ok.fetch })
    await expect(
      client.heartbeat({ nextDue: [{ workflowClientId: 'wf', nextDueTime: '2026-11-26T08:00:00.000Z' }], missing: [] }),
    ).resolves.toEqual({ ok: true, withdrawnWorkflows: [] })
    expect(ok.calls[0]?.url).toBe('https://backend.test/api/v1/sync/heartbeat')

    const bad = new FakeFetch(() => jsonResponse(400, { error: 'bad' }))
    const strict = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok', fetch: bad.fetch })
    await expect(strict.heartbeat({ nextDue: [], missing: [] })).rejects.toMatchObject({ name: 'BackendError', status: 400 } satisfies Partial<BackendError>)
  })

  test('a withdrawn-workflow list in the contact response disables the local schedule with a notice (task 5.2)', async () => {
    const record = await seedScheduledWorkflow('wf_moved', DAILY_TRIGGER)
    await pair()
    t.alarms.create('workflow:wf_moved', { when: Date.parse('2026-11-26T08:00:00.000Z') })
    t.respond(() =>
      jsonResponse(200, {
        withdrawnWorkflows: [{ clientId: 'wf_moved', name: record.name, withdrawnAtIso: '2026-11-25T09:00:00.000Z' }],
      }),
    )

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 1 })
    // The local schedule is gone (the ack: the next payload omits it)...
    expect(await loadSchedules()).toEqual({})
    // ...both alarms are cleared, and the side panel has the notice.
    expect(t.alarms.cleared).toContain('workflow:wf_moved')
    expect(t.alarms.cleared).toContain('early-check:wf_moved')
    const notices = await loadDeviceNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'withdrawn', workflowId: 'wf_moved', workflowName: record.name })
    expect(notices[0]?.text).toContain('another device')
  })

  test('a re-delivered withdrawal is idempotent: the second pass disables nothing and adds no second notice', async () => {
    const record = await seedScheduledWorkflow('wf_moved', DAILY_TRIGGER)
    const withdrawn = [{ clientId: 'wf_moved', name: record.name, withdrawnAtIso: '2026-11-25T09:00:00.000Z' }]
    const { applyWithdrawnWorkflows } = await import('./withdrawals')
    const now = t.clock.now()

    // First contact: disables the schedule + the notice (the duty).
    expect(await applyWithdrawnWorkflows(withdrawn, { now, alarms: t.alarms })).toEqual(['wf_moved'])
    expect(await loadSchedules()).toEqual({})
    expect(await loadDeviceNotices()).toHaveLength(1)

    // The backend re-delivers the list (the response may be lost): nothing
    // left to disable — no second notice, no store churn.
    expect(await applyWithdrawnWorkflows(withdrawn, { now, alarms: t.alarms })).toEqual([])
    expect(await loadDeviceNotices()).toHaveLength(1)
  })
})
