import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, desc, eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, workflowDoc, type Account } from './helpers/sync-fixtures.js'
import { workflowAudit, workflows } from '../src/db/schema.js'
import { replaceAccountBackup } from '../src/sync/backup.js'
import { runAccountDeletion } from '../src/jobs/account-deletion.js'

/**
 * The server-side workflow audit log (change harden-for-public-launch,
 * tasks 1.1): every backup, restore fetch, reported approval, schedule
 * ownership move and workflow deletion writes its `workflow_audit` entry in
 * the SAME transaction as the change — per-event tests here, plus the
 * rollback case (device-sync spec "Backup write fails": a failed backup
 * leaves NO audit entry behind).
 */

const BACKUP = '/api/v1/sync/backup'
const SCHEDULES = '/api/v1/sync/schedules'

interface AuditRow {
  event: string
  version: number | null
  actorKind: string
  actorId: string
  detail: { fromDeviceId?: string; toDeviceId?: string } | null
  at: Date
}

async function auditFor(db: TestDatabase, accountId: string, clientId: string): Promise<AuditRow[]> {
  return db.db
    .select({
      event: workflowAudit.event,
      version: workflowAudit.version,
      actorKind: workflowAudit.actorKind,
      actorId: workflowAudit.actorId,
      detail: workflowAudit.detail,
      at: workflowAudit.at,
    })
    .from(workflowAudit)
    .innerJoin(workflows, eq(workflows.id, workflowAudit.workflowId))
    .where(and(eq(workflowAudit.accountId, accountId), eq(workflows.clientId, clientId)))
    // version desc as the tiebreak: rows written by one push share the
    // change's instant, and the newest version reads first.
    .orderBy(desc(workflowAudit.at), desc(workflowAudit.version))
}

describe.skipIf(!hasTestDatabase)('workflow audit (task 1.1)', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }
  let deviceA2: { token: string; deviceId: string }
  let deviceB: { token: string; deviceId: string }

  const docV1 = workflowDoc('wf-a', 1, 'Monthly statements')
  const docV2 = workflowDoc('wf-a', 2, 'Monthly statements')
  const docWf2 = workflowDoc('wf-b', 1, 'Weekly digest')

  beforeAll(async () => {
    db = await createTestDatabase('workflow_audit')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'audit-alice@example.com')
    deviceA = await pairDevice(app, accountA)
    deviceA2 = await pairDevice(app, accountA)
    const accountB = await createVerifiedAccount(app, db, 'audit-bob@example.com')
    deviceB = await pairDevice(app, accountB)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('backup writes one version-backed-up entry per NEW version, with the device as actor', async () => {
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-a',
            name: 'Monthly statements',
            versions: { '1': docV1, '2': docV2 },
            activeVersion: 2,
            approvals: {},
            testCases: [],
          },
        ],
      },
    })
    expect(post.statusCode).toBe(200)

    const entries = await auditFor(db, accountA.userId, 'wf-a')
    expect(entries.map((e) => [e.event, e.version])).toEqual([
      ['version-backed-up', 2],
      ['version-backed-up', 1],
    ])
    for (const entry of entries) {
      expect(entry.actorKind).toBe('device')
      expect(entry.actorId).toBe(deviceA.deviceId)
    }
  })

  it('a full-state re-push of unchanged versions writes no new entries', async () => {
    const before = await countAudit(db)
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-a',
            name: 'Monthly statements',
            versions: { '1': docV1, '2': docV2 },
            activeVersion: 2,
            approvals: {},
            testCases: [],
          },
        ],
      },
    })
    expect(post.statusCode).toBe(200)
    expect(await countAudit(db)).toBe(before)
  })

  it('an approval report writes version-approved-on-device; an unchanged re-report does not', async () => {
    const approvedAt = '2026-12-10T08:00:00.000Z'
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-a',
            name: 'Monthly statements',
            versions: { '1': docV1, '2': docV2 },
            activeVersion: 2,
            approvals: { '2': { approvedAt } },
            testCases: [],
          },
        ],
      },
    })
    expect(post.statusCode).toBe(200)
    const entries = await auditFor(db, accountA.userId, 'wf-a')
    expect(entries.filter((e) => e.event === 'version-approved-on-device')).toHaveLength(1)
    const approval = entries.find((e) => e.event === 'version-approved-on-device')!
    expect(approval.version).toBe(2)
    expect(approval.actorId).toBe(deviceA.deviceId)

    // Same report again → no new entry.
    const before = await countAudit(db)
    const again = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-a',
            name: 'Monthly statements',
            versions: { '1': docV1, '2': docV2 },
            activeVersion: 2,
            approvals: { '2': { approvedAt } },
            testCases: [],
          },
        ],
      },
    })
    expect(again.statusCode).toBe(200)
    expect(await countAudit(db)).toBe(before)
  })

  it('a workflow absent from the payload is soft-deleted WITH its workflow-deleted entry', async () => {
    // Seed wf-b first, then drop it from the device's full state.
    const seed = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-b',
            name: 'Weekly digest',
            versions: { '1': docWf2 },
            activeVersion: 1,
            approvals: {},
            testCases: [],
          },
        ],
      },
    })
    expect(seed.statusCode).toBe(200)

    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-a', // wf-b is gone from this device's state
            name: 'Monthly statements',
            versions: { '1': docV1, '2': docV2 },
            activeVersion: 2,
            approvals: {},
            testCases: [],
          },
        ],
      },
    })
    expect(post.statusCode).toBe(200)
    expect(post.json()).toEqual({ ok: true }) // the wire answers ok; the deleted count is internal

    const entries = await auditFor(db, accountA.userId, 'wf-b')
    expect(entries.map((e) => e.event)).toEqual(['workflow-deleted', 'version-backed-up']) // newest first: the delete, then the seed push
    const deleted = entries[0]!
    expect(deleted.actorId).toBe(deviceA.deviceId)
    expect(deleted.version).toBeNull()
  })

  it('a restore (GET backup) writes version-restored entries for the fetching device', async () => {
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA2.token) })
    expect(get.statusCode).toBe(200)
    const payload = get.json() as { workflows: Array<{ clientId: string }> }
    expect(payload.workflows.map((w) => w.clientId)).toEqual(['wf-a'])

    const entries = await auditFor(db, accountA.userId, 'wf-a')
    const restores = entries.filter((e) => e.event === 'version-restored')
    expect(restores).toHaveLength(1)
    expect(restores[0]!.actorId).toBe(deviceA2.deviceId)
    expect(restores[0]!.version).toBe(2)
  })

  it('an ownership move writes ONE schedule-moved entry naming both devices', async () => {
    const trigger = { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC', lateRunHours: 6 }
    const first = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: { schedules: [{ workflowClientId: 'wf-a', workflowName: 'Monthly statements', trigger, workflowVersion: 2 }], withdrawn: [] },
    })
    expect(first.statusCode).toBe(200)

    const second = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA2.token),
      payload: { schedules: [{ workflowClientId: 'wf-a', workflowName: 'Monthly statements', trigger, workflowVersion: 2 }], withdrawn: [] },
    })
    expect(second.statusCode).toBe(200)

    const entries = await auditFor(db, accountA.userId, 'wf-a')
    const moves = entries.filter((e) => e.event === 'schedule-moved')
    expect(moves).toHaveLength(1)
    expect(moves[0]!.actorKind).toBe('device')
    expect(moves[0]!.actorId).toBe(deviceA2.deviceId) // the new owner
    expect(moves[0]!.detail).toEqual({ fromDeviceId: deviceA.deviceId, toDeviceId: deviceA2.deviceId })

    // A stale re-registration (dropped, no move) adds no second entry.
    const stale = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: { schedules: [{ workflowClientId: 'wf-a', workflowName: 'Monthly statements', trigger, workflowVersion: 2 }], withdrawn: [] },
    })
    expect(stale.statusCode).toBe(200)
    expect((await auditFor(db, accountA.userId, 'wf-a')).filter((e) => e.event === 'schedule-moved')).toHaveLength(1)
  })

  it('audit entries hold no workflow content', async () => {
    const rows = await db.db.select().from(workflowAudit)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      const keys = Object.keys(row)
      expect(keys).not.toContain('doc')
      expect(JSON.stringify(row)).not.toContain('navigate')
      expect(JSON.stringify(row)).not.toContain('example.com')
    }
  })

  it('a mid-transaction failure rolls the audit entries back with the change (no orphan events)', async () => {
    const before = await countAudit(db)

    // A payload whose SECOND workflow cannot be serialized poisons the
    // transaction after the first workflow's versions and audit entries were
    // already written: the whole transaction (change + entries) must roll
    // back together. Called directly (the HTTP layer's JSON cannot carry the
    // getter) — replaceAccountBackup owns the transaction.
    const poisonedDoc = {
      get poisoned() {
        throw new Error('serialization boom')
      },
    }
    await expect(
      replaceAccountBackup(db.db, {
        accountId: accountA.userId,
        deviceId: deviceB.deviceId,
        workflows: [
          {
            clientId: 'wf-good',
            name: 'Survives until the commit',
            versions: { '1': workflowDoc('wf-good', 1) },
            activeVersion: 1,
            approvals: {},
            testCases: [],
            ratings: [],
          },
          {
            clientId: 'wf-poison',
            name: 'Kills the transaction',
            versions: { '1': poisonedDoc },
            activeVersion: 1,
            approvals: {},
            testCases: [],
            ratings: [],
          },
        ],
      }),
    ).rejects.toThrow()

    expect(await countAudit(db)).toBe(before)
  })
  it('GET /api/v1/workflows/:id/audit answers the session-authed history, account-scoped', async () => {
    // deviceA pushed wf-a + the history above; device A's display name is
    // the pairing default ("Browser extension").
    const list = await app.app.inject({
      method: 'GET',
      url: '/api/v1/workflows',
      headers: { cookie: accountA.sessionCookie },
    })
    expect(list.statusCode).toBe(200)
    const { workflows: listed } = list.json() as { workflows: Array<{ id: string; clientId: string }> }
    const wfA = listed.find((w) => w.clientId === 'wf-a')!
    expect(wfA).toBeDefined()

    const audit = await app.app.inject({
      method: 'GET',
      url: `/api/v1/workflows/${wfA.id}/audit`,
      headers: { cookie: accountA.sessionCookie },
    })
    expect(audit.statusCode).toBe(200)
    const body = audit.json() as {
      audit: Array<{ id: string; event: string; version: number | null; actorKind: string; actorId: string; actorName: string; at: string }>
    }
    expect(body.audit.length).toBeGreaterThan(0)
    for (const entry of body.audit) {
      expect(entry.id).toBeTruthy()
      expect(['version-backed-up', 'version-restored', 'version-approved-on-device', 'workflow-deleted', 'schedule-moved']).toContain(entry.event)
      expect(entry.actorKind).toBe('device')
      expect(entry.actorName).toBe('Browser extension')
      expect(entry.at).toBeTruthy()
      // Metadata only: no content field exists on the wire.
      expect(Object.keys(entry)).not.toContain('doc')
    }

    // Newest first.
    const times = body.audit.map((entry) => entry.at)
    expect([...times].sort().reverse()).toEqual(times)

    // Another account gets the honest 404 (no existence oracle), and so do
    // malformed ids.
    const stranger = await createVerifiedAccount(app, db, 'audit-stranger@example.com')
    const strangerGet = await app.app.inject({
      method: 'GET',
      url: `/api/v1/workflows/${wfA.id}/audit`,
      headers: { cookie: stranger.sessionCookie },
    })
    expect(strangerGet.statusCode).toBe(404)
    const malformed = await app.app.inject({
      method: 'GET',
      url: '/api/v1/workflows/not-a-uuid/audit',
      headers: { cookie: accountA.sessionCookie },
    })
    expect(malformed.statusCode).toBe(404)

    // Unauthenticated is 401.
    const anon = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${wfA.id}/audit` })
    expect(anon.statusCode).toBe(401)
  })

  it('account deletion removes the audit rows and counts them in the receipt', async () => {
    const accountC = await createVerifiedAccount(app, db, 'audit-carol@example.com')
    const deviceC = await pairDevice(app, accountC)
    const push = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceC.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-c',
            name: 'Carol workflow',
            versions: { '1': workflowDoc('wf-c', 1, 'Carol workflow') },
            activeVersion: 1,
            approvals: {},
            testCases: [],
          },
        ],
      },
    })
    expect(push.statusCode).toBe(200)
    const before = await db.db
      .select({ id: workflowAudit.id })
      .from(workflowAudit)
      .where(eq(workflowAudit.accountId, accountC.userId))
    expect(before.length).toBeGreaterThan(0)

    const result = await runAccountDeletion(
      { db: db.db, boss: null, cancelAtProvider: async () => {}, log: () => {} },
      { accountId: accountC.userId, requestedVia: 'self' },
    )
    expect(result.userFound).toBe(true)
    expect(result.counts.workflowAudit).toBe(before.length)
    expect(
      await db.db
        .select({ id: workflowAudit.id })
        .from(workflowAudit)
        .where(eq(workflowAudit.accountId, accountC.userId)),
    ).toHaveLength(0)
  })
})

/** Total audit row count (the shared baseline for the no-noise tests). */
async function countAudit(db: TestDatabase): Promise<number> {
  const rows = await db.db.select({ id: workflowAudit.id }).from(workflowAudit)
  return rows.length
}
