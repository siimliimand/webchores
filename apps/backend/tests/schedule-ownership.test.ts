import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { occurrenceIdentity, type ScheduleTrigger } from '@bwa/workflow-schema'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, stepLog, type Account } from './helpers/sync-fixtures.js'
import { expectedRuns, runs, scheduleRegistrations, workflows } from '../src/db/schema.js'
import { LogAlerts } from '../src/jobs/alerts.js'

/**
 * One device per schedule (harden-run-correctness tasks 5.1 + 5.3 + 5.4,
 * design decision 8): a registration by another device MOVES ownership (the
 * account holds a single live registration per workflow); the former owner
 * learns about the withdrawal through its contact responses'
 * `withdrawnWorkflows` list until its own schedules sync acknowledges it; a
 * stale full-state sync must not steal the schedule back; and a run result
 * delivered by a non-owning device is STORED and flagged duplicate-device
 * (the accepted catch-up-before-first-contact edge).
 */

const SCHEDULES = '/api/v1/sync/schedules'
const HEARTBEAT = '/api/v1/sync/heartbeat'
const INGEST = '/api/v1/ingest'

const daily: ScheduleTrigger = { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC', lateRunHours: 6 }

function schedulesPayload(schedules: unknown[], withdrawn: string[] = []) {
  return { schedules, withdrawn }
}

function scheduleItem(clientId: string, name: string, trigger: unknown, version = 1) {
  return { workflowClientId: clientId, workflowName: name, trigger, workflowVersion: version }
}

interface RegistrationView {
  id: string
  deviceId: string
  withdrawnAt: Date | null
  withdrawnReason: string | null
  clientId: string
  workflowId: string
}

describe.skipIf(!hasTestDatabase)('one device per schedule', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let deviceA: { token: string; deviceId: string }
  let deviceB: { token: string; deviceId: string }

  const alerts = (): LogAlerts => app.alerts as LogAlerts

  /** Registration row for one device + client id (joined with the workflow). */
  async function registrationOf(deviceId: string, clientId: string): Promise<RegistrationView | undefined> {
    const [row] = await db.db
      .select({
        id: scheduleRegistrations.id,
        deviceId: scheduleRegistrations.deviceId,
        withdrawnAt: scheduleRegistrations.withdrawnAt,
        withdrawnReason: scheduleRegistrations.withdrawnReason,
        clientId: workflows.clientId,
        workflowId: scheduleRegistrations.workflowId,
      })
      .from(scheduleRegistrations)
      .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
      .where(and(eq(scheduleRegistrations.deviceId, deviceId), eq(workflows.clientId, clientId)))
      .limit(1)
    return row
  }

  async function sync(
    device: { token: string },
    schedules: unknown[],
    withdrawn: string[] = [],
  ): Promise<{ status: number; body: { ok?: boolean; withdrawnWorkflows?: Array<{ clientId: string; name: string; withdrawnAtIso: string }> } }> {
    const res = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(device.token),
      payload: schedulesPayload(schedules, withdrawn),
    })
    return { status: res.statusCode, body: res.json() }
  }

  async function heartbeat(
    device: { token: string },
    nextDue: string[] = [],
  ): Promise<{ status: number; body: { withdrawnWorkflows?: Array<{ clientId: string; name: string; withdrawnAtIso: string }> } }> {
    const res = await app.app.inject({
      method: 'POST',
      url: HEARTBEAT,
      headers: withBearer(device.token),
      payload: {
        nextDue: nextDue.map((clientId) => ({ workflowClientId: clientId, nextDueTime: '2026-12-10T09:00:00.000Z' })),
      },
    })
    return { status: res.statusCode, body: res.json() }
  }

  beforeAll(async () => {
    db = await createTestDatabase('schedule_ownership')
    app = await createTestApp(db)
    account = await createVerifiedAccount(app, db, 'owner@example.com')
    // Two paired devices of the SAME account: the laptop-A/laptop-B story.
    deviceA = await pairDevice(app, account)
    deviceB = await pairDevice(app, account)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('restore + approval on a second device moves ownership; the old device withdraws at its next contact (5.4)', async () => {
    // Laptop A schedules the workflow.
    const first = await sync(deviceA, [scheduleItem('wf-move', 'Daily statements', daily)])
    expect(first.status).toBe(200)
    expect(first.body).toEqual({ ok: true, withdrawnWorkflows: [] })
    const aBefore = await registrationOf(deviceA.deviceId, 'wf-move')
    expect(aBefore!.withdrawnAt).toBeNull()
    expect(aBefore!.withdrawnReason).toBeNull()
    const aExpected = await db.db
      .select()
      .from(expectedRuns)
      .where(eq(expectedRuns.scheduleRegistrationId, aBefore!.id))
    expect(aExpected.length).toBeGreaterThan(0)
    expect(aExpected.every((row) => row.withdrawnAt === null)).toBe(true)

    // Laptop B restores and approves the same workflow: ownership moves.
    const alertsBefore = alerts().sent.length
    const second = await sync(deviceB, [scheduleItem('wf-move', 'Daily statements', daily, 2)])
    expect(second.status).toBe(200)
    expect(second.body).toEqual({ ok: true, withdrawnWorkflows: [] })

    const aRow = await registrationOf(deviceA.deviceId, 'wf-move')
    expect(aRow!.withdrawnAt).not.toBeNull()
    expect(aRow!.withdrawnReason).toBe('ownership-moved')
    const bRow = await registrationOf(deviceB.deviceId, 'wf-move')
    expect(bRow!.withdrawnAt).toBeNull()
    expect(bRow!.withdrawnReason).toBeNull()
    // Exactly ONE live registration for the workflow (the owning device).
    const liveRows = await db.db
      .select({ deviceId: scheduleRegistrations.deviceId })
      .from(scheduleRegistrations)
      .where(and(eq(scheduleRegistrations.workflowId, aRow!.workflowId), isNull(scheduleRegistrations.withdrawnAt)))
    expect(liveRows).toEqual([{ deviceId: deviceB.deviceId }])
    // A's still-open expected runs stop counting for the detector; B got its own.
    const aRowsAfter = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, deviceA.deviceId))
    expect(aRowsAfter.length).toBeGreaterThan(0)
    expect(aRowsAfter.every((row) => row.withdrawnAt !== null)).toBe(true)
    const bRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, deviceB.deviceId))
    expect(bRows.length).toBeGreaterThan(0)
    expect(bRows.every((row) => row.withdrawnAt === null)).toBe(true)
    // No scheduler-health noise for the transitional state.
    expect(alerts().sent.slice(alertsBefore)).toHaveLength(0)

    // A's next contact: the withdrawal notice, with the pinned wire shape.
    const contact = await heartbeat(deviceA, ['wf-move'])
    expect(contact.status).toBe(200)
    expect(contact.body.withdrawnWorkflows).toEqual([
      { clientId: 'wf-move', name: 'Daily statements', withdrawnAtIso: aRow!.withdrawnAt!.toISOString() },
    ])
    // Still unacknowledged → the notice re-delivers on every contact.
    const contact2 = await heartbeat(deviceA, ['wf-move'])
    expect(contact2.body.withdrawnWorkflows).toHaveLength(1)

    // A acknowledges: its next schedules sync no longer carries the workflow.
    const ack = await sync(deviceA, [])
    expect(ack.status).toBe(200)
    expect(ack.body).toEqual({ ok: true, withdrawnWorkflows: [] })
    const aAcked = await registrationOf(deviceA.deviceId, 'wf-move')
    expect(aAcked!.withdrawnReason).toBe('device')
    const after = await heartbeat(deviceA, ['wf-move'])
    expect(after.body.withdrawnWorkflows).toEqual([])
  })

  it('a stale full-state sync does not steal the schedule back; a fresh approval after acknowledgement moves it again', async () => {
    // A owns wf-back, then B takes it: A's withdrawal is unacknowledged.
    // (B's payload is its full state — it still holds wf-move from the first
    // test, so it must keep naming it.)
    await sync(deviceA, [scheduleItem('wf-back', 'Back and forth', daily)])
    await sync(deviceB, [scheduleItem('wf-move', 'Daily statements', daily, 2), scheduleItem('wf-back', 'Back and forth', daily)])
    expect((await registrationOf(deviceA.deviceId, 'wf-back'))!.withdrawnReason).toBe('ownership-moved')

    // A's stale full-state sync still names the workflow → DROPPED: no
    // revival, no ownership move, and the response tells A in the same
    // exchange.
    const stale = await sync(deviceA, [scheduleItem('wf-back', 'Back and forth', daily)])
    expect(stale.status).toBe(200)
    expect(stale.body.withdrawnWorkflows).toEqual([
      expect.objectContaining({ clientId: 'wf-back', name: 'Back and forth' }),
    ])
    const aStale = await registrationOf(deviceA.deviceId, 'wf-back')
    expect(aStale!.withdrawnAt).not.toBeNull()
    expect(aStale!.withdrawnReason).toBe('ownership-moved')
    const bStale = await registrationOf(deviceB.deviceId, 'wf-back')
    expect(bStale!.withdrawnAt).toBeNull()
    // B's expected runs untouched by A's stale payload.
    const bRuns = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, deviceB.deviceId))
    expect(bRuns.length).toBeGreaterThan(0)
    expect(bRuns.every((row) => row.withdrawnAt === null)).toBe(true)

    // A acknowledges (payload omits the workflow once)…
    const ack = await sync(deviceA, [])
    expect(ack.body.withdrawnWorkflows).toEqual([])
    expect((await registrationOf(deviceA.deviceId, 'wf-back'))!.withdrawnReason).toBe('device')

    // …then deliberately re-approves on A: ownership moves back, and now B
    // is the one that withdraws at its next contact.
    const moveBack = await sync(deviceA, [scheduleItem('wf-back', 'Back and forth', daily, 3)])
    expect(moveBack.status).toBe(200)
    expect((await registrationOf(deviceA.deviceId, 'wf-back'))!.withdrawnAt).toBeNull()
    const bMoved = await registrationOf(deviceB.deviceId, 'wf-back')
    expect(bMoved!.withdrawnAt).not.toBeNull()
    expect(bMoved!.withdrawnReason).toBe('ownership-moved')
    const bContact = await heartbeat(deviceB, ['wf-back'])
    expect(bContact.body.withdrawnWorkflows).toEqual([
      expect.objectContaining({ clientId: 'wf-back', name: 'Back and forth' }),
    ])
  })

  it('same-device re-registration and explicit withdrawal never create a self-notice', async () => {
    const first = await sync(deviceB, [scheduleItem('wf-keep', 'Stays here', daily)])
    expect(first.body).toEqual({ ok: true, withdrawnWorkflows: [] })
    const again = await sync(deviceB, [scheduleItem('wf-keep', 'Stays here', daily, 2)])
    expect(again.status).toBe(200)
    expect(again.body).toEqual({ ok: true, withdrawnWorkflows: [] })
    const row = await registrationOf(deviceB.deviceId, 'wf-keep')
    expect(row!.withdrawnAt).toBeNull()
    expect(row!.withdrawnReason).toBeNull()

    // The device withdrawing its own schedule knows about it: reason
    // 'device', and no withdrawal notice comes back on contact.
    const withdraw = await sync(deviceB, [], ['wf-keep'])
    expect(withdraw.status).toBe(200)
    expect(withdraw.body).toEqual({ ok: true, withdrawnWorkflows: [] })
    const withdrawnRow = await registrationOf(deviceB.deviceId, 'wf-keep')
    expect(withdrawnRow!.withdrawnAt).not.toBeNull()
    expect(withdrawnRow!.withdrawnReason).toBe('device')
    const contact = await heartbeat(deviceB)
    expect(contact.body.withdrawnWorkflows).toEqual([])
  })

  it('after acknowledgement, a still-listed schedule alerts as unexpected again', async () => {
    // wf-move was acknowledged in the first test (A's sync dropped it), so
    // A listing it in nextDue is a REAL discrepancy now.
    const alertsBefore = alerts().sent.filter((a) => a.kind === 'unexpected-schedule').length
    await heartbeat(deviceA, ['wf-move'])
    const fresh = alerts().sent.filter((a) => a.kind === 'unexpected-schedule')
    expect(fresh.length).toBe(alertsBefore + 1)
    expect(fresh.at(-1)!.details).toMatchObject({ workflowClientId: 'wf-move' })
  })

  it('flags a scheduled result from a non-owning device as a duplicate-device run (5.3)', async () => {
    // B re-registers wf-move (fresh approval): the earlier intervening
    // full-state replaces withdrew it, so nobody owns it right now — this
    // also proves re-registration after acknowledgement revives ownership.
    const reOwn = await sync(deviceB, [scheduleItem('wf-move', 'Daily statements', daily, 3)])
    expect(reOwn.status).toBe(200)
    expect(reOwn.body.withdrawnWorkflows).toEqual([])
    expect((await registrationOf(deviceB.deviceId, 'wf-move'))!.withdrawnAt).toBeNull()

    // B owns wf-move; A delivers a late scheduled result → stored, flagged.
    const flagged = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-dup-late',
            workflowClientId: 'wf-move',
            workflowName: 'Daily statements',
            scheduledDueTime: '2026-12-15T09:00:00.000Z',
          }),
        ],
      },
    })
    expect(flagged.statusCode).toBe(200)
    const [lateRun] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-dup-late'))
    expect(lateRun!.deviceId).toBe(deviceA.deviceId)
    expect(lateRun!.duplicateDevice).toBe(true)

    // The owning device's own result is not flagged.
    await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceB.token),
      payload: {
        entries: [runResultEntry({ runId: 'run-dup-owner', workflowClientId: 'wf-move', workflowName: 'Daily statements' })],
      },
    })
    const [ownerRun] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-dup-owner'))
    expect(ownerRun!.duplicateDevice).toBe(false)

    // On-demand runs have no schedule to co-own: never flagged.
    await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-dup-ondemand',
            workflowClientId: 'wf-move',
            workflowName: 'Daily statements',
            scheduledDueTime: null,
            triggerKind: 'on-demand',
          }),
        ],
      },
    })
    const [onDemand] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-dup-ondemand'))
    expect(onDemand!.duplicateDevice).toBe(false)

    // A scheduled result for a workflow nobody has registered: not flagged.
    await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [runResultEntry({ runId: 'run-dup-ghost', workflowClientId: 'wf-ghost', workflowName: 'Ghost' })],
      },
    })
    const [ghost] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-dup-ghost'))
    expect(ghost!.duplicateDevice).toBe(false)
  })

  it('the accepted edge end-to-end: the former owner’s catch-up settles its withdrawn expected run, flagged', async () => {
    // From the first test: A's expected runs for wf-move were withdrawn at
    // the ownership move. A's offline catch-up delivers one of them now.
    const withdrawnRow = await db.db
      .select({
        id: expectedRuns.id,
        identity: expectedRuns.identity,
        dueTime: expectedRuns.dueTime,
        workflowId: expectedRuns.workflowId,
      })
      .from(expectedRuns)
      .where(and(eq(expectedRuns.deviceId, deviceA.deviceId), eq(expectedRuns.state, 'expected')))
      .orderBy(asc(expectedRuns.dueTime))
      .limit(1)
    expect(withdrawnRow[0]).toBeDefined()
    const [workflow] = await db.db.select({ clientId: workflows.clientId }).from(workflows).where(eq(workflows.id, withdrawnRow[0]!.workflowId))

    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-dup-catchup',
            workflowClientId: workflow!.clientId,
            workflowName: 'Daily statements',
            scheduledDueTime: withdrawnRow[0]!.dueTime.toISOString(),
            log: [stepLog()],
          }),
        ],
      },
    })
    expect(res.statusCode).toBe(200)

    // Stored + flagged…
    const [run] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-dup-catchup'))
    expect(run!.duplicateDevice).toBe(true)
    expect(run!.occurrenceIdentity).toBe(occurrenceIdentity(workflow!.clientId, withdrawnRow[0]!.dueTime.toISOString()))
    // …and the withdrawn expected run still settles (audit stays honest).
    const [expectedRow] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.id, withdrawnRow[0]!.id))
    expect(expectedRow!.state).toBe('received')
    expect(expectedRow!.runId).toBe(run!.id)
    expect(expectedRow!.withdrawnAt).not.toBeNull()
  })

  it('backup GET exposes the owning device to the restoring device (approval screen data, decision 8)', async () => {
    // Device A backs up two workflows: one that will be scheduled, one that
    // never is. NOTE: backup POST is an account-level full-state replace, so
    // this test runs LAST and works on fresh clientIds.
    const post = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceA.token),
      payload: {
        workflows: [
          { clientId: 'wf-owner', name: 'Owner screen', versions: { '1': { schema: '1.0' } }, activeVersion: 1, approvals: {}, testCases: [] },
          { clientId: 'wf-plain', name: 'Never scheduled', versions: { '1': { schema: '1.0' } }, activeVersion: 1, approvals: {}, testCases: [] },
        ],
      },
    })
    expect(post.statusCode).toBe(200)

    // Nothing scheduled yet: unscheduled workflows are ABSENT — an empty
    // map, never an error.
    const empty = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(deviceB.token) })
    expect(empty.statusCode).toBe(200)
    const emptyBody = empty.json() as { scheduleOwnerByWorkflow: Record<string, unknown> }
    expect(emptyBody.scheduleOwnerByWorkflow).toEqual({})

    // A schedules wf-owner; B (the other paired device, deciding whether to
    // approve its restore) sees A as the owner.
    await sync(deviceA, [scheduleItem('wf-owner', 'Owner screen', daily)])
    const fromB = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(deviceB.token) })
    expect(fromB.statusCode).toBe(200)
    const bBody = fromB.json() as {
      workflows: Array<Record<string, unknown>>
      scheduleOwnerByWorkflow: Record<string, { deviceId: string; deviceName: string }>
    }
    expect(bBody.scheduleOwnerByWorkflow).toEqual({
      'wf-owner': { deviceId: deviceA.deviceId, deviceName: 'Browser extension' },
    })
    expect(bBody.scheduleOwnerByWorkflow['wf-plain']).toBeUndefined()
    // The workflows items keep the exact POSTable shape — the owner rides
    // only in the sibling map, keyed by the same clientIds. (ratings is the
    // add-ratings-and-autonomy additive field, [] for legacy rows; autonomy
    // is ABSENT when the workflow never reported a level.)
    const item = bBody.workflows.find((w) => w.clientId === 'wf-owner')!
    expect(Object.keys(item).sort()).toEqual(['activeVersion', 'approvals', 'clientId', 'name', 'ratings', 'testCases', 'versions'])

    // B approves on its device: the ownership move updates the map for BOTH
    // devices' GETs.
    await sync(deviceB, [scheduleItem('wf-owner', 'Owner screen', daily)])
    for (const device of [deviceA, deviceB]) {
      const res = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(device.token) })
      const body = res.json() as { scheduleOwnerByWorkflow: Record<string, { deviceId: string; deviceName: string }> }
      expect(body.scheduleOwnerByWorkflow['wf-owner']).toEqual({
        deviceId: deviceB.deviceId,
        deviceName: 'Browser extension',
      })
    }
  })
})
