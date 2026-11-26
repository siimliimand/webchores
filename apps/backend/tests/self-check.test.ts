import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, like } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import { startJobs, type JobsHandle } from '../src/boss.js'
import { user } from '../src/db/schema.js'
import { expectedRuns } from '../src/db/schema.js'
import { runSelfCheck, type SelfCheckDeps } from '../src/jobs/self-check.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'

/**
 * Self-check (task 9.11): runs the DETECTOR against a synthetic expected run
 * — past its window — and asserts the full detection path (state flip +
 * notice enqueue) end to end, then cleans up everything. Tests drive the
 * same exported function the cron schedules, so the production path cannot
 * rot without this suite noticing. A failing check alerts 'self-check-failed'
 * ("the monitor is broken" must be loud).
 */
describe.skipIf(!hasTestDatabase)('detector self-check', () => {
  let db: TestDatabase
  let jobs: JobsHandle

  beforeAll(async () => {
    db = await createTestDatabase('self_check')
    jobs = await startJobs(db.url, (err) => console.error(err))
  })

  afterAll(async () => {
    await jobs.close()
    await db.teardown()
  })

  function deps(alerts: SelfCheckDeps['alerts'], log: (line: string) => void = () => {}): SelfCheckDeps {
    return { db: db.db, boss: jobs.boss, alerts, log }
  }

  it('passes end-to-end: synthetic run flips + notice enqueued, everything cleaned up', async () => {
    const result = await runSelfCheck(deps({ async alert() {} }))

    expect(result.ok).toBe(true)

    // Cleanup removed the synthetic chain: no selfcheck rows anywhere.
    const leftoverUsers = await db.db.select({ id: user.id }).from(user).where(like(user.id, 'selfcheck-%'))
    expect(leftoverUsers).toHaveLength(0)
    const leftoverRuns = await db.db.select({ id: expectedRuns.id }).from(expectedRuns).where(like(expectedRuns.identity, 'selfcheck-%'))
    expect(leftoverRuns).toHaveLength(0)

    // The parked notice job was deleted again.
    const parked = await jobs.boss.findJobs('email', { data: { dedupeKey: `missed-run:${result.expectedRunId}` }, limit: 10 })
    expect(parked).toHaveLength(0)
  })

  it('is repeatable: a second daily check passes too', async () => {
    const second = await runSelfCheck(deps({ async alert() {} }))
    expect(second.ok).toBe(true)
  })

  it('alerts self-check-failed when the notice never gets enqueued (monitor broken)', async () => {
    const alerts: Array<{ kind: string; message: string }> = []
    // A boss that loses the enqueue: the detector "succeeds" but nothing lands.
    // The proxy binds every inherited method to the real boss (pg-boss uses
    // private fields) and only replaces send.
    const brokenBoss = new Proxy(jobs.boss, {
      get(target, property) {
        if (property === 'send') return async () => null
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as PgBoss

    await expect(runSelfCheck({ db: db.db, boss: brokenBoss, alerts: { async alert(a) { alerts.push(a) } }, log: () => {} })).rejects.toThrow()

    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.kind).toBe('self-check-failed')
    expect(alerts[0]!.message).toContain('silently broken')

    // Cleanup still ran.
    const leftoverUsers = await db.db.select({ id: user.id }).from(user).where(like(user.id, 'selfcheck-%'))
    expect(leftoverUsers).toHaveLength(0)
  })

  it('cleans up even when the assertion passes — no selfcheck users left behind', async () => {
    await runSelfCheck(deps({ async alert() {} }))
    const [any] = await db.db.select({ id: user.id }).from(user).where(eq(user.name, 'Detector self-check'))
    expect(any).toBeUndefined()
  })
})
