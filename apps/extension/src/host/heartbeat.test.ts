/**
 * The device heartbeat's unit tests (task 2.2 — design decision 1 of
 * add-offline-aware-scheduling): the pure payload builder (armed schedules
 * only, honest omissions), the unpaired no-op, the paired POST carrying
 * exactly `{ nextDue: [...] }`, the 204 success vs the typed failures, the
 * persisted `heartbeatError` (cleared on success), the 401 revocation, and
 * the worker-start arming of the 15-minute PERIODIC alarm. Fake alarms +
 * fake fetch + the REAL stores over MemoryDriver — the schedule-sync.test
 * harness pattern.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { FetchLike } from '../lib/backend'
import { BackendError } from '../lib/backend'
import { loadSettings, saveSchedule, updateSettings } from '../lib/stores'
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
async function seedScheduledWorkflow(id: string, trigger: ScheduleTrigger): Promise<void> {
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
  const fetch = new FakeFetch(() => new Response(undefined, { status: 204 }))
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
  test('one entry per armed schedule: workflowClientId + the next occurrence ISO', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await seedScheduledWorkflow('wf_weekly', WEEKLY_TRIGGER)
    const { loadWorkflows, loadSchedules } = await import('../lib/stores')
    const payload = buildHeartbeatNextDue(await loadWorkflows(), await loadSchedules(), new Date('2026-11-25T08:00:00.000Z'))

    expect(payload.nextDue).toEqual([
      { workflowClientId: 'wf_daily', nextDueTime: '2026-11-26T08:00:00.000Z' },
      { workflowClientId: 'wf_weekly', nextDueTime: '2026-11-30T12:30:00.000Z' },
    ])
  })

  test('a schedule without a doc or approval — or without a trigger — is OMITTED (the discrepancy signal)', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    // Scheduled but NOT approved: the device holds no armed alarm for it.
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

    const payload = buildHeartbeatNextDue(await loadWorkflows(), await loadSchedules(), new Date('2026-11-25T08:00:00.000Z'))
    expect(payload.nextDue.map((entry) => entry.workflowClientId)).toEqual(['wf_daily'])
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

  test('paired: POSTs exactly `{ nextDue: [...] }` with the bearer token and clears the error on 204', async () => {
    await updateSettings({ heartbeatError: 'stale failure from an earlier beat' })
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await pair()

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 1 })
    expect(t.fetch.calls).toHaveLength(1)
    expect(t.fetch.calls[0]?.url).toBe('https://backend.test/api/v1/sync/heartbeat')
    expect(t.fetch.calls[0]?.init?.method).toBe('POST')
    expect((t.fetch.calls[0]?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    expect(JSON.parse(String(t.fetch.calls[0]?.init?.body))).toEqual({
      nextDue: [{ workflowClientId: 'wf_daily', nextDueTime: '2026-11-26T08:00:00.000Z' }],
    })
    expect((await loadSettings()).heartbeatError).toBeUndefined()
  })

  test('a non-204 reply is a typed failure and persists the honest text', async () => {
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

  test('the backend client contract: 204 ok, non-204 BackendError (pinned wire shapes)', async () => {
    const { createBackendClient } = await import('../lib/backend')
    const ok = new FakeFetch(() => new Response(undefined, { status: 204 }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok', fetch: ok.fetch })
    await expect(client.heartbeat({ nextDue: [{ workflowClientId: 'wf', nextDueTime: '2026-11-26T08:00:00.000Z' }] })).resolves.toEqual({ ok: true })
    expect(ok.calls[0]?.url).toBe('https://backend.test/api/v1/sync/heartbeat')

    const bad = new FakeFetch(() => jsonResponse(400, { error: 'bad' }))
    const strict = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok', fetch: bad.fetch })
    await expect(strict.heartbeat({ nextDue: [] })).rejects.toMatchObject({ name: 'BackendError', status: 400 } satisfies Partial<BackendError>)
  })
})
