/**
 * The delivery flush loop's unit tests (task 8.3): fake alarms + fake fetch
 * + the REAL stores over MemoryDriver. Covered: enqueue → flush clears
 * exactly the delivered entries; network/5xx failures keep them (the
 * 15-minute cadence IS the backoff); 401 clears the token and sets
 * `paired: false`; the batch cap loops until empty or first failure; the
 * 30-second enqueue debounce (arm-if-absent); the SW-start catch-up;
 * unpaired flushes skip ingest.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { FetchLike } from '../lib/backend'
import { ACCOUNT_DELETED_NOTICE } from '../lib/backend'
import {
  enqueueOutboxEntry,
  loadResultOutbox,
  loadSettings,
  setOutboxEnqueuedListener,
  updateSettings,
  type OutboxEntry,
  type RunResultOutboxEntry,
} from '../lib/stores'
import {
  OUTBOX_FLUSH_ALARM,
  OUTBOX_FLUSH_BATCH_SIZE,
  OUTBOX_FLUSH_DEBOUNCE_ALARM,
  OUTBOX_FLUSH_DEBOUNCE_MS,
  OUTBOX_FLUSH_INTERVAL_MS,
  createDelivery,
  type Delivery,
  type FlushOutcome,
} from './delivery'
import { FakeAlarms } from './fakes'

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

function makeRunResultEntry(id: string, overrides: Partial<RunResultOutboxEntry> = {}): OutboxEntry {
  return {
    id,
    runId: `run-${id}`,
    workflowId: 'wf_monthly',
    summary: { status: 'succeeded', endedAt: '2026-11-25T08:05:00.000Z' },
    attempts: 0,
    queuedAt: '2026-11-25T08:05:00.000Z',
    workflowName: 'Download monthly statement',
    startedAt: '2026-11-25T08:04:30.000Z',
    finishedAt: '2026-11-25T08:05:00.000Z',
    scheduledDueTime: '2026-11-25T08:00:00.000Z',
    triggerKind: 'scheduled',
    noticeWanted: true,
    log: [{ stepId: 's1', type: 'navigate', status: 'passed', startedAt: '2026-11-25T08:04:30.000Z', endedAt: '2026-11-25T08:04:35.000Z' }],
    ...overrides,
  }
}

function makeEmailEntry(id: string): OutboxEntry {
  return {
    kind: 'sign-in-email',
    id,
    attempts: 0,
    queuedAt: '2026-11-25T08:05:00.000Z',
    payload: { sites: ['portal.example'], reason: 'run', raisedAt: '2026-11-25T08:05:00.000Z' },
  }
}

/* ------------------------------------------------------------------ */
/* Harness                                                              */
/* ------------------------------------------------------------------ */

interface FlushHarness {
  clock: FakeClock
  alarms: FakeAlarms
  delivery: Delivery
  fetch: FakeFetch
  /** Point the loop at a new handler (per-test network behaviour). */
  respond(handler: (call: { url: string; init?: RequestInit }, nth: number) => Response | Promise<Response>): void
}

let t: FlushHarness

async function pair(): Promise<void> {
  await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.test' })
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  setOutboxEnqueuedListener(null)
  const clock = new FakeClock('2026-11-25T08:00:00.000Z')
  const alarms = new FakeAlarms()
  // Default network: accept whatever batch arrives (echo the count, like the idempotent backend would).
  const fetch = new FakeFetch((call) => {
    const body = JSON.parse(String(call.init?.body)) as { entries: unknown[] }
    return jsonResponse(200, { accepted: body.entries.length })
  })
  const delivery = createDelivery({ now: () => clock.now(), alarms, fetch: fetch.fetch })
  t = {
    clock,
    alarms,
    delivery,
    fetch,
    respond(handler) {
      // Rebuild the delivery over a new fetch — the client is built per flush.
      const nextFetch = new FakeFetch(handler)
      t.fetch = nextFetch
      t.delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: nextFetch.fetch })
    },
  }
})

/* ------------------------------------------------------------------ */
/* The flush lifecycle                                                  */
/* ------------------------------------------------------------------ */

describe('flushNow', () => {
  test('delivers the whole outbox (both entry kinds) and clears exactly the delivered entries', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    await enqueueOutboxEntry(makeEmailEntry('e2'))

    const outcome = await t.delivery.flushNow()

    expect(outcome).toEqual({ outcome: 'delivered', accepted: 2, remaining: 0, clearedIds: ['e1', 'e2'] })
    expect(await loadResultOutbox()).toEqual([])

    // One ingest call, both entries on the wire in the CONTRACT's shapes.
    expect(t.fetch.calls).toHaveLength(1)
    expect(t.fetch.calls[0]?.url).toBe('https://backend.test/api/v1/ingest')
    const headers = t.fetch.calls[0]?.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer tok-1')
    const body = JSON.parse(String(t.fetch.calls[0]?.init?.body)) as { entries: Array<Record<string, unknown>> }
    expect(body.entries).toHaveLength(2)
    expect(body.entries[0]).toMatchObject({
      id: 'e1',
      runId: 'run-e1',
      workflowClientId: 'wf_monthly',
      workflowName: 'Download monthly statement',
      status: 'succeeded',
      triggerKind: 'schedule',
      noticeWanted: true,
      scheduledDueTime: '2026-11-25T08:00:00.000Z',
    })
    expect(body.entries[1]).toMatchObject({ id: 'e2', kind: 'sign-in-email' })

    // "Last synced" recorded; a prior failure text cleared.
    const settings = await loadSettings()
    expect(settings.lastSyncAt).toBe('2026-11-25T08:00:00.000Z')
    expect(settings.lastSyncError).toBeUndefined()
  })

  test('an empty outbox flushes nothing (outcome empty)', async () => {
    await pair()
    const outcome = await t.delivery.flushNow()
    expect(outcome).toEqual({ outcome: 'empty' })
    expect(t.fetch.calls).toHaveLength(0)
  })

  test('an unpaired device skips ingest and keeps every entry', async () => {
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    const outcome = await t.delivery.flushNow()
    expect(outcome).toEqual({ outcome: 'unpaired' })
    expect(t.fetch.calls).toHaveLength(0)
    expect(await loadResultOutbox()).toHaveLength(1)
  })

  test('a network failure keeps the entries, counts the attempts and records the honest error', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    t.respond(() => {
      throw new TypeError('fetch failed')
    })

    const outcome = await t.delivery.flushNow()

    expect(outcome.outcome).toBe('failed')
    expect((outcome as Extract<FlushOutcome, { outcome: 'failed' }>).reason).toBe('network')
    const entries = await loadResultOutbox()
    expect(entries.map((entry) => entry.id)).toEqual(['e1'])
    expect(entries[0]?.attempts).toBe(1)
    expect((await loadSettings()).lastSyncError).toContain('could not be reached')
  })

  test('a 5xx keeps the entries for the next alarm (the 15-minute cadence is the backoff)', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    t.respond(() => jsonResponse(503, {}))

    const outcome = await t.delivery.flushNow()

    expect(outcome.outcome).toBe('failed')
    expect((outcome as Extract<FlushOutcome, { outcome: 'failed' }>).reason).toBe('server')
    expect(await loadResultOutbox()).toHaveLength(1)
  })

  test('a 401 clears the stored token, sets paired: false, and keeps the entries queued', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    t.respond(() => jsonResponse(401, { error: 'token revoked' }))

    const outcome = await t.delivery.flushNow()

    expect(outcome).toEqual({ outcome: 'unauthorized' })
    const settings = await loadSettings()
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.paired).toBe(false)
    expect(settings.lastSyncError).toContain('revoked')
    expect(await loadResultOutbox()).toHaveLength(1) // entries stay queued for the next pairing
  })

  test('a 410 (account deleted) clears the pairing, flags the deletion and keeps the entries queued', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    t.respond(() => jsonResponse(410, { error: 'account-deleted' }))

    const outcome = await t.delivery.flushNow()

    expect(outcome).toEqual({ outcome: 'account-deleted' })
    const settings = await loadSettings()
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.paired).toBe(false)
    expect(settings.accountDeleted).toBe(true)
    expect(settings.accountDeletedNoticeSeen).toBe(false) // the panel's one-time notice is armed
    expect(settings.lastSyncError).toBe(ACCOUNT_DELETED_NOTICE)
    expect(await loadResultOutbox()).toHaveLength(1) // local data is untouched — entries stay queued
  })
})

describe('batching', () => {
  test('batches at the cap and loops until the outbox is empty', async () => {
    await pair()
    const total = OUTBOX_FLUSH_BATCH_SIZE * 2 + 20 // 120 entries
    for (let index = 0; index < total; index++) await enqueueOutboxEntry(makeRunResultEntry(`e${index}`))

    const outcome = await t.delivery.flushNow()

    expect(outcome.outcome).toBe('delivered')
    if (outcome.outcome === 'delivered') {
      expect(outcome.accepted).toBe(total)
      expect(outcome.remaining).toBe(0)
      expect(outcome.clearedIds).toHaveLength(total)
    }
    expect(t.fetch.calls).toHaveLength(3)
    expect(JSON.parse(String(t.fetch.calls[0]?.init?.body)).entries).toHaveLength(OUTBOX_FLUSH_BATCH_SIZE)
    expect(JSON.parse(String(t.fetch.calls[1]?.init?.body)).entries).toHaveLength(OUTBOX_FLUSH_BATCH_SIZE)
    expect(JSON.parse(String(t.fetch.calls[2]?.init?.body)).entries).toHaveLength(20)
    expect(await loadResultOutbox()).toEqual([])
  })

  test('stops at the FIRST failure: earlier batches stay cleared, the rest stays queued', async () => {
    await pair()
    const total = OUTBOX_FLUSH_BATCH_SIZE * 2 + 20
    for (let index = 0; index < total; index++) await enqueueOutboxEntry(makeRunResultEntry(`e${index}`))
    t.respond((_call, nth) => (nth === 0 ? jsonResponse(200, { accepted: OUTBOX_FLUSH_BATCH_SIZE }) : jsonResponse(500, {})))

    const outcome = await t.delivery.flushNow()

    expect(outcome.outcome).toBe('failed')
    const remaining = await loadResultOutbox()
    expect(remaining).toHaveLength(total - OUTBOX_FLUSH_BATCH_SIZE)
    expect(remaining.some((entry) => entry.id === 'e0')).toBe(false) // the first batch was delivered
    expect(remaining.some((entry) => entry.id === `e${total - 1}`)).toBe(true)
    // Only the FAILED batch counted its attempt.
    expect(remaining.find((entry) => entry.id === `e${OUTBOX_FLUSH_BATCH_SIZE}`)?.attempts).toBe(1)
  })
})

/* ------------------------------------------------------------------ */
/* Alarms: cadence, debounce, catch-up                                  */
/* ------------------------------------------------------------------ */

describe('the flush alarms', () => {
  test('a flush alarm attempt re-arms the 15-minute cadence from now', async () => {
    await pair()
    const outcome = await t.delivery.handleFlushAlarm(OUTBOX_FLUSH_ALARM)
    expect(outcome).toEqual({ outcome: 'empty' })
    expect(t.alarms.created.get(OUTBOX_FLUSH_ALARM)?.when).toBe(t.clock.now().getTime() + OUTBOX_FLUSH_INTERVAL_MS)
  })

  test('an unknown alarm is not ours (null)', async () => {
    expect(await t.delivery.handleFlushAlarm('step:run-1:s1')).toBeNull()
    expect(await t.delivery.handleFlushAlarm('workflow:wf_1')).toBeNull()
    expect(t.fetch.calls).toHaveLength(0)
  })

  test('an enqueue arms the 30 s debounce IF-ABSENT — a burst never postpones it', async () => {
    setOutboxEnqueuedListener(() => t.delivery.onEnqueued())
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    const armed = t.alarms.created.get(OUTBOX_FLUSH_DEBOUNCE_ALARM)
    expect(armed?.when).toBe(t.clock.now().getTime() + OUTBOX_FLUSH_DEBOUNCE_MS)

    t.clock.advance(10_000)
    await enqueueOutboxEntry(makeRunResultEntry('e2'))
    // Still the ORIGINAL fire time: arm-if-absent, not re-create.
    expect(t.alarms.created.get(OUTBOX_FLUSH_DEBOUNCE_ALARM)?.when).toBe(armed?.when)
  })

  test('the debounce alarm fires a flush and re-arms the 15-minute cadence', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    t.respond(() => jsonResponse(200, { accepted: 1 }))

    const outcome = await t.delivery.handleFlushAlarm(OUTBOX_FLUSH_DEBOUNCE_ALARM)

    expect(outcome).toEqual({ outcome: 'delivered', accepted: 1, remaining: 0, clearedIds: ['e1'] })
    expect(t.alarms.created.get(OUTBOX_FLUSH_ALARM)?.when).toBe(t.clock.now().getTime() + OUTBOX_FLUSH_INTERVAL_MS)
  })

  test('SW-start catch-up: arms the cadence and flushes what piled up while the worker was dead', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    t.respond(() => jsonResponse(200, { accepted: 1 }))

    const outcome = await t.delivery.onWorkerStart()

    expect(outcome).toEqual({ outcome: 'delivered', accepted: 1, remaining: 0, clearedIds: ['e1'] })
    expect(t.alarms.created.get(OUTBOX_FLUSH_ALARM)?.when).toBe(t.clock.now().getTime() + OUTBOX_FLUSH_INTERVAL_MS)
    expect(await loadResultOutbox()).toEqual([])
  })

  test('an unpaired worker-start catch-up still arms the cadence and skips ingest', async () => {
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    const outcome = await t.delivery.onWorkerStart()
    expect(outcome).toEqual({ outcome: 'unpaired' })
    expect(t.alarms.created.get(OUTBOX_FLUSH_ALARM)).toBeDefined()
    expect(t.fetch.calls).toHaveLength(0)
  })
})
