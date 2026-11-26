import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QUEUES } from '../src/boss.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, type TestApp } from './helpers/test-app.js'


/**
 * pg-boss bootstrap (decision 12): JOBS_ENABLED starts pg-boss on the same
 * database; queues exist from day one, workers land in waves 9.7–9.9.
 */
describe.skipIf(!hasTestDatabase)('pg-boss bootstrap', () => {
  let db: TestDatabase
  let app: TestApp

  beforeAll(async () => {
    db = await createTestDatabase('jobs')
    app = await createTestApp(db, { JOBS_ENABLED: 'true' })
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('starts boss and creates every named queue; off by default', async () => {
    expect(app.jobs).not.toBeNull()
    const queues = await app.jobs!.boss.findJobs(QUEUES.email, { limit: 1 })
    expect(Array.isArray(queues)).toBe(true) // queue exists → query answers

    // Default build (no JOBS_ENABLED) must not start jobs.
    const quiet = await createTestApp(db)
    try {
      expect(quiet.jobs).toBeNull()
      expect(quiet.workers).toBeNull()
    } finally {
      await quiet.close()
    }
  })

  it('registers the four workers and schedules their crons when jobs are on', async () => {
    expect(app.workers).not.toBeNull()

    const schedules = await app.jobs!.boss.getSchedules()
    const names = schedules.map((schedule) => schedule.name)
    expect(names).toContain(QUEUES.missedRunDetection)
    expect(names).toContain(QUEUES.retention)
    // The reconciliation queue carries two schedules (reconcile + self-check).
    const reconciliationKeys = schedules
      .filter((schedule) => schedule.name === QUEUES.reconciliation)
      .map((schedule) => schedule.key)
      .sort()
    expect(reconciliationKeys).toEqual(['reconcile', 'self-check'])

    // Workers stop cleanly (idempotent shutdown path exercised in close()).
    await app.workers!.stop()
  })
})
