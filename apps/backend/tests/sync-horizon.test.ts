import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import { MS_PER_HOUR, computeOccurrences, occurrenceIdentity, type ScheduleTrigger } from '@bwa/workflow-schema'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { insertBareDevice, insertBareUser } from './helpers/sync-fixtures.js'
import { extendExpectedRunHorizon } from '../src/sync/horizon.js'
import { expectedRuns, scheduleRegistrations, workflows } from '../src/db/schema.js'

/**
 * `extendExpectedRunHorizon` unit tests (task 9.5, the seam the jobs wave's
 * reconciliation sweep calls with `{ db, now }`). Expectations are honest to
 * what `computeOccurrences`/`nextOccurrence` guarantee: the horizon stores
 * exactly the shared code's instants — including the DST rules (fall-back
 * keeps the FIRST instant, spring-forward gap runs at the post-gap wall
 * clock) — with `lateWindowEnd` from the trigger's window.
 */

const berlinMonthly: ScheduleTrigger = {
  type: 'schedule',
  cron: '0 9 1 * *',
  timezone: 'Europe/Berlin',
  lateRunDays: 2,
}

const berlinDaily: ScheduleTrigger = {
  type: 'schedule',
  cron: '30 2 * * *',
  timezone: 'Europe/Berlin',
}

interface Seed {
  accountId: string
  deviceId: string
  workflowId: string
  registrationId: string
}

async function seedRegistration(db: TestDatabase, email: string, clientId: string, trigger: unknown, opts: { withdrawnAt?: Date } = {}): Promise<Seed> {
  const accountId = await insertBareUser(db, email)
  const deviceId = await insertBareDevice(db, accountId)
  const [workflow] = await db.db
    .insert(workflows)
    .values({ accountId, clientId, name: `wf ${clientId}` })
    .returning({ id: workflows.id })
  const [registration] = await db.db
    .insert(scheduleRegistrations)
    .values({
      deviceId,
      workflowId: workflow!.id,
      trigger,
      workflowVersion: 1,
      ...(opts.withdrawnAt ? { withdrawnAt: opts.withdrawnAt } : {}),
    })
    .returning({ id: scheduleRegistrations.id })
  return { accountId, deviceId, workflowId: workflow!.id, registrationId: registration!.id }
}

describe.skipIf(!hasTestDatabase)('extendExpectedRunHorizon', () => {
  let db: TestDatabase

  beforeAll(async () => {
    db = await createTestDatabase('sync_horizon')
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('expands a monthly trigger into exactly the shared code’s instants (timezone + late window)', async () => {
    const seed = await seedRegistration(db, 'horizon-monthly@example.com', 'wf-monthly', berlinMonthly)
    const now = new Date('2026-11-25T12:00:00.000Z')

    const result = await extendExpectedRunHorizon({ db: db.db, deviceId: seed.deviceId, now })
    // Nov 25 → Dec 2 covers exactly one monthly occurrence: Dec 1, 09:00
    // Berlin = 08:00Z (CET, UTC+1 — the wall clock is constant, the instant
    // is not).
    expect(result.scanned).toBe(1)
    expect(result.inserted).toBe(1)
    const rows = await db.db.select().from(expectedRuns).orderBy(asc(expectedRuns.dueTime))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.dueTime.toISOString()).toBe('2026-12-01T08:00:00.000Z')
    expect(rows[0]!.identity).toBe(occurrenceIdentity('wf-monthly', '2026-12-01T08:00:00.000Z'))
    expect(rows[0]!.lateWindowEnd.toISOString()).toBe('2026-12-03T08:00:00.000Z') // + lateRunDays: 2
    expect(rows[0]!.state).toBe('expected')
    expect(rows[0]!.runId).toBeNull()
    expect(rows[0]!.withdrawnAt).toBeNull()
  })

  it('keeps the DST fall-back rule through the horizon: the repeated local hour runs ONCE at the first instant', async () => {
    const seed = await seedRegistration(db, 'horizon-fall@example.com', 'wf-fall', berlinDaily)
    // Window spanning the 2026-10-25 fall-back in Europe/Berlin (03:00 CEST
    // → 02:00 CET): 02:30 local exists twice, the shared code keeps the
    // FIRST instant (00:30Z, CEST) and the next day is 01:30Z (CET).
    await extendExpectedRunHorizon({
      db: db.db,
      deviceId: seed.deviceId,
      now: new Date('2026-10-24T00:00:00.000Z'),
      horizonDays: 3,
    })
    const rows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId)).orderBy(asc(expectedRuns.dueTime))
    expect(rows.map((row) => row.dueTime.toISOString())).toEqual([
      '2026-10-24T00:30:00.000Z',
      '2026-10-25T00:30:00.000Z', // first instant of the repeated hour — not 01:30Z
      '2026-10-26T01:30:00.000Z',
    ])
    // And they are byte-identical to what computeOccurrences returns.
    const expected = computeOccurrences(berlinDaily, 'wf-fall', new Date('2026-10-24T00:00:00.000Z'), new Date('2026-10-27T00:00:00.000Z'))
    expect(rows.map((row) => row.dueTime.toISOString())).toEqual(expected.map((occ) => occ.dueTimeIso))
  })

  it('keeps the spring-forward rule: a wall-clock time inside the gap runs at the post-gap instant', async () => {
    const seed = await seedRegistration(db, 'horizon-spring@example.com', 'wf-spring', berlinDaily)
    // 2026-03-29: 02:30 local does not exist; the shared code runs it at the
    // instant the wall clock reaches the same position after the gap
    // (01:30Z = local 03:30 CEST).
    await extendExpectedRunHorizon({
      db: db.db,
      deviceId: seed.deviceId,
      now: new Date('2026-03-28T00:00:00.000Z'),
      horizonDays: 3,
    })
    const rows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId)).orderBy(asc(expectedRuns.dueTime))
    expect(rows.map((row) => row.dueTime.toISOString())).toEqual([
      '2026-03-28T01:30:00.000Z',
      '2026-03-29T01:30:00.000Z', // local 03:30 — one occurrence for the day
      '2026-03-30T00:30:00.000Z',
    ])
  })

  it('is idempotent and append-only across calls (the reconciliation sweep runs it hourly)', async () => {
    const seed = await seedRegistration(db, 'horizon-idem@example.com', 'wf-idem', berlinDaily)
    const first = await extendExpectedRunHorizon({ db: db.db, deviceId: seed.deviceId, now: new Date('2026-06-01T00:00:00.000Z') })
    expect(first.inserted).toBeGreaterThan(0)
    const rowsAfterFirst = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId))

    // Same window again: nothing inserted, nothing changed.
    const second = await extendExpectedRunHorizon({ db: db.db, deviceId: seed.deviceId, now: new Date('2026-06-01T00:00:00.000Z') })
    expect(second.inserted).toBe(0)
    const rowsAfterSecond = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId))
    expect(rowsAfterSecond).toEqual(rowsAfterFirst)

    // Later watermark (hours ahead): appends only NEW instants.
    const third = await extendExpectedRunHorizon({ db: db.db, deviceId: seed.deviceId, now: new Date('2026-06-02T00:00:00.000Z') })
    const rowsAfterThird = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId))
    expect(rowsAfterThird.length).toBeGreaterThan(rowsAfterSecond.length)
    expect(third.inserted).toBe(rowsAfterThird.length - rowsAfterSecond.length)
    const identities = rowsAfterThird.map((row) => row.identity)
    expect(new Set(identities).size).toBe(identities.length)
  })

  it('stops at the per-registration occurrence cap, whichever bound hits first', async () => {
    const seed = await seedRegistration(db, 'horizon-cap@example.com', 'wf-cap', { type: 'schedule', cron: '* * * * *', timezone: 'UTC' })
    const result = await extendExpectedRunHorizon({
      db: db.db,
      deviceId: seed.deviceId,
      now: new Date('2026-06-01T00:00:00.000Z'),
      horizonDays: 7,
      maxOccurrencesPerRegistration: 5,
    })
    expect(result.inserted).toBe(5) // cap, not the 10 080 the horizon would allow
    const rows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId)).orderBy(asc(expectedRuns.dueTime))
    expect(rows[0]!.dueTime.toISOString()).toBe('2026-06-01T00:00:00.000Z')
    expect(rows[4]!.dueTime.toISOString()).toBe('2026-06-01T00:04:00.000Z')
    // A follow-up call with the same cap appends the NEXT occurrences: the
    // watermark re-derives the last stored instant (dropped by the identity
    // conflict) and fills the remaining cap with new ones.
    const followUp = await extendExpectedRunHorizon({
      db: db.db,
      deviceId: seed.deviceId,
      now: new Date('2026-06-01T00:00:00.000Z'),
      horizonDays: 7,
      maxOccurrencesPerRegistration: 5,
    })
    expect(followUp.inserted).toBe(4)
    const allRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId)).orderBy(asc(expectedRuns.dueTime))
    expect(allRows[8]!.dueTime.toISOString()).toBe('2026-06-01T00:08:00.000Z')
  })

  it('skips withdrawn registrations and invalid stored triggers, and honors the deviceId scope', async () => {
    const withdrawn = await seedRegistration(db, 'horizon-w@example.com', 'wf-w', berlinDaily, {
      withdrawnAt: new Date('2026-06-01T00:00:00.000Z'),
    })
    const invalid = await seedRegistration(db, 'horizon-bad@example.com', 'wf-bad', { type: 'schedule', cron: 'garbage', timezone: 'Europe/Berlin' })
    const live = await seedRegistration(db, 'horizon-live@example.com', 'wf-live', berlinMonthly)

    // Global call (the sweep's shape): the withdrawn registration is not
    // scanned, the invalid trigger is skipped and counted, the live one is
    // expanded.
    const result = await extendExpectedRunHorizon({ db: db.db, now: new Date('2026-11-25T12:00:00.000Z') })
    expect(result.skippedInvalidTrigger).toBe(1)
    const withdrawnRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, withdrawn.deviceId))
    expect(withdrawnRows).toHaveLength(0)
    const invalidRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, invalid.deviceId))
    expect(invalidRows).toHaveLength(0)
    const liveRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, live.deviceId))
    expect(liveRows.map((row) => row.dueTime.toISOString())).toEqual(['2026-12-01T08:00:00.000Z'])

    // deviceId scope: only the named device's registrations are touched.
    const scoped = await extendExpectedRunHorizon({ db: db.db, deviceId: live.deviceId, now: new Date('2026-11-25T12:00:00.000Z') })
    expect(scoped.scanned).toBe(1)
    expect(scoped.inserted).toBe(0) // already expanded above
    expect(scoped.skippedInvalidTrigger).toBe(0)
  })

  it('collapses the late window of a custom lateRunHours trigger onto the stored rows', async () => {
    const trigger: ScheduleTrigger = { type: 'schedule', cron: '0 22 * * *', timezone: 'UTC', lateRunHours: 3 }
    const seed = await seedRegistration(db, 'horizon-late@example.com', 'wf-late', trigger)
    await extendExpectedRunHorizon({ db: db.db, deviceId: seed.deviceId, now: new Date('2026-06-01T00:00:00.000Z') })
    const rows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, seed.deviceId)).orderBy(asc(expectedRuns.dueTime))
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.lateWindowEnd.getTime() - row.dueTime.getTime()).toBe(3 * MS_PER_HOUR)
    }
  })
})
