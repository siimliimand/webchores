import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { MS_PER_HOUR, computeOccurrences, lateWindowEnd, occurrenceIdentity, type ScheduleTrigger } from '@bwa/workflow-schema'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, type Account } from './helpers/sync-fixtures.js'
import { expectedRuns, scheduleRegistrations, workflows } from '../src/db/schema.js'

/**
 * Schedule registration + expected runs (task 9.5): full-state replace per
 * device, expected runs computed with the SHARED occurrence code in the
 * trigger's timezone (identical instants to the device's alarms), withdrawal
 * (absent from payload / explicit list), revival on re-registration, and
 * account scoping (a second device's registrations never touch the first's).
 */

const SCHEDULES = '/api/v1/sync/schedules'

const berlinHourly: ScheduleTrigger = {
  type: 'schedule',
  cron: '0 9 * * *',
  timezone: 'Europe/Berlin',
  lateRunHours: 6,
}

function schedulesPayload(schedules: unknown[], withdrawn: string[] = []) {
  return { schedules, withdrawn }
}

function scheduleItem(clientId: string, name: string, trigger: unknown, version = 1) {
  return { workflowClientId: clientId, workflowName: name, trigger, workflowVersion: version }
}

describe.skipIf(!hasTestDatabase)('sync schedules + expected runs', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }
  let deviceB: { token: string; deviceId: string }

  beforeAll(async () => {
    db = await createTestDatabase('sync_schedules')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'alice@example.com')
    deviceA = await pairDevice(app, accountA)
    const accountB = await createVerifiedAccount(app, db, 'bob@example.com')
    deviceB = await pairDevice(app, accountB)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('registers schedules and materializes expected runs matching the shared occurrence code', async () => {
    const post = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: schedulesPayload([
        scheduleItem('wf-1', 'Daily statements', berlinHourly),
      ]),
    })
    expect(post.statusCode).toBe(200)
    expect(post.json()).toEqual({ ok: true, withdrawnWorkflows: [] })

    // Registration row: verbatim trigger + version + live.
    const [registration] = await db.db.select().from(scheduleRegistrations)
    expect(registration).toBeDefined()
    expect(registration!.withdrawnAt).toBeNull()
    expect(registration!.trigger).toEqual(berlinHourly)
    expect(registration!.workflowVersion).toBe(1)
    const [workflow] = await db.db.select().from(workflows).where(eq(workflows.id, registration!.workflowId))
    expect(workflow!.clientId).toBe('wf-1')

    // Expected runs: exactly the shared code's instants in [now, now+7d).
    const rows = await db.db.select().from(expectedRuns).orderBy(asc(expectedRuns.dueTime))
    const now = new Date()
    const to = new Date(now.getTime() + 7 * 24 * MS_PER_HOUR)
    const expected = computeOccurrences(berlinHourly, 'wf-1', now, to)
    expect(rows).toHaveLength(expected.length)
    for (let i = 0; i < expected.length; i++) {
      expect(rows[i]!.dueTime.toISOString()).toBe(expected[i]!.dueTimeIso)
      expect(rows[i]!.identity).toBe(occurrenceIdentity('wf-1', expected[i]!.dueTimeIso))
      expect(rows[i]!.lateWindowEnd.toISOString()).toBe(lateWindowEnd(expected[i]!, berlinHourly).toISOString())
      expect(rows[i]!.state).toBe('expected')
      expect(rows[i]!.deviceId).toBe(deviceA.deviceId)
      expect(rows[i]!.withdrawnAt).toBeNull()
    }
    // Time zone honesty: every due instant is 09:00 Berlin wall clock (its
    // UTC instant shifts with DST — that is the point of the shared code).
    for (const row of rows) {
      const wallClock = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(row!.dueTime)
      expect(wallClock).toBe('09:00')
    }
  })

  it('withdraws registrations absent from the payload (and their open expected runs)', async () => {
    // Device A now has wf-1 + wf-2; second sync only carries wf-1.
    const post2 = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: schedulesPayload([
        scheduleItem('wf-1', 'Daily statements', berlinHourly),
        scheduleItem('wf-2', 'Weekly digest', { type: 'schedule', cron: '0 8 * * 1', timezone: 'UTC', lateRunDays: 1 }),
      ]),
    })
    expect(post2.statusCode).toBe(200)

    const post3 = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: schedulesPayload([scheduleItem('wf-1', 'Daily statements', berlinHourly, 2)]),
    })
    expect(post3.statusCode).toBe(200)

    const registrations = await db.db.select().from(scheduleRegistrations)
    const liveWf1 = registrations.find((r) => r.withdrawnAt === null)
    expect(liveWf1).toBeDefined()
    const withdrawn = registrations.filter((r) => r.withdrawnAt !== null)
    expect(withdrawn).toHaveLength(1) // wf-2's registration
    const [wf2Workflow] = await db.db.select().from(workflows).where(eq(workflows.id, withdrawn[0]!.workflowId))
    expect(wf2Workflow!.clientId).toBe('wf-2')
    // Version update also landed on the live registration.
    expect(liveWf1!.workflowVersion).toBe(2)

    // wf-2's still-open expected runs are withdrawn; wf-1's are untouched.
    const wf2Rows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.workflowId, withdrawn[0]!.workflowId))
    expect(wf2Rows.length).toBeGreaterThan(0)
    expect(wf2Rows.every((row) => row.withdrawnAt !== null)).toBe(true)
    const wf1Rows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.workflowId, liveWf1!.workflowId))
    expect(wf1Rows.every((row) => row.withdrawnAt === null)).toBe(true)
    // A disabled/deleted workflow simply stops being sent → no new expected
    // runs: withdrawal covers it (this is the "disabled workflow" case).
  })

  it('honors the explicit withdrawn list and re-registers (revives) afterwards', async () => {
    const withdraw = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: schedulesPayload([], ['wf-1']),
    })
    expect(withdraw.statusCode).toBe(200)
    const afterWithdraw = await db.db.select().from(scheduleRegistrations)
    expect(afterWithdraw.every((r) => r.withdrawnAt !== null)).toBe(true)
    const expectedAfterWithdraw = await db.db.select().from(expectedRuns)
    expect(expectedAfterWithdraw.filter((r) => r.state === 'expected').every((r) => r.withdrawnAt !== null)).toBe(true)
    // Received rows (none yet in this file — but rows exist) keep audit state.
    expect(expectedAfterWithdraw.length).toBeGreaterThan(0)

    // Re-register wf-1: registration revives, still-open expected runs are
    // un-withdrawn, and the horizon appends the window again (no duplicates).
    const reRegister = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: schedulesPayload([scheduleItem('wf-1', 'Daily statements', berlinHourly, 2)]),
    })
    expect(reRegister.statusCode).toBe(200)
    const live = await db.db
      .select()
      .from(scheduleRegistrations)
      .where(
        and(
          eq(scheduleRegistrations.deviceId, deviceA.deviceId),
          isNull(scheduleRegistrations.withdrawnAt),
        ),
      )
    expect(live).toHaveLength(1)
    expect(live[0]!.withdrawnAt).toBeNull()
    const revived = await db.db.select().from(expectedRuns).where(eq(expectedRuns.scheduleRegistrationId, live[0]!.id))
    const openRows = revived.filter((row) => row.dueTime.getTime() >= Date.now())
    expect(openRows.length).toBeGreaterThan(0)
    expect(openRows.every((row) => row.withdrawnAt === null)).toBe(true)
    // Uniqueness held: one row per identity.
    const identities = new Set(openRows.map((row) => row.identity))
    expect(identities.size).toBe(openRows.length)
  })

  it('rejects an invalid trigger shape with the standard validation error (nothing stored)', async () => {
    const before = await db.db.select().from(scheduleRegistrations)
    const bad = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceA.token),
      payload: schedulesPayload([
        scheduleItem('wf-9', 'Broken', { type: 'schedule', cron: 'not-a-cron', timezone: 'Europe/Berlin' }),
      ]),
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toBe('validation-error')
    const after = await db.db.select().from(scheduleRegistrations)
    expect(after).toHaveLength(before.length)
    const [wf9] = await db.db.select().from(workflows).where(eq(workflows.clientId, 'wf-9'))
    expect(wf9).toBeUndefined()
  })

  it('scopes registrations + expected runs per device: B registering the same clientId never touches A', async () => {
    const rowsBefore = await db.db.select().from(expectedRuns)
    const t0 = new Date()
    const postB = await app.app.inject({
      method: 'POST',
      url: SCHEDULES,
      headers: withBearer(deviceB.token),
      payload: schedulesPayload([scheduleItem('wf-1', 'Daily statements', berlinHourly)]),
    })
    expect(postB.statusCode).toBe(200)
    const t1 = new Date()

    const rowsAfter = await db.db.select().from(expectedRuns)
    const aRows = rowsAfter.filter((row) => row.deviceId === deviceA.deviceId)
    const bRows = rowsAfter.filter((row) => row.deviceId === deviceB.deviceId)
    // A's rows are exactly what it had before (same identities, unmodified).
    expect(aRows.map((row) => row.identity).sort()).toEqual(
      rowsBefore.filter((row) => row.deviceId === deviceA.deviceId).map((row) => row.identity).sort(),
    )
    // B got its OWN rows (same clientId — device-scoped identity uniqueness).
    // The count is the daily schedule over B's own horizon window (the two
    // real clocks t0/t1 bound it — a day boundary may have passed in between).
    const low = computeOccurrences(berlinHourly, 'wf-1', t0, new Date(t0.getTime() + 7 * 24 * MS_PER_HOUR)).length
    const high = computeOccurrences(berlinHourly, 'wf-1', t1, new Date(t1.getTime() + 7 * 24 * MS_PER_HOUR)).length
    expect(bRows.length).toBeGreaterThanOrEqual(Math.min(low, high))
    expect(bRows.length).toBeLessThanOrEqual(Math.max(low, high))
    expect(new Set(bRows.map((row) => row.identity)).size).toBe(bRows.length)
    const registrations = await db.db.select().from(scheduleRegistrations)
    expect(registrations.filter((r) => r.deviceId === deviceB.deviceId)).toHaveLength(1)
  })

  it('requires device auth', async () => {
    const res = await app.app.inject({ method: 'POST', url: SCHEDULES, payload: schedulesPayload([]) })
    expect(res.statusCode).toBe(401)
  })
})
