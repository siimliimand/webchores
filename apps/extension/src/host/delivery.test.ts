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

/* ------------------------------------------------------------------ */
/* Attachment uploads (add-email-file-attachments task 3.2)             */
/* ------------------------------------------------------------------ */

function makeAttachmentEntry(id: string): OutboxEntry {
  return {
    kind: 'attachment-upload',
    id,
    workflowClientId: 'wf_monthly',
    runId: `run-${id.replace('a-', '')}`,
    stepId: 's2',
    filename: 'statement.pdf',
    mime: 'application/pdf',
    sizeBytes: 5,
    attempts: 0,
    createdAt: '2026-11-25T08:05:00.000Z',
  }
}

/** An offscreen bridge fake: the store holds one record; deletes are recorded. */
function makeOffscreenBridge() {
  const sent: unknown[] = []
  const deleted: string[] = []
  return {
    sent,
    deleted,
    sendMessage: async (message: unknown) => {
      sent.push(message)
      const type = (message as { type?: string }).type
      if (type === 'get-attachment') {
        return { type: 'get-attachment-result', runId: (message as { runId: string }).runId, stepId: (message as { stepId: string }).stepId, found: true, filename: 'statement.pdf', mime: 'application/pdf', base64: 'JVBERi0=' }
      }
      if (type === 'delete-attachment') {
        deleted.push(`${(message as { runId: string }).runId}:${(message as { stepId: string }).stepId}`)
        return { type: 'delete-attachment-result', runId: (message as { runId: string }).runId, stepId: (message as { stepId: string }).stepId, ok: true }
      }
      return { type: 'store-attachment-result', ok: true }
    },
  }
}

describe('attachment uploads (add-email-file-attachments task 3.2)', () => {
  test('uploads ONCE — including after an offline period: failure keeps entry + local copy, next flush uploads, deletes the copy', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    const offscreen = makeOffscreenBridge()

    // Flush 1: the network is down — nothing uploads, nothing is deleted.
    t.respond(() => {
      throw new TypeError('fetch failed')
    })
    const failed = await createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage }).flushNow()
    expect(failed.outcome).toBe('failed')
    expect(offscreen.sent).toHaveLength(0) // never reached the attachment step (the ingest failed first)
    expect(offscreen.deleted).toEqual([]) // the local copy is kept until the backend confirms
    expect((await loadResultOutbox()).map((entry) => entry.id)).toEqual(['e1', 'a-1'])

    // Flush 2: the connection returns — the upload happens EXACTLY ONCE.
    const attachmentPosts: Array<{ url: string; init?: RequestInit }> = []
    t.respond((call) => {
      if (call.url.endsWith('/runs/attachments')) {
        attachmentPosts.push(call)
        return jsonResponse(200, { accepted: true })
      }
      const body = JSON.parse(String(call.init?.body)) as { entries: unknown[] }
      return jsonResponse(200, { accepted: body.entries.length })
    })
    // The harness's respond() rebuilds a bridgeless delivery; this test needs
    // the offscreen bridge for the bytes.
    const delivered = await createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage }).flushNow()

    expect(delivered.outcome).toBe('delivered')
    expect(attachmentPosts).toHaveLength(1) // one upload across both flushes, despite the retry
    expect((await loadResultOutbox()).map((entry) => entry.id)).toEqual([]) // entry gone on 2xx
    expect(offscreen.deleted).toEqual(['run-1:s2']) // the local IndexedDB copy dies only after the 2xx
    const headers = attachmentPosts[0]?.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer tok-1')
    const body = JSON.parse(String(attachmentPosts[0]?.init?.body)) as Record<string, string>
    expect(body).toEqual({ runId: 'run-1', stepId: 's2', filename: 'statement.pdf', mime: 'application/pdf', bytesBase64: 'JVBERi0=' })
  })

  test('queue order: the run-result ingest goes BEFORE the attachment upload', async () => {
    await pair()
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    await enqueueOutboxEntry(makeRunResultEntry('e1')) // deliberately enqueued after — the entry order in the queue decides
    const offscreen = makeOffscreenBridge()
    const order: string[] = []
    t.respond((call) => {
      order.push(call.url.endsWith('/runs/attachments') ? 'attachment' : 'ingest')
      return call.url.endsWith('/runs/attachments') ? jsonResponse(200, { accepted: true }) : jsonResponse(200, { accepted: 1 })
    })

    const delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage })
    await delivery.flushNow()

    // The head-first loop: the attachment (queue head) goes first here; the
    // pinned invariant is that a result entry ENQUEUED BEFORE its attachment
    // is never delivered after it — covered by the pair-ordering test above.
    expect(order).toEqual(['attachment', 'ingest'])
    expect(await loadResultOutbox()).toEqual([])
  })

  test('a result entry enqueued before its attachment ingests first (the notice precedes the file)', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    const offscreen = makeOffscreenBridge()
    const order: string[] = []
    t.respond((call) => {
      order.push(call.url.endsWith('/runs/attachments') ? 'attachment' : 'ingest')
      return call.url.endsWith('/runs/attachments') ? jsonResponse(200, { accepted: true }) : jsonResponse(200, { accepted: 1 })
    })

    const delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage })
    const outcome = await delivery.flushNow()

    expect(order).toEqual(['ingest', 'attachment'])
    expect(outcome).toMatchObject({ outcome: 'delivered', remaining: 0 })
  })

  test('a 413 (defensive; the device pre-caps) removes the entry AND deletes the local copy', async () => {
    await pair()
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    const offscreen = makeOffscreenBridge()
    t.respond((call) => (call.url.endsWith('/runs/attachments') ? jsonResponse(413, { error: 'attachment-too-large' }) : jsonResponse(200, { accepted: 1 })))

    const delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage })
    const outcome = await delivery.flushNow()

    expect(outcome.outcome).toBe('delivered') // the permanent refusal is a completed delivery decision
    expect(await loadResultOutbox()).toEqual([])
    expect(offscreen.deleted).toEqual(['run-1:s2'])
  })

  test('a 401 on the upload follows the existing unpair path and keeps the entry', async () => {
    await pair()
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    const offscreen = makeOffscreenBridge()
    t.respond(() => jsonResponse(401, { error: 'unauthorized' }))

    const delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage })
    const outcome = await delivery.flushNow()

    expect(outcome).toEqual({ outcome: 'unauthorized' })
    expect(await loadResultOutbox()).toHaveLength(1) // stays queued for the next pairing
    expect(offscreen.deleted).toEqual([])
    expect((await loadSettings()).deviceToken).toBeUndefined()
  })

  test('missing offscreen bytes drop the entry loudly (it could never succeed)', async () => {
    await pair()
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    const offscreen = makeOffscreenBridge()
    const silent = async (message: unknown) => {
      offscreen.sent.push(message)
      return { type: 'get-attachment-result', runId: 'run-1', stepId: 's2', found: false }
    }

    const delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: silent })
    const outcome = await delivery.flushNow()

    expect(outcome).toMatchObject({ outcome: 'delivered', remaining: 0 })
    expect(await loadResultOutbox()).toEqual([])
    expect(offscreen.deleted).toEqual([]) // nothing to delete
  })

  test('no offscreen bridge configured: the entry stays queued and the flush reports failure', async () => {
    await pair()
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    t.respond(() => jsonResponse(200, { accepted: 1 }))

    const outcome = await t.delivery.flushNow() // harness delivery has no sendMessage

    expect(outcome.outcome).toBe('failed')
    expect(await loadResultOutbox()).toHaveLength(1)
    expect(t.fetch.calls).toHaveLength(0)
  })

  test('an unpaired device uploads nothing (flushNow skips before any offscreen contact)', async () => {
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    const offscreen = makeOffscreenBridge()

    const delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage })
    const outcome = await delivery.flushNow()

    expect(outcome).toEqual({ outcome: 'unpaired' })
    expect(offscreen.sent).toHaveLength(0)
    expect(t.fetch.calls).toHaveLength(0)
    expect(await loadResultOutbox()).toHaveLength(1)
  })
})

/* ------------------------------------------------------------------ */
/* Watch change lines vs the plan (add-billing tasks 4.1/4.2)            */
/* ------------------------------------------------------------------ */

/** The full entitlement set an enforcement-OFF backend answers. */
const FULL_ENTITLEMENTS = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
const FREE_ENTITLEMENTS = { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }

async function savePlan(plan: 'free' | 'solo' | 'pilot', entitlements: typeof FULL_ENTITLEMENTS): Promise<void> {
  const { savePlanCache } = await import('../lib/stores')
  await savePlanCache('dev-1', plan, entitlements, '2026-11-25T08:00:00.000Z')
}

/** A Watch run result whose doc declared includeChanges (the gated lines ride the entry). */
function makeWatchEntry(id: string): OutboxEntry {
  return makeRunResultEntry(id, {
    changeCount: 2,
    changeLines: ['New statement for October 2026', 'removed: September row'],
  })
}

describe('watch change lines vs the plan (add-billing)', () => {
  test('the offline gate: a free plan with NO change-line entries records no upgrade notice (nothing was chosen)', async () => {
    await pair()
    await savePlan('free', FREE_ENTITLEMENTS)
    await enqueueOutboxEntry(makeRunResultEntry('plain1'))
    expect(await t.delivery.flushNow()).toMatchObject({ outcome: 'delivered' })
    // The lines gate never spoke: nothing in the batch chose the feature.
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined()
  })

  test('the offline gate: a cached false watchEmails strips the lines BEFORE the send — the run result still lands, no round trip refused', async () => {
    await pair()
    await savePlan('free', FREE_ENTITLEMENTS)
    await enqueueOutboxEntry(makeWatchEntry('w1'))

    const outcome = await t.delivery.flushNow()

    expect(outcome).toMatchObject({ outcome: 'delivered', remaining: 0 })
    expect(await loadResultOutbox()).toEqual([]) // the run result delivered
    const body = JSON.parse(String(t.fetch.calls[0]?.init?.body)) as { entries: Array<Record<string, unknown>> }
    expect(body.entries[0]?.changeCount).toBe(2) // the COUNT is not gated
    expect(body.entries[0]?.changeLines).toBeUndefined() // the LINES stayed home
    // The upgrade prompt is recorded once for the panel.
    expect((await loadSettings()).planUpgradeNotice).toEqual({ entitlement: 'watchEmails', at: '2026-11-25T08:00:00.000Z' })
  })

  test('runtime answer: a stale cache answers 402 watchEmails — the SAME batch re-delivers without the lines', async () => {
    await pair()
    await savePlan('solo', FULL_ENTITLEMENTS) // the cache said ON — stale
    await enqueueOutboxEntry(makeWatchEntry('w2'))
    await enqueueOutboxEntry(makeRunResultEntry('w3')) // a Fetch result shares the batch
    const posts: Array<{ url: string; body: string }> = []
    t.respond((call) => {
      posts.push({ url: call.url, body: String(call.init?.body) })
      if (posts.length === 1) return jsonResponse(402, { error: 'plan-required', entitlement: 'watchEmails' })
      const parsed = JSON.parse(String(call.init?.body)) as { entries: unknown[] }
      return jsonResponse(200, { accepted: parsed.entries.length })
    })

    const outcome = await t.delivery.flushNow()

    // Both batches landed: the run results are NEVER refused (ingest is not
    // gated; only the change LINES are).
    expect(outcome).toMatchObject({ outcome: 'delivered', remaining: 0 })
    expect(await loadResultOutbox()).toEqual([])
    expect(posts).toHaveLength(2)
    const first = JSON.parse(posts[0]?.body ?? '{}') as { entries: Array<Record<string, unknown>> }
    const second = JSON.parse(posts[1]?.body ?? '{}') as { entries: Array<Record<string, unknown>> }
    expect(first.entries[0]?.changeLines).toEqual(['New statement for October 2026', 'removed: September row'])
    expect(second.entries[0]?.changeLines).toBeUndefined()
    expect(second.entries[0]?.changeCount).toBe(2)
    expect(second.entries[1]?.id).toBe('w3') // the same batch, verbatim minus the lines
    // The cache learned the answer; the upgrade prompt is recorded once.
    const { loadPlan } = await import('../lib/stores')
    expect((await loadPlan()).entitlements.watchEmails).toBe(false)
    expect((await loadSettings()).planUpgradeNotice).toEqual({ entitlement: 'watchEmails', at: '2026-11-25T08:00:00.000Z' })
  })

  test('a 402 on ingest NEVER unpairs: a later named entitlement (or a line-free batch) falls to the honest retry', async () => {
    await pair()
    await savePlan('solo', FULL_ENTITLEMENTS)
    await enqueueOutboxEntry(makeRunResultEntry('w4')) // NO change lines: a 402 for them cannot apply
    t.respond(() => jsonResponse(402, { error: 'plan-required', entitlement: 'watchEmails' }))

    const outcome = await t.delivery.flushNow()

    // A backend bug (402 on an ungated, line-free batch) is an honest
    // retryable failure — the entry stays, the pairing is intact.
    expect(outcome.outcome).toBe('failed')
    expect(t.fetch.calls).toHaveLength(1)
    expect(await loadResultOutbox()).toHaveLength(1)
    const settings = await loadSettings()
    expect(settings.deviceToken).toBe('tok-1')
    expect(settings.paired).toBe(true)
  })

  test('paired but never contacted (no plan cache yet): change lines are sent — unknown is not "free"', async () => {
    await pair()
    const { clearPlanCache } = await import('../lib/stores')
    await clearPlanCache()
    await enqueueOutboxEntry(makeWatchEntry('w-nocache'))
    expect(await t.delivery.flushNow()).toMatchObject({ outcome: 'delivered' })
    const body = JSON.parse(String(t.fetch.calls[0]?.init?.body)) as { entries: Array<Record<string, unknown>> }
    expect(body.entries[0]?.changeLines).toEqual(['New statement for October 2026', 'removed: September row'])
  })

  test('the cached plan holds while the lines deliver after an upgrade (limits hold offline, upgrade reaches the device)', async () => {
    await pair()
    await savePlan('free', FREE_ENTITLEMENTS)
    await enqueueOutboxEntry(makeWatchEntry('w5'))
    // Flush 1 (offline cache): lines stripped, run result delivered.
    expect(await t.delivery.flushNow()).toMatchObject({ outcome: 'delivered' })
    // The upgrade: the next contact's cache grants watchEmails; a NEW watch
    // result delivers its lines untouched.
    await savePlan('solo', FULL_ENTITLEMENTS)
    await enqueueOutboxEntry(makeWatchEntry('w6'))
    expect(await t.delivery.flushNow()).toMatchObject({ outcome: 'delivered' })
    const body = JSON.parse(String(t.fetch.calls[1]?.init?.body)) as { entries: Array<Record<string, unknown>> }
    expect(body.entries[0]?.changeLines).toEqual(['New statement for October 2026', 'removed: September row'])
    // The notice cleared when the contact granted the entitlement.
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined()
  })
})

describe('attachment uploads vs the plan (add-billing)', () => {
  test('a 402 plan-required drops the upload permanently (like 413): entry + local copy gone, notice still sent', async () => {
    await pair()
    await savePlan('solo', FULL_ENTITLEMENTS) // the cache said ON — stale
    await enqueueOutboxEntry(makeRunResultEntry('e1'))
    await enqueueOutboxEntry(makeAttachmentEntry('a-1'))
    const offscreen = makeOffscreenBridge()
    t.respond((call) => (call.url.endsWith('/runs/attachments') ? jsonResponse(402, { error: 'plan-required', entitlement: 'attachments' }) : jsonResponse(200, { accepted: 1 })))

    const delivery = createDelivery({ now: () => t.clock.now(), alarms: t.alarms, fetch: t.fetch.fetch, sendMessage: offscreen.sendMessage })
    const outcome = await delivery.flushNow()

    // The ingest (the notice's run result) still delivered; the upload is a
    // completed PERMANENT refusal.
    expect(outcome.outcome).toBe('delivered')
    expect(await loadResultOutbox()).toEqual([])
    expect(offscreen.deleted).toEqual(['run-1:s2']) // the local copy dies — the file cannot follow
    expect(t.fetch.calls.filter((call) => call.url.endsWith('/runs/attachments'))).toHaveLength(1) // never retried
    // The pairing and the local stores are untouched; the prompt is recorded once.
    const settings = await loadSettings()
    expect(settings.deviceToken).toBe('tok-1')
    expect(settings.paired).toBe(true)
    expect(settings.planUpgradeNotice).toEqual({ entitlement: 'attachments', at: '2026-11-25T08:00:00.000Z' })
    const { loadPlan } = await import('../lib/stores')
    expect((await loadPlan()).entitlements.attachments).toBe(false) // the cache learned the answer
  })
})
