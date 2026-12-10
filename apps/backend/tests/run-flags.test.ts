import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, stepLog, type Account } from './helpers/sync-fixtures.js'
import { applyIngestEntries } from '../src/ingest/apply.js'
import { runFlags, runs, workflows } from '../src/db/schema.js'
import { runAccountDeletion } from '../src/jobs/account-deletion.js'
import { streamAccountExport } from '../src/account/export.js'

/**
 * Run flags (add-ratings-and-autonomy, task 5.2): the web app flags a run
 * (POST /api/v1/runs/:id/flag — session auth, own runs only, one pending flag
 * per run), the OWNING device receives it in its heartbeat reply
 * (`pendingFlags`, unacknowledged only, oldest first) and acknowledges it via
 * `acknowledgedFlagIds` (unknown ids silently ignored). The additive backup
 * fields (`autonomy` + `ratings`) round-trip through the frozen version
 * envelope, and account deletion + the JSON export cover the new table.
 */

const FLAG_URL = (runId: string) => `/api/v1/runs/${runId}/flag`
const HEARTBEAT = '/api/v1/sync/heartbeat'

describe.skipIf(!hasTestDatabase)('run flags (web-app flag → device heartbeat → ack)', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let accountB: Account
  let deviceA: { token: string; deviceId: string }
  let deviceA2: { token: string; deviceId: string }
  let deviceB: { token: string; deviceId: string }
  let runId1: string
  let runId2: string
  let runId3: string

  beforeAll(async () => {
    db = await createTestDatabase('run_flags')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'alice@example.com')
    accountB = await createVerifiedAccount(app, db, 'bob@example.com')
    deviceA = await pairDevice(app, accountA)
    deviceA2 = await pairDevice(app, accountA) // second device, SAME account
    deviceB = await pairDevice(app, accountB)

    await db.db
      .insert(workflows)
      .values({ accountId: accountA.userId, clientId: 'wf-a', name: 'A workflow' })
      .returning({ id: workflows.id })
    await db.db
      .insert(workflows)
      .values({ accountId: accountB.userId, clientId: 'wf-b', name: 'B workflow' })

    // Three runs of A's workflow on device A.
    const seeded = { id: deviceA.deviceId, accountId: accountA.userId, name: 'Browser extension' }
    for (const clientRunId of ['run-1', 'run-2', 'run-3']) {
      await applyIngestEntries({ db: db.db, boss: null }, seeded, {
        entries: [
          runResultEntry({
            runId: clientRunId,
            workflowClientId: 'wf-a',
            workflowName: 'A workflow',
            scheduledDueTime: null,
            triggerKind: 'on-demand',
            log: [stepLog()],
          }),
        ],
      })
    }
    await applyIngestEntries(
      { db: db.db, boss: null },
      { id: deviceB.deviceId, accountId: accountB.userId, name: 'Browser extension' },
      { entries: [runResultEntry({ runId: 'run-b1', workflowClientId: 'wf-b', workflowName: 'B workflow', log: [stepLog()] })] },
    )

    const rows = await db.db.select({ id: runs.id, clientRunId: runs.clientRunId }).from(runs)
    const byClient = (clientRunId: string) => rows.find((row) => row.clientRunId === clientRunId)!.id
    runId1 = byClient('run-1')
    runId2 = byClient('run-2')
    runId3 = byClient('run-3')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

/** Removes every flag row — the lifecycle tests below seed their own. */
async function clearFlags(): Promise<void> {
  await db.db.delete(runFlags)
}

/** Seeds one pending flag on a run with an explicit createdAt (deterministic order). */
async function seedFlag(runId: string, createdAt: string, reason: string | null = null): Promise<{ id: string }> {
  const [run] = await db.db.select({ deviceId: runs.deviceId, workflowId: runs.workflowId }).from(runs).where(eq(runs.id, runId))
  const [flag] = await db.db
    .insert(runFlags)
    .values({ deviceId: run!.deviceId, runId, workflowId: run!.workflowId, reason, createdAt: new Date(createdAt) })
    .returning({ id: runFlags.id })
  return flag!
}

async function heartbeat(token: string, payload: Record<string, unknown> = { nextDue: [], missing: [] }): Promise<{
  status: number
  body: { withdrawnWorkflows: unknown[]; pendingFlags: Array<{ id: string; workflowClientId: string; runId: string; reason: string | null }> }
}> {
  const res = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(token), payload })
  return { status: res.statusCode, body: res.json() as { withdrawnWorkflows: unknown[]; pendingFlags: Array<{ id: string; workflowClientId: string; runId: string; reason: string | null }> } }
}

  it('flags an own run: 201 with the created flag, persisted with the run’s device + workflow', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(runId1),
      headers: { cookie: accountA.sessionCookie },
      payload: { reason: 'Wrong column extracted' },
    })
    expect(res.statusCode).toBe(201)
    const flag = res.json() as { id: string; runId: string; workflowClientId: string; reason: string | null; createdAt: string }
    expect(flag.id).toBeTruthy()
    expect(flag.runId).toBe(runId1)
    expect(flag.workflowClientId).toBe('wf-a')
    expect(flag.reason).toBe('Wrong column extracted')
    expect(new Date(flag.createdAt).getTime()).not.toBeNaN()

    // Persisted shape: the flag rides the RUN's device + workflow (the
    // heartbeat delivery is device-scoped), unacknowledged.
    const [row] = await db.db.select().from(runFlags).where(eq(runFlags.id, flag.id))
    expect(row).toBeDefined()
    expect(row!.deviceId).toBe(deviceA.deviceId)
    expect(row!.runId).toBe(runId1)
    expect(row!.workflowId).not.toBeNull()
    expect(row!.reason).toBe('Wrong column extracted')
    expect(row!.acknowledgedAt).toBeNull()
  })

  it('flags without a reason store null; the response mirrors that', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(runId2),
      headers: { cookie: accountA.sessionCookie },
      payload: {},
    })
    expect(res.statusCode).toBe(201)
    expect((res.json() as { reason: string | null }).reason).toBeNull()
    const [row] = await db.db.select().from(runFlags).where(eq(runFlags.runId, runId2))
    expect(row!.reason).toBeNull()

    // An extra field is contract drift → 400 (strictObject).
    const extra = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(runId3),
      headers: { cookie: accountA.sessionCookie },
      payload: { reason: 'x', level: 3 },
    })
    expect(extra.statusCode).toBe(400)
    expect(extra.json().error).toBe('validation-error')
  })

  it('a run already carrying an unacknowledged flag answers 409 already-flagged', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(runId1),
      headers: { cookie: accountA.sessionCookie },
      payload: { reason: 'again' },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'already-flagged' })
  })

  it('foreign, unknown and malformed run ids are 404 — no existence oracle', async () => {
    // B flagging A's run: indistinguishable from an unknown run.
    const foreign = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(runId1),
      headers: { cookie: accountB.sessionCookie },
      payload: {},
    })
    expect(foreign.statusCode).toBe(404)
    expect(foreign.json()).toEqual({ error: 'not-found' })

    const unknown = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(randomUUID()),
      headers: { cookie: accountA.sessionCookie },
      payload: {},
    })
    expect(unknown.statusCode).toBe(404)

    const malformed = await app.app.inject({
      method: 'POST',
      url: FLAG_URL('not-a-uuid'),
      headers: { cookie: accountA.sessionCookie },
      payload: {},
    })
    expect(malformed.statusCode).toBe(404)

    // Session auth ONLY: no session → 401, a device token is not a session.
    const unauthed = await app.app.inject({ method: 'POST', url: FLAG_URL(runId1), payload: {} })
    expect(unauthed.statusCode).toBe(401)
    const deviceToken = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(runId1),
      headers: withBearer(deviceA.token),
      payload: {},
    })
    expect(deviceToken.statusCode).toBe(401)
  })

  it('the heartbeat reply lists only THIS device’s unacknowledged flags, oldest first', async () => {
    // Deterministic: exactly two seeded flags with explicit createdAt values
    // (the route uses now(), which cannot order reliably within a test run).
    await clearFlags()
    const older = await seedFlag(runId1, '2026-11-30T10:00:00.000Z', 'seeded older')
    const newer = await seedFlag(runId2, '2026-12-01T10:00:00.000Z')

    const res = await heartbeat(deviceA.token)
    expect(res.status).toBe(200)
    // Additive: the pre-existing withdrawnWorkflows list is still there.
    expect(res.body.withdrawnWorkflows).toEqual([])
    // Oldest first; runId is the DEVICE's client run id, not the backend uuid.
    expect(res.body.pendingFlags.map((flag) => flag.runId)).toEqual(['run-1', 'run-2'])
    expect(res.body.pendingFlags[0]).toEqual({ id: older.id, workflowClientId: 'wf-a', runId: 'run-1', reason: 'seeded older' })
    expect(res.body.pendingFlags[1]).toEqual({ id: newer.id, workflowClientId: 'wf-a', runId: 'run-2', reason: null })

    // Another device of the SAME account owns none of them (flags ride the
    // run's device), and neither does the other account's device.
    expect((await heartbeat(deviceA2.token)).body.pendingFlags).toEqual([])
    expect((await heartbeat(deviceB.token)).body.pendingFlags).toEqual([])
  })

  it('acknowledgedFlagIds clears the device’s flags; unknown ids are silently ignored', async () => {
    await clearFlags()
    const first = await seedFlag(runId1, '2026-11-30T10:00:00.000Z')
    const second = await seedFlag(runId2, '2026-12-01T10:00:00.000Z')

    const before = await heartbeat(deviceA.token)
    expect(before.body.pendingFlags.map((flag) => flag.id)).toEqual([first.id, second.id])

    // A non-uuid ack id is contract drift → 400 (the ack list is uuids).
    const badAck = await heartbeat(deviceA.token, { nextDue: [], missing: [], acknowledgedFlagIds: ['not-a-uuid'] })
    expect(badAck.status).toBe(400)

    // One known id + one unknown: the device may ack a flag the backend
    // already cleaned (an unknown id silently matches nothing).
    const ack = await heartbeat(deviceA.token, { nextDue: [], missing: [], acknowledgedFlagIds: [first.id, randomUUID()] })
    expect(ack.status).toBe(200)

    // The acked flag no longer comes back; the untouched one does.
    const after = await heartbeat(deviceA.token)
    expect(after.body.pendingFlags.map((flag) => flag.id)).toEqual([second.id])
    const [ackedRow] = await db.db.select().from(runFlags).where(eq(runFlags.id, first.id))
    expect(ackedRow!.acknowledgedAt).not.toBeNull()

    // Another device cannot ack A's flag (device-scoped write).
    const foreignAck = await heartbeat(deviceB.token, { nextDue: [], missing: [], acknowledgedFlagIds: [second.id] })
    expect(foreignAck.status).toBe(200)
    expect((await heartbeat(deviceA.token)).body.pendingFlags.map((flag) => flag.id)).toEqual([second.id])

    // The owning device acks it → the pending list is empty.
    const finalAck = await heartbeat(deviceA.token, { nextDue: [], missing: [], acknowledgedFlagIds: [second.id] })
    expect(finalAck.status).toBe(200)
    expect((await heartbeat(deviceA.token)).body.pendingFlags).toEqual([])
  })

  it('flagging again after the ack is a NEW pending flag (the 409 only guards live ones)', async () => {
    await clearFlags()
    const res = await app.app.inject({
      method: 'POST',
      url: FLAG_URL(runId1),
      headers: { cookie: accountA.sessionCookie },
      payload: { reason: 'still wrong' },
    })
    expect(res.statusCode).toBe(201)
    const created = res.json() as { id: string }
    const hb = await heartbeat(deviceA.token)
    expect(hb.body.pendingFlags).toEqual([
      { id: created.id, workflowClientId: 'wf-a', runId: 'run-1', reason: 'still wrong' },
    ])
  })
})

describe.skipIf(!hasTestDatabase)('backup additive fields (autonomy + ratings)', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }

  const docV1 = {
    id: 'wf-rated',
    schema: '1.0',
    version: 1,
    name: 'Rated workflow',
    kind: 'fetch',
    permissions: { domains: ['example.com'], writes: false },
    inputs: {},
    steps: [{ id: 's1', type: 'navigate', url: 'https://example.com' }],
  }
  const ratings = [
    { runId: 'run-9', version: 1, verdict: 'good', at: '2026-12-01T10:00:00.000Z' },
    { runId: 'run-10', version: 1, verdict: 'needs-fix', note: 'column moved', at: '2026-12-02T10:00:00.000Z' },
    { runId: 'run-11', version: 1, verdict: 'wrong', at: '2026-12-03T10:00:00.000Z' },
  ]

  beforeAll(async () => {
    db = await createTestDatabase('run_flags_backup')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'carol@example.com')
    deviceA = await pairDevice(app, accountA)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('POST stores autonomy + ratings and GET returns them verbatim; legacy items default', async () => {
    const post = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-rated',
            name: 'Rated workflow',
            versions: { '1': docV1 },
            activeVersion: 1,
            approvals: {},
            testCases: [],
            autonomy: { level: 3 },
            ratings,
          },
          {
            // A LEGACY payload item: no autonomy/ratings fields at all.
            clientId: 'wf-plain',
            name: 'Plain workflow',
            versions: { '1': { ...docV1, id: 'wf-plain' } },
            activeVersion: 1,
            approvals: {},
            testCases: [],
          },
        ],
      },
    })
    expect(post.statusCode).toBe(200)

    const get = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(deviceA.token) })
    expect(get.statusCode).toBe(200)
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    const rated = payload.workflows.find((wf) => wf.clientId === 'wf-rated')!
    expect(rated.autonomy).toEqual({ level: 3 })
    expect(rated.ratings).toEqual(ratings)

    const plain = payload.workflows.find((wf) => wf.clientId === 'wf-plain')!
    expect(plain.ratings).toEqual([])
    expect('autonomy' in plain).toBe(false)

    // The GET payload POSTs back unchanged (the restore round trip).
    const repost = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceA.token),
      payload: { workflows: payload.workflows },
    })
    expect(repost.statusCode).toBe(200)
    const getAgain = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(deviceA.token) })
    expect(getAgain.json()).toEqual(payload)
  })

  it('rejects autonomy levels outside the read-only ladder and malformed ratings', async () => {
    const post = async (item: Record<string, unknown>): Promise<number> =>
      (
        await app.app.inject({
          method: 'POST',
          url: '/api/v1/sync/backup',
          headers: withBearer(deviceA.token),
          payload: { workflows: [{ clientId: 'wf-x', name: 'x', versions: { '1': docV1 }, activeVersion: 1, approvals: {}, testCases: [], ...item }] },
        })
      ).statusCode

    // Level 1 is for write workflows (phase 5) — rejected like every other
    // out-of-ladder value.
    expect(await post({ autonomy: { level: 1 } })).toBe(400)
    expect(await post({ autonomy: { level: 2.5 } })).toBe(400)
    expect(await post({ autonomy: { level: 99 } })).toBe(400)
    expect(await post({ autonomy: { level: 3 }, ratings: [{ runId: 'r', version: 1, verdict: 'meh', at: '2026-12-01T10:00:00.000Z' }] })).toBe(400)
    expect(await post({ autonomy: { level: 3 }, ratings: [{ runId: 'r', version: 1, verdict: 'good', at: 'not-an-instant' }] })).toBe(400)
    expect(await post({ autonomy: { level: 3 }, ratings: [{ runId: '', version: 1, verdict: 'good', at: '2026-12-01T10:00:00.000Z' }] })).toBe(400)
    // Level 0 and 3 are valid rungs.
    expect(await post({ autonomy: { level: 0 } })).toBe(200)
    expect(await post({ autonomy: { level: 3 } })).toBe(200)
  })

  it('caps ratings at 200 per workflow', async () => {
    const many = Array.from({ length: 201 }, (_, index) => ({
      runId: `run-${index}`,
      version: 1,
      verdict: 'good',
      at: '2026-12-01T10:00:00.000Z',
    }))
    const over = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [{ clientId: 'wf-x', name: 'x', versions: { '1': docV1 }, activeVersion: 1, approvals: {}, testCases: [], autonomy: { level: 2 }, ratings: many }],
      },
    })
    expect(over.statusCode).toBe(400)

    const exactly = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [{ clientId: 'wf-x', name: 'x', versions: { '1': docV1 }, activeVersion: 1, approvals: {}, testCases: [], ratings: many.slice(0, 200) }],
      },
    })
    expect(exactly.statusCode).toBe(200)
  })
})

describe.skipIf(!hasTestDatabase)('account deletion + export cover run_flags', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }
  let accountB: Account
  let deviceB: { token: string; deviceId: string }
  let flagId: string

  beforeAll(async () => {
    db = await createTestDatabase('run_flags_rights')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'dele@example.com')
    deviceA = await pairDevice(app, accountA)
    accountB = await createVerifiedAccount(app, db, 'survivor@example.com')
    deviceB = await pairDevice(app, accountB)

    await db.db.insert(workflows).values({ accountId: accountA.userId, clientId: 'wf-del', name: 'Delete me' })
    await db.db.insert(workflows).values({ accountId: accountB.userId, clientId: 'wf-keep', name: 'Keep me' })
    const seeded = { id: deviceA.deviceId, accountId: accountA.userId, name: 'Browser extension' }
    await applyIngestEntries({ db: db.db, boss: null }, seeded, {
      entries: [runResultEntry({ runId: 'run-del', workflowClientId: 'wf-del', workflowName: 'Delete me', log: [stepLog()] })],
    })
    await applyIngestEntries(
      { db: db.db, boss: null },
      { id: deviceB.deviceId, accountId: accountB.userId, name: 'Browser extension' },
      { entries: [runResultEntry({ runId: 'run-keep', workflowClientId: 'wf-keep', workflowName: 'Keep me', log: [stepLog()] })] },
    )
    const flag = await app.app.inject({
      method: 'POST',
      url: FLAG_URL((await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'run-del')))[0]!.id),
      headers: { cookie: accountA.sessionCookie },
      payload: { reason: 'exported and deleted' },
    })
    flagId = (flag.json() as { id: string }).id
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('the export carries the account’s run flags (and only its own)', async () => {
    const chunks: string[] = []
    for await (const chunk of streamAccountExport({ db: db.db }, accountA.userId)) chunks.push(chunk)
    const doc = JSON.parse(chunks.join('')) as {
      runFlags: Array<{ id: string; runId: string; reason: string | null; acknowledgedAt: string | null }>
    }
    expect(doc.runFlags).toHaveLength(1)
    expect(doc.runFlags[0]).toMatchObject({ id: flagId, reason: 'exported and deleted', acknowledgedAt: null })
    // The survivor account's export does not see A's flag.
    const chunksB: string[] = []
    for await (const chunk of streamAccountExport({ db: db.db }, accountB.userId)) chunksB.push(chunk)
    expect((JSON.parse(chunksB.join('')) as { runFlags: unknown[] }).runFlags).toEqual([])
  })

  it('account deletion counts run_flags explicitly and removes them with the runs', async () => {
    const result = await runAccountDeletion(
      { db: db.db, boss: null, log: () => {}, cancelAtProvider: async () => {} },
      { accountId: accountA.userId, requestedVia: 'self' },
    )
    expect(result.userFound).toBe(true)
    expect(result.counts.runFlags).toBe(1)
    expect(result.counts.runs).toBe(1)
    expect(await db.db.select({ id: runFlags.id }).from(runFlags).where(eq(runFlags.id, flagId))).toHaveLength(0)
    expect(await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'run-del'))).toHaveLength(0)
    // The survivor's flag-independent rows are untouched.
    expect(await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'run-keep'))).toHaveLength(1)
  })
})
