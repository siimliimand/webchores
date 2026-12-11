import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { deviceContactDays, runWaits, runs, stepLogs } from '../src/db/schema.js'
import { runRetention, type RetentionDeps } from '../src/jobs/retention.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createJobAccount } from './helpers/jobs-fixtures.js'

/**
 * Retention (task 9.9, privacy spec "Run logs MUST be kept 30 days"):
 * step_logs older than the window are deleted; the run ROWS STAY as the
 * history skeleton; the deletion count is reported honestly. The soak
 * instrumentation prunes WITH the run history (add-soak-evidence-report
 * task 1.2): run_waits opened before the cutoff and whole contact-day rows.
 */
describe.skipIf(!hasTestDatabase)('retention', () => {
  let db: TestDatabase
  let deps: RetentionDeps

  const NOW = new Date('2026-11-26T12:00:00.000Z')

  beforeAll(async () => {
    db = await createTestDatabase('retention')
    deps = { db: db.db, log: () => {} }
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('deletes step logs older than 30 days, keeps recent ones and the run rows, and reports the count', async () => {
    const account = await createJobAccount(db.db)
    const now = NOW.getTime()
    const day = 24 * 60 * 60 * 1000

    async function insertRun(clientRunId: string, startedAt: Date): Promise<string> {
      const [row] = await db.db
        .insert(runs)
        .values({
          deviceId: account.deviceId,
          workflowId: account.workflowId,
          clientRunId,
          status: 'succeeded',
          startedAt,
          finishedAt: startedAt,
          triggerKind: 'schedule',
          noticeWanted: false,
        })
        .returning({ id: runs.id })
      return row!.id
    }
    async function insertLog(runId: string, seq: number, startedAt: Date): Promise<string> {
      const [row] = await db.db
        .insert(stepLogs)
        .values({
          runId,
          seq,
          stepId: `step-${seq}`,
          type: 'visit',
          status: 'passed',
          startedAt,
          finishedAt: startedAt,
          checks: [{ name: 'page loaded', passed: true }],
        })
        .returning({ id: stepLogs.id })
      return row!.id
    }

    // Old run (31 days) with two old logs + recent run (1 day) with one log.
    const oldRunId = await insertRun('old-run', new Date(now - 31 * day))
    const oldLogA = await insertLog(oldRunId, 0, new Date(now - 31 * day))
    const oldLogB = await insertLog(oldRunId, 1, new Date(now - 31 * day + 1000))
    const recentRunId = await insertRun('recent-run', new Date(now - day))
    const recentLog = await insertLog(recentRunId, 0, new Date(now - day))
    // Exactly at the boundary (30 days minus 1ms → old; exactly 30 days → kept, < is strict).
    const boundaryRunId = await insertRun('boundary-run', new Date(now - 30 * day))
    const boundaryLog = await insertLog(boundaryRunId, 0, new Date(now - 30 * day))

    // Soak instrumentation prunes with the run history (add-soak-evidence-
    // report task 1.2): an old wait on the old run, a recent wait on the
    // recent one, and contact-day rows either side of the cutoff's day.
    await db.db.insert(runWaits).values([
      { runId: oldRunId, kind: 'sign-in-requested', siteOrigin: 'https://old.example', startedAt: new Date(now - 31 * day), endedAt: new Date(now - 31 * day + 5000) },
      { runId: recentRunId, kind: 'sign-in-requested', siteOrigin: 'https://recent.example', startedAt: new Date(now - day) },
    ])
    const cutoffDay = new Date(now - 30 * day).toISOString().slice(0, 10)
    const oldDay = new Date(now - 31 * day).toISOString().slice(0, 10) // strictly before the cutoff day → pruned
    const recentDay = new Date(now - day).toISOString().slice(0, 10)
    await db.db.insert(deviceContactDays).values([
      { deviceId: account.deviceId, day: oldDay, count: 10 },
      { deviceId: account.deviceId, day: cutoffDay, count: 10 }, // the cutoff day itself: < is strict → kept
      { deviceId: account.deviceId, day: recentDay, count: 96 },
    ])

    const result = await runRetention(deps, { now: new Date(now), days: 30 })

    expect(result.deletedLogs).toBe(2) // oldLogA + oldLogB; boundary log stays (< is strict)
    expect(result.cutoff.toISOString()).toBe(new Date(now - 30 * day).toISOString())
    expect(result.deletedWaits).toBe(1) // the old wait; the recent one stays
    expect(result.deletedContactDays).toBe(1) // the strictly-before row; cutoff day and recent stay

    const remainingWaits = await db.db.select({ runId: runWaits.runId }).from(runWaits)
    expect(remainingWaits.map((row) => row.runId)).toEqual([recentRunId])
    const remainingDays = await db.db.select({ day: deviceContactDays.day }).from(deviceContactDays).orderBy(deviceContactDays.day)
    expect(remainingDays.map((row) => row.day)).toEqual([cutoffDay, recentDay])

    const remainingLogIds = (await db.db.select({ id: stepLogs.id }).from(stepLogs)).map((row) => row.id)
    expect(remainingLogIds).not.toContain(oldLogA)
    expect(remainingLogIds).not.toContain(oldLogB)
    expect(remainingLogIds).toContain(recentLog)
    expect(remainingLogIds).toContain(boundaryLog)

    // The runs rows stay as the history skeleton.
    for (const runId of [oldRunId, recentRunId, boundaryRunId]) {
      const [row] = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.id, runId))
      expect(row).toBeDefined()
    }
  })

  it('reports zero deletions when nothing is old enough', async () => {
    const result = await runRetention(deps, { now: new Date(NOW), days: 30 })
    expect(result.deletedLogs).toBe(0)
  })
})
