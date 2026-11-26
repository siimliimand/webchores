import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { occurrenceIdentity } from '@bwa/workflow-schema'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, stepLog, type Account } from './helpers/sync-fixtures.js'
import { applyIngestEntries } from '../src/ingest/apply.js'
import { runs, stepLogs, workflowVersions, workflows } from '../src/db/schema.js'

/**
 * Web-app read routes (task 9.10 builds the UI on these): session auth,
 * account-scoped everywhere. B sees none of A's workflows or runs; pagination
 * is keyset on startedAt; each run carries its ordered step logs.
 */

describe.skipIf(!hasTestDatabase)('workflow read routes (session auth)', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let accountB: Account
  let deviceA: { token: string; deviceId: string }
  let workflowAId: string
  let runIds: string[] = []

  beforeAll(async () => {
    db = await createTestDatabase('workflows_read')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'alice@example.com')
    accountB = await createVerifiedAccount(app, db, 'bob@example.com')
    deviceA = await pairDevice(app, accountA)
    await pairDevice(app, accountB)

    // Account A: one workflow with two versions, three runs with logs.
    const [workflowA] = await db.db
      .insert(workflows)
      .values({ accountId: accountA.userId, clientId: 'wf-a', name: 'A workflow' })
      .returning({ id: workflows.id })
    workflowAId = workflowA!.id
    await db.db.insert(workflowVersions).values([
      { workflowId: workflowAId, version: 1, doc: { id: 'wf-a', version: 1 } },
      { workflowId: workflowAId, version: 3, doc: { id: 'wf-a', version: 3 } },
    ])

    const seeded = { id: deviceA.deviceId, accountId: accountA.userId, name: 'Browser extension' }
    const batches = [
      runResultEntry({
        runId: 'run-1', workflowClientId: 'wf-a', workflowName: 'A workflow',
        startedAt: '2026-11-20T09:00:00.000Z', finishedAt: '2026-11-20T09:01:00.000Z',
        scheduledDueTime: null, triggerKind: 'on-demand',
        log: [stepLog({ stepId: 's1' }), stepLog({ stepId: 's2', type: 'extract' })],
      }),
      runResultEntry({
        runId: 'run-2', workflowClientId: 'wf-a', workflowName: 'A workflow',
        startedAt: '2026-11-21T09:00:00.000Z', finishedAt: '2026-11-21T09:01:00.000Z',
        scheduledDueTime: null, triggerKind: 'on-demand',
        log: [stepLog({ stepId: 's1', status: 'failed', checks: [{ name: 'x', passed: false }], error: 'boom' })],
      }),
      runResultEntry({
        runId: 'run-3', workflowClientId: 'wf-a', workflowName: 'A workflow',
        startedAt: '2026-11-22T09:00:00.000Z', finishedAt: null,
        scheduledDueTime: '2026-11-22T09:00:00.000Z', triggerKind: 'schedule',
        noticeWanted: false,
        log: [stepLog({ stepId: 's1' })],
      }),
    ]
    for (const batch of batches) {
      await applyIngestEntries({ db: db.db, boss: null }, seeded, { entries: [batch] })
    }
    const runRows = await db.db.select({ id: runs.id, clientRunId: runs.clientRunId }).from(runs).where(eq(runs.workflowId, workflowAId))
    runIds = ['run-1', 'run-2', 'run-3'].map((clientRunId) => runRows.find((row) => row.clientRunId === clientRunId)!.id)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('lists the account’s workflows with active version + last run summary', async () => {
    const res = await app.app.inject({ method: 'GET', url: '/api/v1/workflows', headers: { cookie: accountA.sessionCookie } })
    expect(res.statusCode).toBe(200)
    const payload = res.json() as { workflows: Array<{ id: string; clientId: string; name: string; activeVersion: number | null; lastRun: { id: string; status: string; startedAt: string; finishedAt: string | null } | null }> }
    expect(payload.workflows).toHaveLength(1)
    const wf = payload.workflows[0]!
    expect(wf.clientId).toBe('wf-a')
    expect(wf.name).toBe('A workflow')
    expect(wf.activeVersion).toBe(3) // highest stored version
    expect(wf.lastRun).not.toBeNull()
    expect(wf.lastRun!.id).toBe(runIds[2]) // run-3 (2026-11-22, newest)
    expect(wf.lastRun!.status).toBe('succeeded')
    expect(wf.lastRun!.finishedAt).toBeNull() // still open
  })

  it('returns paginated run history (newest first) with ordered step logs', async () => {
    const page1 = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${workflowAId}/runs?limit=2`, headers: { cookie: accountA.sessionCookie } })
    expect(page1.statusCode).toBe(200)
    const p1 = page1.json() as { runs: Array<{ id: string; startedAt: string; logs: Array<{ seq: number; stepId: string }> }> }
    expect(p1.runs.map((run) => run.id)).toEqual([runIds[2], runIds[1]]) // newest first
    expect(p1.runs[0]!.logs).toHaveLength(1)

    // Keyset: before = last item's startedAt.
    const cursor = p1.runs[1]!.startedAt
    const page2 = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${workflowAId}/runs?limit=2&before=${encodeURIComponent(cursor)}`, headers: { cookie: accountA.sessionCookie } })
    const p2 = page2.json() as { runs: Array<{ id: string }> }
    expect(p2.runs.map((run) => run.id)).toEqual([runIds[0]])

    // Exhausted: empty page.
    const first = p2.runs[0] !== undefined ? (await db.db.select({ startedAt: runs.startedAt }).from(runs).where(eq(runs.id, p2.runs[0]!.id)))[0]!.startedAt.toISOString() : ''
    const page3 = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${workflowAId}/runs?before=${encodeURIComponent(first)}`, headers: { cookie: accountA.sessionCookie } })
    expect((page3.json() as { runs: unknown[] }).runs).toEqual([])

    // Bad query params → 400 validation-error.
    const badLimit = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${workflowAId}/runs?limit=0`, headers: { cookie: accountA.sessionCookie } })
    expect(badLimit.statusCode).toBe(400)
    const badBefore = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${workflowAId}/runs?before=nope`, headers: { cookie: accountA.sessionCookie } })
    expect(badBefore.statusCode).toBe(400)
  })

  it('returns one run + logs by id', async () => {
    // run-1 carries two steps — seq order and metadata come through intact.
    const res = await app.app.inject({ method: 'GET', url: `/api/v1/runs/${runIds[0]}`, headers: { cookie: accountA.sessionCookie } })
    expect(res.statusCode).toBe(200)
    const run = res.json() as { id: string; clientRunId: string; status: string; scheduledDueTime: string | null; triggerKind: string; logs: Array<{ seq: number; stepId: string; checks: unknown; error: string | null }> }
    expect(run.id).toBe(runIds[0])
    expect(run.clientRunId).toBe('run-1')
    expect(run.status).toBe('succeeded')
    expect(run.triggerKind).toBe('on-demand')
    expect(run.scheduledDueTime).toBeNull()
    expect(run.logs.map((log) => log.stepId)).toEqual(['s1', 's2']) // seq order
    expect(run.logs.map((log) => log.seq)).toEqual([0, 1])

    // run-2's failed check + error text are readable from the logs.
    const failed = await app.app.inject({ method: 'GET', url: `/api/v1/runs/${runIds[1]}`, headers: { cookie: accountA.sessionCookie } })
    const failedRun = failed.json() as { clientRunId: string; logs: Array<{ checks: unknown; error: string | null }> }
    expect(failedRun.clientRunId).toBe('run-2')
    expect(failedRun.logs).toHaveLength(1)
    expect(failedRun.logs[0]!.checks).toEqual([{ name: 'x', passed: false }])
    expect(failedRun.logs[0]!.error).toBe('boom')

    const malformed = await app.app.inject({ method: 'GET', url: '/api/v1/runs/not-a-uuid', headers: { cookie: accountA.sessionCookie } })
    expect(malformed.statusCode).toBe(404)
    const unknown = await app.app.inject({ method: 'GET', url: `/api/v1/runs/00000000-0000-0000-0000-000000000000`, headers: { cookie: accountA.sessionCookie } })
    expect(unknown.statusCode).toBe(404)
  })

  it('scopes everything to the account: B sees none of A’s workflows or runs', async () => {
    const listB = await app.app.inject({ method: 'GET', url: '/api/v1/workflows', headers: { cookie: accountB.sessionCookie } })
    expect(listB.statusCode).toBe(200)
    expect((listB.json() as { workflows: unknown[] }).workflows).toEqual([])

    const runsB = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${workflowAId}/runs`, headers: { cookie: accountB.sessionCookie } })
    expect(runsB.statusCode).toBe(404)

    const runB = await app.app.inject({ method: 'GET', url: `/api/v1/runs/${runIds[0]}`, headers: { cookie: accountB.sessionCookie } })
    expect(runB.statusCode).toBe(404)

    const unauthed = await app.app.inject({ method: 'GET', url: '/api/v1/workflows' })
    expect(unauthed.statusCode).toBe(401)
    const deviceTokenOnSession = await app.app.inject({ method: 'GET', url: '/api/v1/workflows', headers: withBearer(deviceA.token) })
    expect(deviceTokenOnSession.statusCode).toBe(401)
  })

  it('soft-deleted workflows are not listed and their runs are not reachable', async () => {
    await db.db.update(workflows).set({ deletedAt: new Date() }).where(eq(workflows.id, workflowAId))
    const firstRunId = runIds[0]!
    try {
      const list = await app.app.inject({ method: 'GET', url: '/api/v1/workflows', headers: { cookie: accountA.sessionCookie } })
      expect((list.json() as { workflows: unknown[] }).workflows).toEqual([])
      const history = await app.app.inject({ method: 'GET', url: `/api/v1/workflows/${workflowAId}/runs`, headers: { cookie: accountA.sessionCookie } })
      expect(history.statusCode).toBe(404)
      // The run row itself still exists (history survives) and is account-gated.
      const one = await app.app.inject({ method: 'GET', url: `/api/v1/runs/${firstRunId}`, headers: { cookie: accountA.sessionCookie } })
      expect(one.statusCode).toBe(200) // run scope is via account, not via workflow visibility
    } finally {
      await db.db.update(workflows).set({ deletedAt: null }).where(eq(workflows.id, workflowAId))
    }
  })

  it('the expected-run identity of a scheduled run is stored for observability', async () => {
    const scheduledRunId = runIds[2]!
    const [runRow] = await db.db.select().from(runs).where(eq(runs.id, scheduledRunId))
    expect(runRow!.occurrenceIdentity).toBe(occurrenceIdentity('wf-a', '2026-11-22T09:00:00.000Z'))
    const logs = await db.db.select().from(stepLogs).where(eq(stepLogs.runId, scheduledRunId))
    expect(logs).toHaveLength(1)
  })
})
