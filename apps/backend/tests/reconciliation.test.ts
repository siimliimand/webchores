import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { devices, emailLog, expectedRuns, runs } from '../src/db/schema.js'
import { missedRunDedupeKey } from '../src/jobs/payloads.js'
import { isAccountedFor, runReconciliation, STUCK_LAG_MS, type ReconcilerDeps } from '../src/jobs/reconcile.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createExpectedRun, createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * Reconciliation (task 9.7): expected runs past their window are compared
 * against received results AND sent missed-run notices.
 * - neither result nor notice → discrepancy alerted ('detector-gap')
 * - result present → no alert
 * - notice SENT → accounted for, no alert (a missed run we told the user
 *   about is not a silent failure)
 * - notice marked sent but no sent email_log row → 'notice-undelivered'
 * Awaiting-device rows count from the device's RETURN (fix defect 2, not
 * lastSeenAt): null return → silent; return older than STUCK_LAG_MS with
 * still no state → 'stuck-expected-run'. Runs still within the detector's
 * own lag (grace + STUCK_LAG_MS) are left alone; withdrawn rows are skipped.
 */
describe.skipIf(!hasTestDatabase)('reconciliation', () => {
  let db: TestDatabase
  let deps: ReconcilerDeps
  let account: JobAccount

  const NOW = new Date('2026-11-26T12:00:00.000Z')
  const GRACE_MS = 15 * 60 * 1000
  // Long past the detector's horizon: window ended 2h before now.
  const PAST_WINDOW = new Date(NOW.getTime() - 2 * 60 * 60 * 1000)
  const recentAlerts = (): Array<{ kind: string; message: string }> => alerts

  const alerts: Array<{ kind: string; message: string }> = []

  beforeAll(async () => {
    db = await createTestDatabase('reconciliation')
    deps = {
      db: db.db,
      alerts: {
        async alert(alert) {
          alerts.push(alert)
        },
      },
      log: () => {},
    }
    account = await createJobAccount(db.db)
  })

  afterAll(async () => {
    await db.teardown()
  })

  // The sweep is global (not account-scoped) by design, so each test cleans
  // its fixtures to keep the next test's counts absolute.
  afterEach(async () => {
    await db.db.delete(emailLog)
    await db.db.delete(expectedRuns)
    await db.db.delete(runs)
  })

  it('flags an expected run past its window with neither result nor sent notice as detector-gap', async () => {
    const run = await createExpectedRun(db.db, account, { lateWindowEnd: PAST_WINDOW })

    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBeGreaterThanOrEqual(1)
    const alert = recentAlerts().at(-1)!
    expect(alert.kind).toBe('detector-gap')
    expect(alert.message).toContain('neither a result nor a sent missed-run notice')
    // sanity: not accounted for
    expect(await isAccountedFor(deps.db, run.id, 'expected', null)).toBe(false)
  })

  it('does not alert when a result is present (received state)', async () => {
    const received = await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'received',
      identitySuffix: 'received',
    })
    const after = await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'received-after-notice',
      identitySuffix: 'after-notice',
    })

    alerts.length = 0
    await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(recentAlerts()).toHaveLength(0)
    expect(await isAccountedFor(deps.db, received.id, 'received', null)).toBe(true)
    expect(await isAccountedFor(deps.db, after.id, 'received-after-notice', null)).toBe(true)
  })

  it('treats a SENT missed-run notice as accounted for even without a result', async () => {
    const run = await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'missed-notice-sent',
      identitySuffix: 'sent-notice',
    })
    await db.db.insert(emailLog).values({
      accountId: account.accountId,
      recipient: `${account.accountId}@jobs.test`,
      kind: 'missed-run',
      subject: 'Workflow "Test workflow" did not run',
      status: 'sent',
      providerMessageId: 'pm-1',
      dedupeKey: missedRunDedupeKey(run.id),
    })

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
    expect(await isAccountedFor(deps.db, run.id, 'missed-notice-sent', null)).toBe(true)
  })

  it("flags 'missed-notice-sent' with NO sent email_log row as notice-undelivered", async () => {
    await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'missed-notice-sent',
      identitySuffix: 'never-materialised',
    })

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(1)
    expect(recentAlerts()).toHaveLength(1)
    expect(recentAlerts()[0]!.kind).toBe('notice-undelivered')
  })

  it('counts a failed-only notice as undelivered (spec says a SENT notice accounts for a run)', async () => {
    const run = await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'missed-notice-sent',
      identitySuffix: 'failed-notice',
    })
    await db.db.insert(emailLog).values({
      accountId: account.accountId,
      recipient: `${account.accountId}@jobs.test`,
      kind: 'missed-run',
      subject: 'Workflow "Test workflow" did not run',
      status: 'failed',
      failureReason: 'Postmark delivery failed (code 300): Invalid recipient',
      dedupeKey: missedRunDedupeKey(run.id),
    })

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(1)
    expect(recentAlerts()[0]!.kind).toBe('notice-undelivered')
  })

  it('leaves runs within the detector\u2019s own lag alone (no alert storm)', async () => {
    // Ended 5 minutes before (now - grace - STUCK_LAG): the detector has not
    // had its full lag yet — reconciliation must not flag it.
    const borderline = new Date(NOW.getTime() - GRACE_MS - STUCK_LAG_MS + 5 * 60 * 1000)
    await createExpectedRun(db.db, account, { lateWindowEnd: borderline, identitySuffix: 'borderline' })

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
  })

  it('skips withdrawn expected runs', async () => {
    await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      withdrawnAt: PAST_WINDOW,
      identitySuffix: 'withdrawn',
    })

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
  })

  it('an awaiting-device row whose device has NOT returned is NOT a discrepancy', async () => {
    // No contact since the run began awaiting it (device_returned_at null,
    // lastSeenAt before the due time): the computer is simply still off —
    // nothing to surface.
    const offline = await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'awaiting-device',
      identitySuffix: 'offline',
    })
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(offline.dueTime.getTime() - 60 * 60 * 1000) })
      .where(eq(devices.id, account.deviceId))

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
  })

  it('stays quiet while device_returned_at is null even when lastSeenAt is fresh', async () => {
    // The null guard IS the rule ("no contact since the run began awaiting
    // it"): a recent lastSeenAt without a stamped return must not trigger
    // the old lastSeenAt-based stuck logic through the side door.
    await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'awaiting-device',
      identitySuffix: 'null-return-fresh-seen',
    })
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000) })
      .where(eq(devices.id, account.deviceId))

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
  })

  it('an awaiting-device row whose device returned OVER an hour ago surfaces stuck-expected-run', async () => {
    // The device came back (return stamped more than an hour ago) but no
    // state ever arrived — a stuck delivery. lastSeenAt is back BEFORE the
    // due time (the device went off again after its brief return): the rule
    // counts from the FIRST return — it had its chance (fix defect 2).
    await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'awaiting-device',
      identitySuffix: 'stuck',
      deviceReturnedAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
    })

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(1)
    expect(recentAlerts()).toHaveLength(1)
    expect(recentAlerts()[0]!.kind).toBe('stuck-expected-run')
    expect(recentAlerts()[0]!.message).toContain('awaiting-device')
  })

  it('a device still in contact but never delivering is flagged after an hour from its return', async () => {
    // THE defect-2 case: the device is back and heartbeating right now
    // (lastSeenAt one minute old) but has not delivered since its return two
    // hours ago. The old rule stayed silent forever (lastSeenAt always
    // fresh); the return-based rule flags it.
    await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'awaiting-device',
      identitySuffix: 'heartbeating-stuck',
      deviceReturnedAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
    })
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(NOW.getTime() - 60 * 1000) })
      .where(eq(devices.id, account.deviceId))

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(1)
    expect(recentAlerts()[0]!.kind).toBe('stuck-expected-run')
  })

  it('an awaiting-device row whose device returned LESS than an hour ago stays silent', async () => {
    await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      state: 'awaiting-device',
      identitySuffix: 'fresh-return',
      deviceReturnedAt: new Date(NOW.getTime() - 10 * 60 * 1000),
    })

    alerts.length = 0
    const result = await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
  })

  it('runs the horizon extender when the seam is provided and reports it', async () => {
    let horizonCalls = 0
    const result = await runReconciliation(
      { ...deps, extendHorizon: async () => void horizonCalls++ },
      { now: NOW, graceMs: GRACE_MS },
    )
    expect(result.horizonExtended).toBe(true)
    expect(horizonCalls).toBe(1)
  })

  it('a linked run row counts as a terminal result even in a pre-receive state', async () => {
    const runRow = (
      await db.db
        .insert(runs)
        .values({
          deviceId: account.deviceId,
          workflowId: account.workflowId,
          clientRunId: `client-${randomLocal()}`,
          status: 'succeeded',
          startedAt: PAST_WINDOW,
          finishedAt: PAST_WINDOW,
          triggerKind: 'schedule',
          noticeWanted: false,
        })
        .returning({ id: runs.id })
    ).at(0)!
    const linked = await createExpectedRun(db.db, account, {
      lateWindowEnd: PAST_WINDOW,
      identitySuffix: 'linked',
    })
    await db.db.update(expectedRuns).set({ runId: runRow.id }).where(eq(expectedRuns.id, linked.id))

    alerts.length = 0
    await runReconciliation(deps, { now: NOW, graceMs: GRACE_MS })

    expect(recentAlerts()).toHaveLength(0)
  })
})

function randomLocal(): string {
  return Math.random().toString(36).slice(2, 10)
}
