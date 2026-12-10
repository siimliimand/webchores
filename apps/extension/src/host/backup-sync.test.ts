/**
 * The account backup push's unit tests (task 9.13/A3): fake alarms + fake
 * fetch + the REAL stores over MemoryDriver. Covered: the payload builder
 * (ALL versions keyed by the decimal string, docs verbatim, approvals keyed
 * per version, activeVersion, and — add-ratings-and-autonomy task 5.1 — the
 * ACTIVE test cases verbatim, the ratings and the backed-up level, absent
 * when never stored), the persisted dirty-flag retry on the cadence, the
 * 30 s arm-if-absent debounce, success clearing dirty + error, unpaired
 * skip and the 401 revocation path.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { BackupWorkflowWire, FetchLike, SyncBackupWirePayload } from '../lib/backend'
import { ACCOUNT_DELETED_NOTICE } from '../lib/backend'
import {
  buildTestCaseFromRun,
  importWorkflow,
  loadAutonomyStates,
  loadSettings,
  loadTestCases,
  recordApproval,
  saveRating,
  saveTestCase,
  updateSettings,
  type RatingRecord,
  type TestCaseRecord,
  type WorkflowRecord,
} from '../lib/stores'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  BACKUP_SYNC_ALARM,
  BACKUP_SYNC_DEBOUNCE_MS,
  BACKUP_SYNC_INTERVAL_MS,
  BACKUP_SYNC_SOON_ALARM,
  buildBackupPayload,
  createBackupSync,
  type BackupSync,
  type BackupSyncOutcome,
} from './backup-sync'
import { FakeAlarms, makeDoc } from './fakes'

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

function fetchDoc(id: string, version: number): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version,
    name: `Fetch ${id} v${version}`,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' }, onFail: 'stop' },
    ],
  })
}

/** The full entitlement set an enforcement-OFF backend answers (the paired+contacted fixture state). */
const FULL_ENTITLEMENTS = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }

async function pair(): Promise<void> {
  await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.test' })
  // add-billing: a paired device has made contact (pair-then-beat), and
  // with enforcement off the reply carries the full entitlement set — the
  // push gate below reads exactly this cache.
  const { savePlanCache } = await import('../lib/stores')
  await savePlanCache('dev-1', 'solo', FULL_ENTITLEMENTS, '2026-11-25T08:00:00.000Z')
}

/* ------------------------------------------------------------------ */
/* Harness                                                              */
/* ------------------------------------------------------------------ */

interface SyncHarness {
  clock: FakeClock
  alarms: FakeAlarms
  sync: BackupSync
  fetch: FakeFetch
  respond(handler: (call: { url: string; init?: RequestInit }, nth: number) => Response | Promise<Response>): void
}

let t: SyncHarness

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  const clock = new FakeClock('2026-11-25T08:00:00.000Z')
  const alarms = new FakeAlarms()
  const fetch = new FakeFetch(() => jsonResponse(200, { ok: true }))
  const sync = createBackupSync({ now: () => clock.now(), alarms, fetch: fetch.fetch })
  t = {
    clock,
    alarms,
    sync,
    fetch,
    respond(handler) {
      const nextFetch = new FakeFetch(handler)
      t.fetch = nextFetch
      t.sync = createBackupSync({ now: () => t.clock.now(), alarms: t.alarms, fetch: nextFetch.fetch })
    },
  }
})

/* ------------------------------------------------------------------ */
/* The payload builder                                                  */
/* ------------------------------------------------------------------ */

/** A terminal failed run state, as run history would hold it (for case capture). */
function failedRunState(runId: string, workflowId = 'wf_backup'): import('@bwa/interpreter').RunState {
  return {
    runId,
    workflowId,
    occurrence: null,
    trigger: 'scheduled',
    status: 'failed-and-notified',
    stepIndex: 1,
    vars: {},
    resolvedInputs: { account: 'AC-1' },
    restartCount: 0,
    startedAtDueRef: '2026-11-25T08:00:00.000Z',
    log: [],
    failure: { code: 'text-visible', message: '"Statements" never appeared' },
  }
}

/** The builder over the REAL stores' snapshot (what pushNow passes it). */
async function buildPayloadFromStores(): Promise<SyncBackupWirePayload> {
  const { loadWorkflows, loadRatings, loadAutonomyStates } = await import('../lib/stores')
  const [workflows, ratings, testCases, autonomyStates] = await Promise.all([
    loadWorkflows(),
    loadRatings(),
    loadTestCases(),
    loadAutonomyStates(),
  ])
  return buildBackupPayload(workflows, { ratings, testCases, autonomyStates })
}describe('buildBackupPayload', () => {
  test('every workflow, ALL versions keyed by the decimal string, docs verbatim, approvals keyed, activeVersion', async () => {
    const v1 = fetchDoc('wf_backup', 1)
    const v2 = makeDoc({ ...structuredClone(v1), version: 2, name: 'Fetch wf_backup v2' })
    await importWorkflow(v1)
    await importWorkflow(v2)
    await recordApproval('wf_backup', 2, { requestedOrigins: ['*://*.portal.supplier.example/*'], requestedOptionalPermissions: [] })
    const { setActiveVersion } = await import('../lib/stores')
    await setActiveVersion('wf_backup', 2)

    const payload = await buildPayloadFromStores()

    expect(payload.workflows).toHaveLength(1)
    const wire = payload.workflows[0] as BackupWorkflowWire
    expect(wire.clientId).toBe('wf_backup')
    expect(wire.name).toBe('Fetch wf_backup v2')
    // JSON record keys are decimal STRINGS; docs go over verbatim.
    expect(Object.keys(wire.versions).sort()).toEqual(['1', '2'])
    expect(wire.versions['1']).toEqual(v1)
    expect(wire.versions['2']).toEqual(v2)
    // Approvals keyed per version with the approval METADATA the contract names.
    expect(wire.approvals).toEqual({ '2': { approvedAt: expect.any(String) } })
    expect(wire.activeVersion).toBe(2)
    // No cases or ratings stored yet; the FIRST APPROVAL recorded an
    // autonomy state (wave 1's approval rules: first approval → level 0),
    // so the backed-up level rides along.
    expect(wire.testCases).toEqual([])
    expect(wire.ratings).toEqual([])
    expect(wire.autonomy).toEqual({ level: 0 })
  })

  test('the ACTIVE test cases ride the payload verbatim; a retired case stays home (task 5.1)', async () => {
    const doc = fetchDoc('wf_cases', 1)
    await importWorkflow(doc)
    const record = buildTestCaseFromRun(failedRunState('run-f1', 'wf_cases'), {
      origin: 'failed-run',
      problem: 'Run failed: "Statements" never appeared',
      now: new Date('2026-11-25T09:00:00.000Z'),
      files: [],
    })
    await saveTestCase(record)
    const retired: TestCaseRecord = {
      ...buildTestCaseFromRun(failedRunState('run-f2', 'wf_cases'), {
        origin: 'failed-run',
        problem: 'earlier failure',
        now: new Date('2026-11-24T09:00:00.000Z'),
        files: [],
      }),
      active: false,
      retiredAt: '2026-11-25T10:00:00.000Z',
      retiredReason: 'site no longer lists 2024',
    }
    await saveTestCase(retired)

    const payload = await buildPayloadFromStores()
    const wire = payload.workflows[0] as BackupWorkflowWire
    expect(wire.testCases).toEqual([record]) // verbatim, ACTIVE only
    expect((wire.testCases[0] as TestCaseRecord).id).toBe('run-f1:failed-run')
  })

  test('ratings ride the payload as the wire shape (workflow id re-attached on restore); the level only when stored', async () => {
    const doc = fetchDoc('wf_rated', 1)
    await importWorkflow(doc)
    await recordApproval('wf_rated', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    const { setActiveVersion } = await import('../lib/stores')
    await setActiveVersion('wf_rated', 1)
    const rating: RatingRecord = {
      runId: 'run-9',
      workflowId: 'wf_rated',
      version: 1,
      verdict: 'needs-fix',
      note: 'wrong column',
      at: '2026-11-25T10:00:00.000Z',
    }
    await saveRating(rating)
    // And a stored autonomy state (a demotion through saveRating writes one).
    const states = await loadAutonomyStates()
    expect(states['wf_rated']).toBeDefined()

    const payload = await buildPayloadFromStores()
    const wire = payload.workflows[0] as BackupWorkflowWire
    expect(wire.ratings).toEqual([{ runId: 'run-9', version: 1, verdict: 'needs-fix', note: 'wrong column', at: '2026-11-25T10:00:00.000Z' }])
    expect(wire.autonomy).toEqual({ level: states['wf_rated']?.level })
  })

  test('an unapproved draft is INCLUDED (an account-level replace would soft-delete it otherwise); no stored level → autonomy ABSENT', async () => {
    await importWorkflow(fetchDoc('wf_draft', 1))
    const payload = await buildPayloadFromStores()
    expect(payload.workflows).toHaveLength(1)
    const wire = payload.workflows[0] as BackupWorkflowWire
    expect(wire.approvals).toEqual({})
    expect(wire.activeVersion).toBeNull()
    expect(Object.keys(wire.versions)).toEqual(['1'])
    // The store default (level 2) is NEVER invented: absent when the device
    // has no stored autonomy state for the workflow.
    expect('autonomy' in wire).toBe(false)
  })

  test('the per-version provenance rides the payload keyed by the decimal string (add-launch-metrics task 1.1)', async () => {
    const v1 = fetchDoc('wf_prov', 1)
    const v2 = makeDoc({ ...structuredClone(v1), version: 2, name: 'Fetch wf_prov v2' })
    await importWorkflow(v1, { source: 'recording' })
    await importWorkflow(v2, { source: 'ai', route: 'own-key' })

    const payload = await buildPayloadFromStores()

    const wire = payload.workflows[0] as BackupWorkflowWire
    // camelCase values, decimal-string keys — the pinned wire contract the
    // backend mirrors (`{ source, route?, autoApplied? }`).
    expect(wire.provenance).toEqual({ '1': { source: 'recording' }, '2': { source: 'ai', route: 'own-key' } })
    // The `versions` shape is UNCHANGED — docs verbatim, no provenance mixed in.
    expect(wire.versions['1']).toEqual(v1)
    expect(wire.versions['2']).toEqual(v2)
  })

  test('versions without provenance are absent from the map; a map with no entries is OMITTED (never nulls)', () => {
    // The builder is a pure function of its inputs — hand-build the store
    // snapshot exactly as a pre-provenance device would hold it.
    const doc1 = fetchDoc('wf_mixed', 1)
    const doc2 = makeDoc({ ...structuredClone(doc1), version: 2, name: 'Fetch wf_mixed v2' })
    const record: WorkflowRecord = {
      id: 'wf_mixed',
      name: doc2.name,
      versions: {
        1: { doc: doc1, importedAt: '2026-01-01T00:00:00.000Z', provenance: { source: 'recording' } },
        2: { doc: doc2, importedAt: '2026-01-02T00:00:00.000Z' },
      },
      approvals: {},
      changeLog: [],
    }
    const mixed = buildBackupPayload({ wf_mixed: record }, { ratings: {}, testCases: {}, autonomyStates: {} })
    expect((mixed.workflows[0] as BackupWorkflowWire).provenance).toEqual({ '1': { source: 'recording' } })

    const legacy: WorkflowRecord = {
      id: 'wf_legacy',
      name: doc1.name,
      versions: { 1: { doc: doc1, importedAt: '2026-01-01T00:00:00.000Z' } },
      approvals: {},
      changeLog: [],
    }
    const none = buildBackupPayload({ wf_legacy: legacy }, { ratings: {}, testCases: {}, autonomyStates: {} })
    expect('provenance' in (none.workflows[0] as BackupWorkflowWire)).toBe(false)
  })

  test('an empty workflow store builds an honest empty payload', () => {
    expect(buildBackupPayload({}, { ratings: {}, testCases: {}, autonomyStates: {} })).toEqual({ workflows: [] })
  })
})

/* ------------------------------------------------------------------ */
/* The dirty-flag retry lifecycle                                       */
/* ------------------------------------------------------------------ */

describe('the sync lifecycle', () => {
  test('an import marks the PERSISTED dirty flag and arms the 30 s debounce (arm-if-absent)', async () => {
    await importWorkflow(fetchDoc('wf_mutate', 1))
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await loadSettings()).backupDirty).toBe(true)
    const armed = t.alarms.created.get(BACKUP_SYNC_SOON_ALARM)?.when
    expect(armed).toBe(t.clock.now().getTime() + BACKUP_SYNC_DEBOUNCE_MS)

    t.clock.advance(10_000)
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(t.alarms.created.get(BACKUP_SYNC_SOON_ALARM)?.when).toBe(armed) // not postponed
  })

  test('an unpaired device skips the push and keeps the dirty flag', async () => {
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const outcome = await t.sync.pushNow()
    expect(outcome).toEqual({ outcome: 'unpaired' })
    expect(t.fetch.calls).toHaveLength(0)
    expect((await loadSettings()).backupDirty).toBe(true)
  })

  test('a clean device pushes nothing', async () => {
    await pair()
    expect(await t.sync.pushNow()).toEqual({ outcome: 'clean' })
    expect(t.fetch.calls).toHaveLength(0)
  })

  test('the cadence alarm retries the dirty flag, pushes the full account state and clears dirty + error', async () => {
    await pair()
    await importWorkflow(fetchDoc('wf_cadence', 1))
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)

    expect(outcome).toEqual({ outcome: 'synced', pushed: 1 })
    expect(t.fetch.calls).toHaveLength(1)
    expect(t.fetch.calls[0]?.url).toBe('https://backend.test/api/v1/sync/backup')
    expect((t.fetch.calls[0]?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    const body = JSON.parse(String(t.fetch.calls[0]?.init?.body)) as SyncBackupWirePayload
    expect(body.workflows.map((w) => w.clientId)).toEqual(['wf_cadence'])
    expect((await loadSettings()).backupDirty).toBe(false)
    expect((await loadSettings()).backupSyncError).toBeUndefined()
    expect(t.alarms.created.get(BACKUP_SYNC_ALARM)?.when).toBe(t.clock.now().getTime() + BACKUP_SYNC_INTERVAL_MS)
  })

  test('a failed push persists the honest error and stays dirty; a later alarm succeeds and clears', async () => {
    await pair()
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => jsonResponse(503, {}))

    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)
    expect((outcome as Extract<BackupSyncOutcome, { outcome: 'failed' }>).reason).toBe('server')
    expect((await loadSettings()).backupDirty).toBe(true)
    expect((await loadSettings()).backupSyncError).toContain('server error')

    t.respond(() => jsonResponse(200, { ok: true }))
    const retried = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)
    expect(retried).toEqual({ outcome: 'synced', pushed: 0 })
    expect((await loadSettings()).backupDirty).toBe(false)
    expect((await loadSettings()).backupSyncError).toBeUndefined()
  })

  test('a 401 revocation clears the token, sets paired false and keeps the flag for the next pairing', async () => {
    await pair()
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => jsonResponse(401, { error: 'device-not-found' }))

    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)
    expect(outcome).toEqual({ outcome: 'unauthorized' })
    const settings = await loadSettings()
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.paired).toBe(false)
    expect(settings.backupSyncError).toContain('revoked')
    expect(settings.backupDirty).toBe(true)
  })

  test('a 410 (account deleted) clears the token, sets paired false and flags the deletion', async () => {
    await pair()
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => jsonResponse(410, { error: 'account-deleted' }))

    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)
    expect(outcome).toEqual({ outcome: 'account-deleted' })
    const settings = await loadSettings()
    expect(settings.deviceToken).toBeUndefined()
    expect(settings.paired).toBe(false)
    expect(settings.accountDeleted).toBe(true)
    expect(settings.accountDeletedNoticeSeen).toBe(false)
    expect(settings.backupSyncError).toBe(ACCOUNT_DELETED_NOTICE)
    expect(settings.backupDirty).toBe(true) // local state untouched — stays for a later pairing
  })

  test('a foreign alarm is not ours (null)', async () => {
    expect(await t.sync.handleSyncAlarm('schedules-sync')).toBeNull()
    expect(await t.sync.handleSyncAlarm('step:r:s1')).toBeNull()
  })

  test('worker start re-arms the cadence and pushes only when dirty; a forced push runs when clean', async () => {
    await pair()
    expect(await t.sync.onWorkerStart()).toEqual({ outcome: 'clean' })
    expect(t.alarms.created.get(BACKUP_SYNC_ALARM)?.when).toBe(t.clock.now().getTime() + BACKUP_SYNC_INTERVAL_MS)

    await importWorkflow(fetchDoc('wf_force', 1))
    const forced = await t.sync.pushNow({ force: true })
    expect(forced).toEqual({ outcome: 'synced', pushed: 1 })
  })
})

/* ------------------------------------------------------------------ */
/* The plan gate + the 402 answer (add-billing tasks 4.1/4.2)            */
/* ------------------------------------------------------------------ */

describe('the backup plan gate (add-billing)', () => {
  const FULL = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
  const FREE = { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }

  test('a paired free device skips the push LOCALLY: no POST, dirty flag stays, pairing intact', async () => {
    await pair()
    // The cache says the plan lacks backup (the heartbeat wrote it).
    const { savePlanCache } = await import('../lib/stores')
    await savePlanCache('dev-1', 'free', FREE, '2026-11-25T08:00:00.000Z')
    await importWorkflow(fetchDoc('wf_gate', 1))
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)

    expect(outcome).toEqual({ outcome: 'plan-required', entitlement: 'backup' })
    expect(t.fetch.calls).toHaveLength(0) // the round trip is never even attempted
    expect((await loadSettings()).backupDirty).toBe(true) // an upgrade flows on a later cycle
    expect((await loadSettings()).deviceToken).toBe('tok-1') // a plan answer NEVER unpairs
    expect((await loadSettings()).paired).toBe(true)
    // The cadence still re-arms: the next cycle retries.
    expect(t.alarms.created.get(BACKUP_SYNC_ALARM)?.when).toBe(t.clock.now().getTime() + BACKUP_SYNC_INTERVAL_MS)
  })

  test('paired but never contacted (no plan cache yet): the push is ATTEMPTED — unknown is not "free"', async () => {
    // Regression: the force push right after pairing runs before the first
    // heartbeat has written a plan cache. With enforcement off that push
    // must reach the backend (billing spec "Enforcement starts with the
    // public launch"); the backend, not the empty cache, decides.
    await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.test' })
    await importWorkflow(fetchDoc('wf_nocache', 1))
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)

    expect(outcome).toEqual({ outcome: 'synced', pushed: 1 })
    expect(t.fetch.calls).toHaveLength(1)
    expect((await loadSettings()).backupDirty).toBe(false)
  })

  test('an upgrade reaches the device: the same dirty flag pushes on the next cycle', async () => {
    await pair()
    const { savePlanCache, loadPlan } = await import('../lib/stores')
    await savePlanCache('dev-1', 'free', FREE, '2026-11-25T08:00:00.000Z')
    await importWorkflow(fetchDoc('wf_upgrade', 1))
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)).toEqual({ outcome: 'plan-required', entitlement: 'backup' })

    // The upgrade's next contact flips the cache (heartbeat side); the
    // unchanged dirty flag then delivers.
    await savePlanCache('dev-1', 'solo', FULL, '2026-11-25T09:00:00.000Z')
    expect((await loadPlan()).entitlements.backup).toBe(true)
    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)
    expect(outcome).toEqual({ outcome: 'synced', pushed: 1 })
    expect(t.fetch.calls).toHaveLength(1)
    expect((await loadSettings()).backupDirty).toBe(false)
  })

  test('a 402 plan-required arriving anyway backs off gracefully: pairing intact, honest error, retry next cycle', async () => {
    await pair()
    const { savePlanCache } = await import('../lib/stores')
    await savePlanCache('dev-1', 'solo', FULL, '2026-11-25T08:00:00.000Z') // the cache said ON — a stale-cache answer
    await importWorkflow(fetchDoc('wf_402', 1))
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.respond(() => jsonResponse(402, { error: 'plan-required', entitlement: 'backup' }))

    const outcome = await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)

    expect(outcome).toEqual({ outcome: 'plan-required', entitlement: 'backup' })
    const settings = await loadSettings()
    expect(settings.deviceToken).toBe('tok-1') // feature answer, not an auth failure
    expect(settings.paired).toBe(true)
    expect(settings.accountDeleted).toBeUndefined()
    expect(settings.backupDirty).toBe(true) // stays for a later upgrade
    expect(settings.backupSyncError).toContain('not part of the current plan')
    // The cache LEARNED the answer: the next cycle skips the round trip.
    const { loadPlan } = await import('../lib/stores')
    expect((await loadPlan()).entitlements.backup).toBe(false)
    const postsBefore = t.fetch.calls.length
    expect(await t.sync.handleSyncAlarm(BACKUP_SYNC_ALARM)).toEqual({ outcome: 'plan-required', entitlement: 'backup' })
    expect(t.fetch.calls).toHaveLength(postsBefore)
  })

  test('an unpaired device is answered before the gate (local-only mode never touches the plan)', async () => {
    // No pairing: the unpaired outcome wins; no plan reads change anything.
    t.sync.onWorkflowsChanged()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const { savePlanCache, loadPlan } = await import('../lib/stores')
    await savePlanCache('dev-1', 'solo', FULL, '2026-11-25T08:00:00.000Z') // a stale cache from an old pairing
    expect(await t.sync.pushNow()).toEqual({ outcome: 'unpaired' })
    expect(t.fetch.calls).toHaveLength(0)
    // loadPlan still resolves inert for the unpaired device.
    expect(await loadPlan()).toEqual({ paired: false, known: false, plan: 'free', entitlements: { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }, hostedAiAvailable: true })
  })
})
