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
import { loadAutonomyEvents, loadAutonomyState, loadDeviceNotices, loadPlan, loadRunFlags, loadSchedules, loadSettings, recordPlanUpgradeNotice, saveSchedule, updateSettings, appendRunRecord, NO_ENTITLEMENTS } from '../lib/stores'
import { HEARTBEAT_ALARM, HEARTBEAT_INTERVAL_MINUTES, PENDING_FLAG_ACK_LIMIT, buildHeartbeatNextDue, createHeartbeat, type Heartbeat, type HeartbeatOutcome } from './heartbeat'
import { FakeAlarms, makeDoc } from './fakes'
import type { ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'
import type { RunState } from '@bwa/interpreter'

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
    // The plan cache dies with the pairing (add-billing).
    expect(await loadPlan()).toEqual({ paired: false, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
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
    expect(await loadPlan()).toEqual({ paired: false, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
  })

  test('the reply caches plan + entitlements; a lagging reply leaves the cache untouched (add-billing)', async () => {
    await pair()
    // 1. A solo answer (enforcement off would answer the full set — that is
    //    what flips the honest free default off after the first contact).
    const full = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [], plan: 'solo', entitlements: full }))
    expect(await t.heartbeat.beatNow()).toEqual({ outcome: 'sent', schedules: 0 })
    expect(await loadPlan()).toEqual({ paired: true, known: true, plan: 'solo', entitlements: full, hostedAiAvailable: true })
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined() // nothing granted nothing to clear

    // 2. A lagging backend omits the fields: the previous cache STAYS (an
    //    omission never resets the device's knowledge).
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [] }))
    expect(await t.heartbeat.beatNow()).toEqual({ outcome: 'sent', schedules: 0 })
    expect(await loadPlan()).toEqual({ paired: true, known: true, plan: 'solo', entitlements: full, hostedAiAvailable: true })

    // 3. A downgrade reaches the device at the next contact ("Upgrade
    //    reaches the device" in reverse — the panel follows the cache).
    const free = { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [], plan: 'free', entitlements: free }))
    expect(await t.heartbeat.beatNow()).toEqual({ outcome: 'sent', schedules: 0 })
    expect(await loadPlan()).toEqual({ paired: true, known: true, plan: 'free', entitlements: free, hostedAiAvailable: true })
  })

  test('a contact granting a recorded upgrade notice\u2019s entitlement clears it ("Upgrade reaches the device")', async () => {
    await pair()
    await recordPlanUpgradeNotice('watchEmails', '2026-11-25T07:00:00.000Z')
    const granted = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [], plan: 'solo', entitlements: granted }))
    await t.heartbeat.beatNow()
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined()
    expect((await loadPlan()).plan).toBe('solo')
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

  test('concurrent start beats are ONE contact (single-flight): the second awaits the first', async () => {
    await pair()
    // The worker-start wiring fires `onWorkerStart` from the top-level
    // revival path AND onStartup/onInstalled on the same worker start. With
    // the alarms just wiped (extension update, Chrome restart), two racing
    // beats both reported the same schedules missing and the backend's
    // missing-schedule-alarm channel fired twice per schedule for one event.
    let releaseContact: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseContact = resolve
    })
    t.respond(async () => {
      await gate
      return jsonResponse(200, { withdrawnWorkflows: [] })
    })

    const first = t.heartbeat.onWorkerStart()
    const second = t.heartbeat.onWorkerStart()
    releaseContact?.()
    const [a, b] = await Promise.all([first, second])

    expect(a).toEqual({ outcome: 'sent', schedules: 0 })
    expect(b).toEqual({ outcome: 'sent', schedules: 0 })
    expect(t.fetch.calls).toHaveLength(1) // ONE POST — the duplicate contact is gone
    // The periodic cadence is armed regardless of who won the beat.
    expect(t.alarms.created.get(HEARTBEAT_ALARM)?.periodInMinutes).toBe(HEARTBEAT_INTERVAL_MINUTES)
  })

  test('a beat racing the periodic alarm shares the contact; the NEXT beat starts fresh', async () => {
    await pair()
    let releaseContact: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseContact = resolve
    })
    t.respond(async () => {
      await gate
      return jsonResponse(200, { withdrawnWorkflows: [] })
    })

    const started = t.heartbeat.beatNow()
    const alarmBeat = t.heartbeat.handleHeartbeatAlarm(HEARTBEAT_ALARM)
    releaseContact?.()
    expect(await started).toEqual({ outcome: 'sent', schedules: 0 })
    expect(await alarmBeat).toEqual({ outcome: 'sent', schedules: 0 })
    expect(t.fetch.calls).toHaveLength(1)

    // The slot cleared on settle: the next 15-minute beat contacts again.
    // (t.respond swaps in a fresh fetch — its counter starts at zero.)
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [] }))
    const next = await t.heartbeat.handleHeartbeatAlarm(HEARTBEAT_ALARM)
    expect(next).toEqual({ outcome: 'sent', schedules: 0 })
    expect(t.fetch.calls).toHaveLength(1)
  })

  test('the backend client contract: `200 { withdrawnWorkflows }` ok, non-2xx BackendError (pinned wire shapes)', async () => {
    const { createBackendClient } = await import('../lib/backend')
    const ok = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [] }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok', fetch: ok.fetch })
    await expect(
      client.heartbeat({ nextDue: [{ workflowClientId: 'wf', nextDueTime: '2026-11-26T08:00:00.000Z' }], missing: [] }),
    ).resolves.toEqual({ ok: true, withdrawnWorkflows: [], pendingFlags: [] })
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

/* ------------------------------------------------------------------ */
/* Server flags (add-ratings-and-autonomy task 5.4, design decision 7)  */
/* ------------------------------------------------------------------ */

/** A terminal succeeded run in history, as the flag lookup finds it. */
async function seedRunHistory(runId: string, workflowId: string): Promise<void> {
  const state: RunState = {
    runId,
    workflowId,
    occurrence: null,
    trigger: 'scheduled',
    status: 'succeeded',
    stepIndex: 1,
    vars: {},
    resolvedInputs: {},
    restartCount: 0,
    startedAtDueRef: '2026-11-25T08:00:00.000Z',
    log: [],
  }
  await appendRunRecord({ runId, workflowId, state, recordedAt: '2026-11-25T08:01:00.000Z' })
}

describe('server flags (task 5.4, design decision 7)', () => {
  test('a flag for a KNOWN run demotes the workflow exactly one rung, records the server-flag event and queues the ack', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await seedRunHistory('run-77', 'wf_daily')
    const { saveAutonomyState } = await import('../lib/stores')
    await saveAutonomyState('wf_daily', { level: 3, cleanStreak: 2, since: '2026-11-01T00:00:00.000Z' })
    await pair()
    t.respond(() =>
      jsonResponse(200, {
        withdrawnWorkflows: [],
        pendingFlags: [{ id: 'flag-1', workflowClientId: 'wf_daily', runId: 'run-77', reason: 'looked wrong in the web app' }],
      }),
    )

    const outcome = await t.heartbeat.beatNow()
    expect(outcome).toEqual({ outcome: 'sent', schedules: 0 })

    // One rung down (3 → 2), never two.
    expect((await loadAutonomyState('wf_daily')).level).toBe(2)
    // The flag record carries the server source + the reason.
    expect(await loadRunFlags()).toEqual({
      'run-77': { workflowId: 'wf_daily', reason: 'looked wrong in the web app', source: 'server', at: '2026-11-25T08:00:00.000Z' },
    })
    // The demotion is EXPLAINED in the history (always an event, task 6.1).
    const events = (await loadAutonomyEvents())['wf_daily'] ?? []
    const serverFlag = events.at(-1)
    expect(serverFlag).toMatchObject({ kind: 'server-flag', from: 3, to: 2 })
    expect(serverFlag?.reason).toContain('run-77')
    // Ack AFTER apply: the applied id waits for the NEXT beat's request.
    expect((await loadSettings()).pendingFlagAcks).toEqual(['flag-1'])
  })

  test('a flag naming an UNKNOWN run is acknowledged and ignored: no level move, no flag record, no event', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await pair()
    t.respond(() =>
      jsonResponse(200, {
        withdrawnWorkflows: [],
        pendingFlags: [{ id: 'flag-u', workflowClientId: 'wf_daily', runId: 'run-NOWHERE', reason: null }],
      }),
    )

    const outcome = await t.heartbeat.beatNow()
    expect(outcome).toEqual({ outcome: 'sent', schedules: 0 })

    expect(await loadRunFlags()).toEqual({})
    // The flag added NO event (the only entry is the approval's own reset
    // from seeding the workflow) and moved no level.
    const events = (await loadAutonomyEvents())['wf_daily'] ?? []
    expect(events.map((entry) => entry.kind)).toEqual(['reset'])
    expect((await loadSettings()).pendingFlagAcks).toEqual(['flag-u']) // the ack stops the re-delivery
  })

  test('a flag naming an unknown WORKFLOW is acknowledged and ignored the same way', async () => {
    await pair()
    t.respond(() =>
      jsonResponse(200, {
        withdrawnWorkflows: [],
        pendingFlags: [{ id: 'flag-w', workflowClientId: 'wf_GHOST', runId: 'run-1', reason: null }],
      }),
    )
    await t.heartbeat.beatNow()
    expect(await loadRunFlags()).toEqual({})
    expect((await loadSettings()).pendingFlagAcks).toEqual(['flag-w'])
  })

  test('the NEXT beat carries the accumulated ack ids and a successful contact clears them', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await seedRunHistory('run-77', 'wf_daily')
    await pair()
    t.respond(() =>
      jsonResponse(200, {
        withdrawnWorkflows: [],
        pendingFlags: [{ id: 'flag-1', workflowClientId: 'wf_daily', runId: 'run-77', reason: null }],
      }),
    )
    await t.heartbeat.beatNow()
    expect((await loadSettings()).pendingFlagAcks).toEqual(['flag-1'])

    // Beat 2: the request carries the id; the plain success clears the ledger.
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [] }))
    await t.heartbeat.beatNow()
    const body = JSON.parse(String(t.fetch.calls.at(-1)?.init?.body))
    expect(body.acknowledgedFlagIds).toEqual(['flag-1'])
    expect(body.pendingFlags).toBeUndefined() // no second application — the ack cleared it server-side
    expect((await loadSettings()).pendingFlagAcks).toBeUndefined()
  })

  test('no server message can RAISE a level: a flag on a level-0 workflow leaves it at 0 (still recorded)', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await seedRunHistory('run-77', 'wf_daily')
    const { saveAutonomyState } = await import('../lib/stores')
    await saveAutonomyState('wf_daily', { level: 0, cleanStreak: 0, since: '2026-11-01T00:00:00.000Z' })
    await pair()
    t.respond(() =>
      jsonResponse(200, {
        withdrawnWorkflows: [],
        pendingFlags: [{ id: 'flag-0', workflowClientId: 'wf_daily', runId: 'run-77', reason: 'hostile server' }],
      }),
    )

    await t.heartbeat.beatNow()

    expect((await loadAutonomyState('wf_daily')).level).toBe(0)
    // The flag's application is still documented in the history (a no-op
    // demotion at level 0 is an event by the engine's flag policy).
    const events = (await loadAutonomyEvents())['wf_daily'] ?? []
    expect(events.at(-1)).toMatchObject({ kind: 'server-flag', from: 0, to: 0 })
    expect((await loadSettings()).pendingFlagAcks).toEqual(['flag-0'])
  })

  test('a failed contact never touches the ledger: the acks are retried on the next beat', async () => {
    await pair()
    await updateSettings({ pendingFlagAcks: ['flag-pending'] })
    t.respond(() => jsonResponse(500, { error: 'overloaded' }))

    const outcome = await t.heartbeat.beatNow()
    expect(outcome.outcome).toBe('failed')
    expect((await loadSettings()).pendingFlagAcks).toEqual(['flag-pending'])

    // The retry carries the same id.
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [] }))
    await t.heartbeat.beatNow()
    expect(JSON.parse(String(t.fetch.calls.at(-1)?.init?.body)).acknowledgedFlagIds).toEqual(['flag-pending'])
  })

  test('the request never carries more than the 100-uuid wire cap; the surplus stays queued', async () => {
    await pair()
    const backlog = Array.from({ length: PENDING_FLAG_ACK_LIMIT + 20 }, (_, index) => `flag-${index}`)
    await updateSettings({ pendingFlagAcks: backlog })

    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [] }))
    await t.heartbeat.beatNow()

    const body = JSON.parse(String(t.fetch.calls.at(-1)?.init?.body))
    expect(body.acknowledgedFlagIds).toHaveLength(PENDING_FLAG_ACK_LIMIT)
    expect(body.acknowledgedFlagIds).toEqual(backlog.slice(0, PENDING_FLAG_ACK_LIMIT))
    // The surplus waits for a later beat (the backend re-lists those flags
    // until acked, so nothing is lost).
    expect((await loadSettings()).pendingFlagAcks).toEqual(backlog.slice(PENDING_FLAG_ACK_LIMIT))
  })
})

/* ------------------------------------------------------------------ */
/* Connector drafts (add-chat-connector task 4.2, design decision 5)    */
/* ------------------------------------------------------------------ */

/*
 * The pull-and-acknowledge step rides the SAME beat + fetch fake: the reply
 * announces `pendingDrafts`, the handler then answers the GET drafts and the
 * POST ack by URL. The pull's inner rules (validate → import → ack, the
 * no-op dedupe, the invalid-draft notice) are pinned in
 * connector-pull.test.ts; these tests pin the WIRING: when the step runs,
 * that it never blocks the contact, and that 401 degrades through the
 * established unpair path.
 */

describe('connector drafts (task 4.2)', () => {
  test('a pendingDrafts reply triggers the pull: import as an unapproved connector draft, then ack', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await pair()
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-26T08:00:00.000Z') })
    const draftDoc = makeDoc({
      id: 'wf_daily',
      schema: '1.0',
      version: 2,
      name: 'Daily statement — from chat',
      kind: 'fetch',
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' } },
      ],
    })
    t.respond((call) => {
      if (call.url.endsWith('/api/v1/sync/heartbeat')) {
        return jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [], pendingDrafts: 1 })
      }
      if (call.url.endsWith('/api/v1/connector/drafts')) {
        return jsonResponse(200, {
          drafts: [{ id: 'draft-1', recordingId: 'rec-1', workflowClientId: 'wf_daily', document: draftDoc, createdAt: '2026-11-25T07:55:00.000Z' }],
        })
      }
      if (call.url.endsWith('/api/v1/connector/drafts/ack')) {
        expect(call.url).toBe('https://backend.test/api/v1/connector/drafts/ack')
        expect((call.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
        return jsonResponse(200, { ok: true })
      }
      throw new Error(`unexpected call ${call.url}`)
    })

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 1 })
    // GET then ack, in order, after the contact.
    expect(t.fetch.calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/api/v1/sync/heartbeat',
      '/api/v1/connector/drafts',
      '/api/v1/connector/drafts/ack',
    ])
    expect(JSON.parse(String(t.fetch.calls[2]?.init?.body))).toEqual({ ids: ['draft-1'] })
    // Imported as an UNAPPROVED draft version with the connector provenance.
    const { loadWorkflows } = await import('../lib/stores')
    const record = (await loadWorkflows())['wf_daily']
    expect(record?.versions[2]?.doc.name).toBe('Daily statement — from chat')
    expect(record?.versions[2]?.provenance).toEqual({ source: 'ai', route: 'connector' })
    expect(record?.approvals[2]).toBeUndefined()
    expect(record?.activeVersion).toBe(1) // the previously approved version stays active
  })

  test('no pendingDrafts announcement → no pull (a lagging backend never triggers the step)', async () => {
    await pair()
    t.respond(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [] }))
    const outcome = await t.heartbeat.beatNow()
    expect(outcome).toEqual({ outcome: 'sent', schedules: 0 })
    expect(t.fetch.calls.map((call) => new URL(call.url).pathname)).toEqual(['/api/v1/sync/heartbeat'])
  })

  test('an invalid draft is acked, NOT imported, and named in a device notice', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    await pair()
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-26T08:00:00.000Z') })
    const invalidDoc = {
      id: 'wf_daily',
      schema: '1.0',
      version: 2,
      name: 'Broken from chat',
      kind: 'fetch',
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: {},
      // A page step without an expected result — the teaching-loop spec's
      // own invalid-draft scenario; the error names the step.
      steps: [{ id: 's_bad', type: 'navigate', url: 'https://portal.supplier.example/statements' }],
    }
    t.respond((call) => {
      if (call.url.endsWith('/api/v1/sync/heartbeat')) return jsonResponse(200, { withdrawnWorkflows: [], pendingDrafts: 1 })
      if (call.url.endsWith('/api/v1/connector/drafts')) {
        return jsonResponse(200, {
          drafts: [{ id: 'draft-bad', recordingId: 'rec-1', workflowClientId: 'wf_daily', document: invalidDoc, createdAt: '2026-11-25T07:55:00.000Z' }],
        })
      }
      return jsonResponse(200, { ok: true })
    })

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 1 })
    const { loadWorkflows, loadDeviceNotices } = await import('../lib/stores')
    const record = (await loadWorkflows())['wf_daily']
    expect(Object.keys(record?.versions ?? {})).toEqual(['1']) // nothing imported
    expect(JSON.parse(String(t.fetch.calls.at(-1)?.init?.body))).toEqual({ ids: ['draft-bad'] }) // acked anyway
    const notices = await loadDeviceNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'connector-draft-invalid', workflowId: 'wf_daily', workflowName: 'Sched wf_daily' })
    expect(notices[0]?.text).toContain('not imported')
    expect(notices[0]?.text).toContain('s_bad')
  })

  test('the (id, version) dedupe: an already-stored version is a no-op re-import, still acked', async () => {
    await seedScheduledWorkflow('wf_daily', DAILY_TRIGGER)
    const { importWorkflow, loadWorkflows } = await import('../lib/stores')
    const draftDoc = makeDoc({
      id: 'wf_daily',
      schema: '1.0',
      version: 2,
      name: 'Daily statement — from chat',
      kind: 'fetch',
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' } },
      ],
    })
    // The device ALREADY holds this (id, version) — a re-pull after a lost
    // ack must change nothing (soak finding 5).
    await importWorkflow(draftDoc)
    const before = (await loadWorkflows())['wf_daily']?.versions[2]
    await pair()
    t.alarms.create('workflow:wf_daily', { when: Date.parse('2026-11-26T08:00:00.000Z') })
    t.respond((call) => {
      if (call.url.endsWith('/api/v1/sync/heartbeat')) return jsonResponse(200, { withdrawnWorkflows: [], pendingDrafts: 1 })
      if (call.url.endsWith('/api/v1/connector/drafts')) {
        return jsonResponse(200, {
          drafts: [{ id: 'draft-dup', recordingId: 'rec-1', workflowClientId: 'wf_daily', document: draftDoc, createdAt: '2026-11-25T07:55:00.000Z' }],
        })
      }
      return jsonResponse(200, { ok: true })
    })

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 1 })
    expect(JSON.parse(String(t.fetch.calls.at(-1)?.init?.body))).toEqual({ ids: ['draft-dup'] })
    const after = (await loadWorkflows())['wf_daily']?.versions[2]
    expect(after?.importedAt).toBe(before?.importedAt)
  })

  test('a failed pull never fails the beat: the drafts stay unacked and the next contact retries', async () => {
    await pair()
    t.respond((call) => {
      if (call.url.endsWith('/api/v1/sync/heartbeat')) return jsonResponse(200, { withdrawnWorkflows: [], pendingDrafts: 2 })
      return jsonResponse(500, { error: 'overloaded' })
    })

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'sent', schedules: 0 })
    // The beat itself stays clean; the pull's failure is logged, not surfaced
    // as a heartbeatError (the contact succeeded).
    expect((await loadSettings()).heartbeatError).toBeUndefined()
  })

  test('a 401 during the pull follows the established unpair path', async () => {
    await pair()
    t.respond((call) => {
      if (call.url.endsWith('/api/v1/sync/heartbeat')) return jsonResponse(200, { withdrawnWorkflows: [], pendingDrafts: 1 })
      return jsonResponse(401, { error: 'revoked' })
    })

    const outcome = await t.heartbeat.beatNow()

    expect(outcome).toEqual({ outcome: 'unauthorized' })
    const settings = await loadSettings()
    expect(settings.paired).toBe(false)
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.heartbeatError).toContain('revoked')
  })
})
