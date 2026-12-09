/**
 * Local-only mode proof (task 1.4 of add-store-thin-build, design decision
 * 5): an UNPAIRED device — settings carry no deviceToken, so
 * `isPairedSettings` is false — runs the whole product loop with a fetch
 * spy that FAILS THE TEST on ANY call sitting on every backend seam (the
 * injected `fetch` of every loop AND the ambient `globalThis.fetch` the
 * backend client would fall back to). Driven through it:
 *
 * - schedule creation (the on-device schedule store + alarms),
 * - the scheduler firing an occurrence after a missed due time and the run
 *   completing to a FILE through the fake adapter's download hooks,
 * - the sign-in surface staying silent for a read-only run with no signIn
 *   steps (no requests, no waiting runs, no sign-in-email entries),
 * - the away summary recording its ran-late / superseded / expired items
 *   and the `awayUnseen` badge dot appearing,
 * - the four backend loops (delivery / schedule-sync / backup-sync /
 *   heartbeat) answering their unpaired no-op outcomes when driven directly,
 *   on the worker-start paths and on their cadence alarms,
 * - and the client's token guard: every token-authenticated BackendClient
 *   method throws BEFORE any fetch when no token is stored (pair() is the
 *   one deliberate no-auth call — it only ever fires from an explicit user
 *   gesture, and the zero-call record covers it anyway).
 *
 * The BackendClient surface, enumerated: `ingest` (/api/v1/ingest), `pair`
 * (/api/v1/devices/pair), `registerSchedules` (/api/v1/sync/schedules),
 * `pushBackup` + `fetchBackup` (/api/v1/sync/backup), `heartbeat`
 * (/api/v1/sync/heartbeat). Every endpoint is asserted call-free below.
 *
 * This file also pins the pairing-dismiss helpers from account-logic.ts:
 * their own test file (account-logic.test.ts) is outside this task's
 * ownership, so the pure `isPairingFormCollapsed` decision is pinned here.
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { FakeClock, FakePageAdapter, fakeDownloadHooks, type FakePageScript } from '@bwa/interpreter'
import type { ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'
import type { FetchLike } from './lib/backend'
import { BackendError, createBackendClient } from './lib/backend'
import { MemoryDriver, setStorageDriver } from './lib/storage'
import {
  isPairedSettings,
  isRunResultOutboxEntry,
  loadActiveRun,
  loadAwaySummary,
  loadResultOutbox,
  loadRunHistory,
  loadRunQueue,
  loadScheduleWatermarks,
  loadSchedules,
  loadSettings,
  loadSignInRequests,
  loadWaitingRuns,
  updateSettings,
} from './lib/stores'
import { importWorkflow, setActiveVersion } from './lib/stores'
import { FakeAlarms, FakeBadge, FakePermissions, FakeWindowsTabs, makeDoc, portalDomain, portalOrigins } from './host/fakes'
import { createHost, buildStatusSnapshot } from './host'
import { createScheduler, type Scheduler } from './host/scheduler'
import { createDelivery, OUTBOX_FLUSH_ALARM } from './host/delivery'
import { createHeartbeat, HEARTBEAT_ALARM } from './host/heartbeat'
import { createScheduleSync, SCHEDULES_SYNC_ALARM } from './host/schedule-sync'
import { createBackupSync, BACKUP_SYNC_ALARM } from './host/backup-sync'
import { isPairingFormCollapsed } from './entrypoints/sidepanel/account-logic'

/* ------------------------------------------------------------------ */
/* The no-network spy                                                   */
/* ------------------------------------------------------------------ */

/**
 * Every call is RECORDED (so the final enumeration can name the endpoint)
 * and then THROWN (so a violation fails the driving step loudly, not just
 * the trailing assertion). Used both as the loops' injected `fetch` and as
 * `globalThis.fetch` — the backend client's ambient fallback.
 */
class NoBackendFetch {
  readonly calls: Array<{ url: string; init?: RequestInit }> = []

  readonly fetch: FetchLike = async (url, init) => {
    this.calls.push({ url, init })
    throw new Error(`LOCAL-ONLY VIOLATION: a network call went out to ${url} while the device is unpaired`)
  }
}

/** The pinned /api/v1 wire surface (lib/backend.ts), enumerated. */
const BACKEND_ENDPOINTS = ['/api/v1/ingest', '/api/v1/devices/pair', '/api/v1/sync/schedules', '/api/v1/sync/backup', '/api/v1/sync/heartbeat'] as const

/** Zero calls overall AND zero per endpoint — a violation cannot hide in an aggregate. */
function expectNoBackendCalls(spy: NoBackendFetch): void {
  expect(spy.calls).toEqual([])
  for (const path of BACKEND_ENDPOINTS) {
    expect(spy.calls.filter((call) => call.url.includes(path))).toEqual([])
  }
}

let noBackend: NoBackendFetch
let originalFetch: typeof globalThis.fetch

beforeEach(() => {
  originalFetch = globalThis.fetch
  noBackend = new NoBackendFetch()
  globalThis.fetch = noBackend.fetch as unknown as typeof globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

/* ------------------------------------------------------------------ */
/* Fixtures                                                             */
/* ------------------------------------------------------------------ */

/**
 * The daily trigger helper, mirroring scheduler.test.ts — `catchUp:
 * 'latest'` is the derived default for an input-less doc; declared here so
 * the away-summary scenario is pinned, not derived.
 */
const daily = (overrides: Partial<ScheduleTrigger> = {}): ScheduleTrigger => ({
  type: 'schedule',
  cron: '0 8 * * *',
  timezone: 'UTC',
  lateRunDays: 2,
  catchUp: 'latest',
  ...overrides,
})

/** Navigate + download: the store-thin loop — a read-only fetch, one file lands. */
function makeDownloadSchedDoc(id: string, trigger: ScheduleTrigger): WorkflowDocument {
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
      {
        id: 'd1',
        type: 'download',
        effect: 'read',
        target: { locators: ['css=#statement-pdf'] },
        saveAs: 'statement.pdf',
        expect: { textVisible: 'Statements' },
      },
    ],
  })
}

/**
 * The unpaired harness, following fakes.ts's makeHarness recipe plus the
 * fake download hooks (the run completes to a file) and the production
 * mutation wiring (the scheduler's schedule changes mark the registration
 * sync dirty, exactly like background.ts wires it). NO deviceToken is ever
 * stored — the device is unpaired by construction.
 */
async function makeLocalOnlyHarness() {
  setStorageDriver(new MemoryDriver())
  expect(isPairedSettings(await loadSettings())).toBe(false) // unpaired by construction
  const clock = new FakeClock('2026-04-28T08:00:00.000Z')
  // The portal page carries the download target the doc's step acts on
  // (same element-scripting vocabulary as the interpreter's download tests).
  const pages: FakePageScript[] = [
    {
      urlPrefix: `https://${portalDomain()}/`,
      elements: [
        { text: 'Statements' },
        { locators: ['css=#statement-pdf'], text: 'Download statement', onEvent: { goto: `https://${portalDomain()}/statements/post-click` } },
      ],
    },
  ]
  const downloads = fakeDownloadHooks({ ok: true, method: 'watch', metadata: { filename: 'statement.pdf', mimeType: 'application/pdf' } })
  const adapter = new FakePageAdapter({
    pages,
    clock,
    downloads,
  })
  const alarms = new FakeAlarms()
  const badge = new FakeBadge()
  const browser = new FakeWindowsTabs()
  const host = createHost({
    adapter,
    now: () => clock.now(),
    alarms,
    permissions: new FakePermissions(portalOrigins(), ['downloads']),
    windows: browser.windowsDep,
    tabs: browser.tabsDep,
    badge,
  })
  const schedulesSync = createScheduleSync({ now: () => clock.now(), alarms, fetch: noBackend.fetch, backendUrl: 'https://backend.test' })
  const scheduler: Scheduler = createScheduler({ now: () => clock.now(), alarms, host, onSchedulesChanged: () => schedulesSync.onSchedulesChanged() })
  return { clock, adapter, alarms, badge, host, scheduler, schedulesSync, downloads }
}

/** Import + activate a doc (what the panel's approval flow leaves behind). */
async function activate(host: ReturnType<typeof createHost>, doc: WorkflowDocument): Promise<void> {
  await importWorkflow(doc)
  await setActiveVersion(doc.id, doc.version)
  void host
}

/* ------------------------------------------------------------------ */
/* The full loop                                                        */
/* ------------------------------------------------------------------ */

describe('the full local-only loop (task 1.4, decision 5)', () => {
  test('schedule → missed due time → run to a file → away summary + badge: no backend call anywhere', async () => {
    const h = await makeLocalOnlyHarness()
    const doc = makeDownloadSchedDoc('wf_local', daily())
    h.clock.set('2026-04-28T12:00:00Z')

    // Schedule creation: the on-device schedule store, the watermark and the
    // occurrence + early-check alarms. The registration sync's dirty flag is
    // marked (production wiring) — nothing is sent.
    await activate(h.host, doc)
    await h.scheduler.scheduleWorkflow('wf_local', 1)
    expect(await loadSchedules()).toEqual({ wf_local: { version: 1, enabledAt: '2026-04-28T12:00:00.000Z' } })
    expect((await loadScheduleWatermarks())['wf_local']).toBe('2026-04-28T12:00:00.000Z')
    expect(h.alarms.created.get('workflow:wf_local')?.when).toBe(Date.parse('2026-04-29T08:00:00Z'))
    expectNoBackendCalls(noBackend)

    // The computer is OFF across five daily dues; Chrome restarts May 3
    // 09:00 (the onStartup path is rebuildSchedules).
    h.clock.set('2026-05-03T09:00:00Z')
    await h.scheduler.rebuildSchedules()

    // Catch-up: the newest in-window occurrence (May 3) STARTED; under
    // `latest`, May 2 is skipped-superseded and Apr 29–May 1 (outside their
    // 2-day windows) are expired-missed. The watermark covers everything.
    expect((await loadActiveRun())?.occurrence?.id).toBe('wf_local@2026-05-03T08:00:00.000Z')
    expect(await loadRunQueue()).toEqual([])
    expect((await loadRunHistory()).filter((record) => record.state.status === 'expired-missed').map((record) => record.occurrenceId)).toEqual([
      'wf_local@2026-04-29T08:00:00.000Z',
      'wf_local@2026-04-30T08:00:00.000Z',
      'wf_local@2026-05-01T08:00:00.000Z',
    ])
    expect((await loadRunHistory()).filter((record) => record.state.status === 'skipped-superseded')).toHaveLength(1)

    // The ran-late run completes TO A FILE: navigate completes, then the
    // download step arms the hooks and resolves with the scripted outcome.
    await h.host.advanceActive({ type: 'step-completed' })
    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadActiveRun()).toBeNull()
    expect(h.downloads.armedMethods.length).toBe(1) // the download armed once
    const succeeded = (await loadRunHistory()).filter((record) => record.state.status === 'succeeded')
    expect(succeeded).toHaveLength(1)
    expect(succeeded[0]?.occurrenceId).toBe('wf_local@2026-05-03T08:00:00.000Z')

    // Sign-in: a read-only run with no signIn steps raises nothing — no
    // requests, no waiting runs, no sign-in-email outbox entries.
    expect(await loadSignInRequests()).toEqual([])
    expect(await loadWaitingRuns()).toEqual([])
    expect((await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')).toEqual([])

    // The away summary ("While your computer was off"): all three kinds
    // recorded, unseen — and the toolbar badge shows the away dot.
    const summary = await loadAwaySummary()
    expect(summary?.seen).toBe(false)
    expect(summary?.items.filter((item) => item.kind === 'expired')).toHaveLength(3)
    expect(summary?.items.filter((item) => item.kind === 'superseded')).toHaveLength(1)
    const ranLate = summary?.items.filter((item) => item.kind === 'ran-late') ?? []
    expect(ranLate).toHaveLength(1)
    expect(ranLate[0]?.dueTimeIso).toBe('2026-05-03T08:00:00.000Z')
    expect(ranLate[0]?.runId).toBe(succeeded[0]?.runId)
    await h.host.recomputeBadge()
    expect(h.badge.current.text).toBe('•')
    expect(h.badge.current.title).toBe('Work ran while your computer was off — open the panel to see')
    expect((await buildStatusSnapshot()).badge.text).toBe('•')

    // The delivery loop's own attempt answers the unpaired no-op: the five
    // run results (3 expired + 1 superseded + 1 succeeded) STAY queued.
    const delivery = createDelivery({ now: () => h.clock.now(), alarms: h.alarms, fetch: noBackend.fetch, backendUrl: 'https://backend.test' })
    expect(await delivery.flushNow()).toEqual({ outcome: 'unpaired' })
    expect((await loadResultOutbox()).filter(isRunResultOutboxEntry)).toHaveLength(5)

    // And the registration sync the schedule mutation marked dirty answers
    // the same no-op on its worker-start path.
    expect(await h.schedulesSync.onWorkerStart()).toEqual({ outcome: 'unpaired' })

    expectNoBackendCalls(noBackend)
  })
})

/* ------------------------------------------------------------------ */
/* The four loops, driven directly                                      */
/* ------------------------------------------------------------------ */

describe('the backend loops unpaired (direct drive)', () => {
  test('delivery, schedule-sync, backup-sync and heartbeat answer their no-op outcomes on every path', async () => {
    setStorageDriver(new MemoryDriver())
    const clock = new FakeClock('2026-11-25T08:00:00.000Z')
    const alarms = new FakeAlarms()
    const delivery = createDelivery({ now: () => clock.now(), alarms, fetch: noBackend.fetch, backendUrl: 'https://backend.test' })
    const schedulesSync = createScheduleSync({ now: () => clock.now(), alarms, fetch: noBackend.fetch, backendUrl: 'https://backend.test' })
    const backupSync = createBackupSync({ now: () => clock.now(), alarms, fetch: noBackend.fetch, backendUrl: 'https://backend.test' })
    const heartbeat = createHeartbeat({ now: () => clock.now(), alarms, fetch: noBackend.fetch, backendUrl: 'https://backend.test' })
    expect(isPairedSettings(await loadSettings())).toBe(false)

    // Delivery: the worker-start catch-up and both alarm paths no-op (the
    // 15-minute cadence still re-arms — local behaviour is unaffected).
    expect(await delivery.onWorkerStart()).toEqual({ outcome: 'unpaired' })
    expect(await delivery.handleFlushAlarm(OUTBOX_FLUSH_ALARM)).toEqual({ outcome: 'unpaired' })
    expect(alarms.created.has(OUTBOX_FLUSH_ALARM)).toBe(true)

    // Schedule-sync: clean when nothing changed; the unpaired no-op once the
    // persisted dirty flag (a schedule mutation) asks for a push — flag STAYS
    // set for the pair-then-sync path.
    expect(await schedulesSync.onWorkerStart()).toEqual({ outcome: 'clean' })
    await updateSettings({ schedulesDirty: true })
    expect(await schedulesSync.onWorkerStart()).toEqual({ outcome: 'unpaired' })
    expect(await schedulesSync.handleSyncAlarm(SCHEDULES_SYNC_ALARM)).toEqual({ outcome: 'unpaired' })
    expect((await loadSettings()).schedulesDirty).toBe(true)

    // Backup-sync: the same protocol.
    expect(await backupSync.onWorkerStart()).toEqual({ outcome: 'clean' })
    await updateSettings({ backupDirty: true })
    expect(await backupSync.onWorkerStart()).toEqual({ outcome: 'unpaired' })
    expect(await backupSync.handleSyncAlarm(BACKUP_SYNC_ALARM)).toEqual({ outcome: 'unpaired' })
    expect((await loadSettings()).backupDirty).toBe(true)

    // Heartbeat: the periodic contact alarm still arms, the beat is a silent
    // no-op (the local-only build's documented contract).
    expect(await heartbeat.onWorkerStart()).toEqual({ outcome: 'unpaired' })
    expect(await heartbeat.beatNow()).toEqual({ outcome: 'unpaired' })
    expect(await heartbeat.handleHeartbeatAlarm(HEARTBEAT_ALARM)).toEqual({ outcome: 'unpaired' })
    expect(alarms.created.get(HEARTBEAT_ALARM)?.periodInMinutes).toBeDefined()

    expectNoBackendCalls(noBackend)
  })
})

/* ------------------------------------------------------------------ */
/* The client's token guard (defence in depth)                          */
/* ------------------------------------------------------------------ */

describe('the BackendClient token guard unpaired', () => {
  test('every token-authenticated method throws BEFORE any fetch when no token is stored', async () => {
    const client = createBackendClient({ backendUrl: 'https://backend.test', fetch: noBackend.fetch })
    // NOTE: pair() is deliberately NOT driven — it is the ONE no-auth call,
    // and it would fetch. Nothing calls it on its own; the zero-call record
    // above proves the loops never do.
    await expect(client.ingest([])).rejects.toBeInstanceOf(BackendError)
    await expect(client.registerSchedules({ schedules: [], withdrawn: [] })).rejects.toBeInstanceOf(BackendError)
    await expect(client.pushBackup({ workflows: [] })).rejects.toBeInstanceOf(BackendError)
    await expect(client.fetchBackup()).rejects.toBeInstanceOf(BackendError)
    await expect(client.heartbeat({ nextDue: [], missing: [] })).rejects.toBeInstanceOf(BackendError)
    expectNoBackendCalls(noBackend)
  })
})

/* ------------------------------------------------------------------ */
/* The pairing-dismiss decision (pure helpers; ownership note in the header) */
/* ------------------------------------------------------------------ */

describe('isPairingFormCollapsed (task 1.4)', () => {
  test('collapsed only when dismissed AND not reopened AND no inline error', () => {
    expect(isPairingFormCollapsed({ dismissed: true, reopened: false, error: null })).toBe(true)
    expect(isPairingFormCollapsed({ dismissed: true, reopened: true, error: null })).toBe(false)
    expect(isPairingFormCollapsed({ dismissed: false, reopened: false, error: null })).toBe(false)
    // An honest error (failed pair, revocation) forces the form open.
    expect(isPairingFormCollapsed({ dismissed: true, reopened: false, error: 'That code is invalid, expired, or already used.' })).toBe(false)
  })
})
