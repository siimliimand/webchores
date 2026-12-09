import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { startJobs, type JobsHandle } from '../src/boss.js'
import { QUEUES } from '../src/boss.js'
import { expectedRuns } from '../src/db/schema.js'
import { missedRunDedupeKey } from '../src/jobs/payloads.js'
import { runMissedRunDetection, type DetectorDeps } from '../src/jobs/detector.js'
import { LogAlerts } from '../src/jobs/alerts.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createExpectedRun, createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * Missed-run detection (task 9.7 + design decisions 2–3 of
 * add-offline-aware-scheduling): expected runs past their late window plus
 * grace are CLASSIFIED by the device's server-recorded lastSeenAt —
 * seen after the due time → 'missed-notice-sent' + notice enqueued (one
 * transaction); not seen since before the due time → 'awaiting-device', no
 * email. The comparison is strictly-after: a lastSeenAt exactly at the due
 * instant counts as not seen. Received states are ingest's — never touched.
 * Withdrawn registrations' expected runs are skipped. The grace boundary is
 * exact.
 */
describe.skipIf(!hasTestDatabase)('missed-run detector', () => {
  let db: TestDatabase
  let jobs: JobsHandle
  let deps: DetectorDeps
  let account: JobAccount

  // Fixed clock: everything is computed against this instant.
  const NOW = new Date('2026-11-26T12:00:00.000Z')
  const GRACE_MS = 15 * 60 * 1000
  const cutoff = new Date(NOW.getTime() - GRACE_MS) // late windows before this are detectable

  const alertsSent: Array<{ kind: string; message: string }> = []
  const capturingAlerts = {
    async alert(alert: { kind: string; message: string }) {
      alertsSent.push(alert)
    },
  }

  async function stateOf(id: string): Promise<string | undefined> {
    const [row] = await db.db.select({ state: expectedRuns.state }).from(expectedRuns).where(eq(expectedRuns.id, id))
    return row?.state
  }

  async function enqueuedNotices(): Promise<number> {
    const all = await jobs.boss.findJobs(QUEUES.email, { limit: 100 })
    return all.filter((job) => (job.data as { kind?: string }).kind === 'missed-run').length
  }

  beforeAll(async () => {
    db = await createTestDatabase('missed_run_detector')
    jobs = await startJobs(db.url, (err) => console.error(err))
    deps = { db: db.db, boss: jobs.boss, alerts: capturingAlerts as never, log: () => {} }
    account = await createJobAccount(db.db)
  })

  afterAll(async () => {
    await jobs.close()
    await db.teardown()
  })

  it('detects an expected run past window + grace: flips state and enqueues the notice', async () => {
    const run = await createExpectedRun(db.db, account, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000), // 1 min past the cutoff
    })

    const result = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.detected).toBe(1)
    expect(result.expectedRunIds).toContain(run.id)
    expect(await stateOf(run.id)).toBe('missed-notice-sent')

    // Pinned seam: the enqueued job carries the missed-run payload + dedupeKey.
    const emailJobs = await jobs.boss.findJobs(QUEUES.email, { limit: 100 })
    const notice = emailJobs.find((job) => (job.data as Record<string, unknown>).dedupeKey === missedRunDedupeKey(run.id))
    expect(notice).toBeDefined()
    expect(notice!.data).toMatchObject({ kind: 'missed-run', accountId: account.accountId })
    await jobs.boss.deleteJob(QUEUES.email, notice!.id)
  })

  it('computer off (lastSeenAt before dueTime): flips to awaiting-device, enqueues NO email', async () => {
    // Dedicated account: its device's last contact was BEFORE the run was due
    // — the computer was off for the whole window (design decision 2).
    const offAccount = await createJobAccount(db.db, { lastSeenAt: new Date(NOW.getTime() - 6 * 60 * 60 * 1000) })
    const run = await createExpectedRun(db.db, offAccount, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000),
    })

    const before = await enqueuedNotices()
    const result = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(await stateOf(run.id)).toBe('awaiting-device')
    expect(result.detected).toBe(0)
    expect(result.awaiting).toBe(1)
    expect(await enqueuedNotices()).toBe(before) // no email job, ever, for this branch
  })

  it('computer on (lastSeenAt after dueTime): emails as before', async () => {
    // Contact INSIDE the window (after the due time) — the run should have
    // started, so its absence is a real missed run.
    const onAccount = await createJobAccount(db.db, { lastSeenAt: new Date(NOW.getTime() - 30 * 60 * 1000) })
    const run = await createExpectedRun(db.db, onAccount, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000),
    })

    const result = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(await stateOf(run.id)).toBe('missed-notice-sent')
    expect(result.expectedRunIds).toContain(run.id)
    const notice = (await jobs.boss.findJobs(QUEUES.email, { limit: 100 })).find((job) => (job.data as Record<string, unknown>).dedupeKey === missedRunDedupeKey(run.id))
    expect(notice).toBeDefined()
    await jobs.boss.deleteJob(QUEUES.email, notice!.id)
  })

  it('pins the comparison: lastSeenAt EXACTLY at dueTime is NOT seen (strictly-after emails)', async () => {
    const dueTime = new Date(cutoff.getTime() - 30 * 60 * 1000)
    const boundaryAccount = await createJobAccount(db.db, { lastSeenAt: dueTime })
    const run = await createExpectedRun(db.db, boundaryAccount, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000),
      dueTime,
    })

    await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(await stateOf(run.id)).toBe('awaiting-device')
  })

  it('computer off + withdrawn registration: skipped entirely (stays expected)', async () => {
    const withdrawnAccount = await createJobAccount(db.db, { lastSeenAt: new Date(NOW.getTime() - 6 * 60 * 60 * 1000) })
    const run = await createExpectedRun(db.db, withdrawnAccount, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000),
      withdrawnAt: new Date(cutoff.getTime() - 30 * 1000),
    })

    const result = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.expectedRunIds).not.toContain(run.id)
    expect(await stateOf(run.id)).toBe('expected')
  })

  it('never touches received or received-after-notice states (ingest owns them)', async () => {
    const received = await createExpectedRun(db.db, account, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000),
      state: 'received',
      identitySuffix: 'received',
    })
    const receivedAfterNotice = await createExpectedRun(db.db, account, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000),
      state: 'received-after-notice',
      identitySuffix: 'ran',
    })

    const result = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.expectedRunIds).not.toContain(received.id)
    expect(result.expectedRunIds).not.toContain(receivedAfterNotice.id)
    expect(await stateOf(received.id)).toBe('received')
    expect(await stateOf(receivedAfterNotice.id)).toBe('received-after-notice')
  })

  it('skips a withdrawn registration\u2019s expected runs', async () => {
    const withdrawnAccount = await createJobAccount(db.db)
    const run = await createExpectedRun(db.db, withdrawnAccount, {
      lateWindowEnd: new Date(cutoff.getTime() - 60 * 1000),
      withdrawnAt: new Date(cutoff.getTime() - 30 * 1000),
    })

    const result = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.expectedRunIds).not.toContain(run.id)
    expect(await stateOf(run.id)).toBe('expected')
  })

  it('honours the grace boundary: inside grace is not missed, past it is', async () => {
    const inside = await createExpectedRun(db.db, account, {
      // Window ended 1 minute AFTER the cutoff → still within grace.
      lateWindowEnd: new Date(cutoff.getTime() + 60 * 1000),
      identitySuffix: 'inside-grace',
    })
    const past = await createExpectedRun(db.db, account, {
      // Window ended 1 millisecond before the cutoff → missed.
      lateWindowEnd: new Date(cutoff.getTime() - 1),
      identitySuffix: 'past-grace',
    })

    const result = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.expectedRunIds).not.toContain(inside.id)
    expect(await stateOf(inside.id)).toBe('expected')
    expect(result.expectedRunIds).toContain(past.id)
    expect(await stateOf(past.id)).toBe('missed-notice-sent')
  })

  it('is idempotent: a second pass does not re-flip or re-enqueue', async () => {
    const before = await enqueuedNotices()
    const first = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })
    const second = await runMissedRunDetection(deps, { now: NOW, graceMs: GRACE_MS })

    expect(second.detected).toBe(0)
    expect(await enqueuedNotices()).toBe(before + first.detected)
  })

  it('still reports a LogAlerts alert line for enqueue failures (visibility)', async () => {
    const lines: string[] = []
    const logAlerts = new LogAlerts((line) => lines.push(line))
    const broken: DetectorDeps = {
      ...deps,
      alerts: logAlerts,
      // A boss whose send explodes → the transaction rolls back → alert.
      boss: Object.create(jobs.boss, {
        send: {
          value: async () => {
            throw new Error('boss send exploded')
          },
        },
      }) as typeof jobs.boss,
    }
    const run = await createExpectedRun(db.db, account, {
      lateWindowEnd: new Date(cutoff.getTime() - 120 * 1000),
    })

    const result = await runMissedRunDetection(broken, { now: NOW, graceMs: GRACE_MS })

    expect(result.expectedRunIds).not.toContain(run.id)
    // Transactional guarantee: the state flip rolled back with the failed enqueue.
    expect(await stateOf(run.id)).toBe('expected')
    expect(lines.some((line) => line.includes('[jobs:alert]') && line.includes('detector-gap'))).toBe(true)
  })
})
