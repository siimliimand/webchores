/**
 * The account backup push's unit tests (task 9.13/A3): fake alarms + fake
 * fetch + the REAL stores over MemoryDriver. Covered: the payload builder
 * (ALL versions keyed by the decimal string, docs verbatim, approvals keyed
 * per version, activeVersion, testCases []), the persisted dirty-flag retry
 * on the cadence, the 30 s arm-if-absent debounce, success clearing dirty +
 * error, unpaired skip and the 401 revocation path.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { BackupWorkflowWire, FetchLike, SyncBackupWirePayload } from '../lib/backend'
import { ACCOUNT_DELETED_NOTICE } from '../lib/backend'
import { importWorkflow, loadSettings, recordApproval, updateSettings } from '../lib/stores'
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

async function pair(): Promise<void> {
  await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.test' })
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

describe('buildBackupPayload', () => {
  test('every workflow, ALL versions keyed by the decimal string, docs verbatim, approvals keyed, activeVersion', async () => {
    const v1 = fetchDoc('wf_backup', 1)
    const v2 = makeDoc({ ...structuredClone(v1), version: 2, name: 'Fetch wf_backup v2' })
    await importWorkflow(v1)
    await importWorkflow(v2)
    await recordApproval('wf_backup', 2, { requestedOrigins: ['*://*.portal.supplier.example/*'], requestedOptionalPermissions: [] })
    const { setActiveVersion } = await import('../lib/stores')
    await setActiveVersion('wf_backup', 2)
    const { loadWorkflows } = await import('../lib/stores')

    const payload = buildBackupPayload(await loadWorkflows())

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
    // The v1 store holds no workflow-level test cases.
    expect(wire.testCases).toEqual([])
  })

  test('an unapproved draft is INCLUDED (an account-level replace would soft-delete it otherwise)', async () => {
    await importWorkflow(fetchDoc('wf_draft', 1))
    const { loadWorkflows } = await import('../lib/stores')
    const payload = buildBackupPayload(await loadWorkflows())
    expect(payload.workflows).toHaveLength(1)
    const wire = payload.workflows[0] as BackupWorkflowWire
    expect(wire.approvals).toEqual({})
    expect(wire.activeVersion).toBeNull()
    expect(Object.keys(wire.versions)).toEqual(['1'])
  })

  test('an empty workflow store builds an honest empty payload', async () => {
    const { loadWorkflows } = await import('../lib/stores')
    expect(buildBackupPayload(await loadWorkflows())).toEqual({ workflows: [] })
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
