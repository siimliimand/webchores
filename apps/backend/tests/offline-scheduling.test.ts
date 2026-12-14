import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { occurrenceIdentity } from '@bwa/workflow-schema'
import { QUEUES, startJobs, type JobsHandle } from '../src/boss.js'
import { accountSettings, devices, expectedRuns, runs, workflows } from '../src/db/schema.js'
import { applyIngestEntries } from '../src/ingest/apply.js'
import { runMissedRunDetection } from '../src/jobs/detector.js'
import { runOfflineAlert } from '../src/jobs/offline-alert.js'
import { processEmailJob } from '../src/jobs/email-worker.js'
import { missedRunDedupeKey } from '../src/jobs/payloads.js'
import { LogAlerts } from '../src/jobs/alerts.js'
import { ConsoleMailer } from '../src/auth/console-mailer.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, type Account } from './helpers/sync-fixtures.js'
import { createExpectedRun, createJobAccount } from './helpers/jobs-fixtures.js'

/**
 * Offline-aware scheduling end-to-end (add-offline-aware-scheduling, task
 * group 3): durable contact coverage (lastSeenAt awaited on every device
 * call), the detector's classification with the email path, the silent
 * "device returns" settle, the ONE-email-per-offline-period job (threshold
 * from the settings route), and the heartbeat's at-once scheduler-health
 * discrepancies surfaced through the SAME LogAlerts channel the app wires.
 * Explicit `now` injection everywhere — no fake timers.
 */
describe.skipIf(!hasTestDatabase)('offline-aware scheduling (integration)', () => {
  let db: TestDatabase
  let app: TestApp
  let jobs: JobsHandle
  let accountA: Account
  let deviceA: { token: string; deviceId: string }

  const NOW = new Date('2026-11-26T12:00:00.000Z')
  const DAY_MS = 24 * 60 * 60 * 1000

  const alerts = (): LogAlerts => app.alerts as LogAlerts
  beforeAll(async () => {
    db = await createTestDatabase('offline_scheduling')
    app = await createTestApp(db)
    jobs = await startJobs(db.url, (err) => console.error(err))
    accountA = await createVerifiedAccount(app, db, 'offline-alice@example.com')
    deviceA = await pairDevice(app, accountA)
  })

  afterAll(async () => {
    await jobs.close()
    await app.close()
    await db.teardown()
  })

  async function emailJobs(): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
    const found = await jobs.boss.findJobs(QUEUES.email, { limit: 100 })
    return found.map((job) => ({ id: job.id, data: job.data as Record<string, unknown> }))
  }

  // -------------------------------------------------------------------------
  // 3.1 — contact coverage is durable (authenticateDeviceToken AWAITS the write)
  // -------------------------------------------------------------------------

  it('a device-authed ingest bumps devices.lastSeenAt (awaited, deterministic)', async () => {
    const stale = new Date(NOW.getTime() - 5 * DAY_MS)
    await db.db.update(devices).set({ lastSeenAt: stale }).where(eq(devices.id, deviceA.deviceId))

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(deviceA.token),
      payload: { entries: [] },
    })
    expect(res.statusCode).toBe(200)

    const [row] = await db.db.select({ lastSeenAt: devices.lastSeenAt }).from(devices).where(eq(devices.id, deviceA.deviceId))
    expect(row!.lastSeenAt.getTime()).toBeGreaterThan(stale.getTime())
  })

  it('a backup sync also records contact (same requireDevice path)', async () => {
    const stale = new Date(NOW.getTime() - 7 * DAY_MS)
    await db.db.update(devices).set({ lastSeenAt: stale }).where(eq(devices.id, deviceA.deviceId))

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceA.token),
      payload: { workflows: [] },
    })
    expect(res.statusCode).toBe(200)

    const [row] = await db.db.select({ lastSeenAt: devices.lastSeenAt }).from(devices).where(eq(devices.id, deviceA.deviceId))
    expect(row!.lastSeenAt.getTime()).toBeGreaterThan(stale.getTime())
  })

  // -------------------------------------------------------------------------
  // 3.7.1 + 3.7.2 — the detector's classification, through to the email
  // -------------------------------------------------------------------------

  it('computer off: run held as awaiting-device, nothing enqueued, nothing sent', async () => {
    const offAccount = await createJobAccount(db.db, {
      // Last contact BEFORE the run was due — the computer was off.
      lastSeenAt: new Date(NOW.getTime() - 6 * 60 * 60 * 1000),
    })
    const run = await createExpectedRun(db.db, offAccount, {
      lateWindowEnd: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
    })

    const result = await runMissedRunDetection(
      { db: db.db, boss: jobs.boss, alerts: { async alert() {} }, log: () => {} },
      { now: NOW },
    )

    expect(result.awaiting).toBe(1)
    const [row] = await db.db.select({ state: expectedRuns.state }).from(expectedRuns).where(eq(expectedRuns.id, run.id))
    expect(row!.state).toBe('awaiting-device')
    expect((await emailJobs()).filter((job) => job.data.kind === 'missed-run')).toHaveLength(0)
    await db.db.delete(expectedRuns).where(eq(expectedRuns.id, run.id))
  })

  it('computer on: missed-run email is actually sent and the row flips to missed-notice-sent', async () => {
    const onAccount = await createJobAccount(db.db, {
      // Contact inside the window (after the due time) → missed while online.
      lastSeenAt: new Date(NOW.getTime() - 30 * 60 * 1000),
    })
    const run = await createExpectedRun(db.db, onAccount, {
      lateWindowEnd: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
    })

    const result = await runMissedRunDetection(
      { db: db.db, boss: jobs.boss, alerts: { async alert() {} }, log: () => {} },
      { now: NOW },
    )

    expect(result.expectedRunIds).toContain(run.id)
    const [row] = await db.db.select({ state: expectedRuns.state }).from(expectedRuns).where(eq(expectedRuns.id, run.id))
    expect(row!.state).toBe('missed-notice-sent')

    // Drive the exact production email path for the enqueued job.
    const mailer = new ConsoleMailer({ log: () => {} })
    const notice = (await emailJobs()).find((job) => job.data.dedupeKey === missedRunDedupeKey(run.id))
    expect(notice).toBeDefined()
    expect(await processEmailJob({ db: db.db, mailer, webOrigin: 'http://localhost:5173', alerts: { async alert() {} }, log: () => {} }, notice!.data, 0)).toBe('sent')
    expect(mailer.sent.at(-1)!.kind).toBe('missed-run')
    await jobs.boss.deleteJob(QUEUES.email, notice!.id)
    await db.db.delete(expectedRuns).where(eq(expectedRuns.id, run.id))
  })

  // -------------------------------------------------------------------------
  // 3.7.3 — device returns with expired-missed: settles silently
  // -------------------------------------------------------------------------

  it('device returns with expired-missed: awaiting run settles, no email anywhere', async () => {
    const backAccount = await createJobAccount(db.db, { lastSeenAt: new Date(NOW.getTime() - 6 * 60 * 60 * 1000) })
    const [wf] = await db.db.select({ clientId: workflows.clientId }).from(workflows).where(eq(workflows.id, backAccount.workflowId))
    // The identity must be the one ingest computes from the device's clientId.
    const dueTime = new Date(NOW.getTime() - 2 * 60 * 60 * 1000)
    const run = await createExpectedRun(db.db, backAccount, {
      lateWindowEnd: dueTime,
      dueTime,
      identity: occurrenceIdentity(wf!.clientId, dueTime.toISOString()),
    })
    await runMissedRunDetection({ db: db.db, boss: jobs.boss, alerts: { async alert() {} }, log: () => {} }, { now: NOW })
    const [held] = await db.db.select({ state: expectedRuns.state }).from(expectedRuns).where(eq(expectedRuns.id, run.id))
    expect(held!.state).toBe('awaiting-device')

    const jobsBefore = (await emailJobs()).length
    const applied = await applyIngestEntries(
      { db: db.db, boss: jobs.boss },
      { id: backAccount.deviceId, accountId: backAccount.accountId, name: 'Browser extension' },
      {
        entries: [
          runResultEntry({
            id: 'outbox-return',
            runId: 'run-return',
            workflowClientId: wf!.clientId,
            workflowName: 'Return workflow',
            status: 'expired-missed',
            startedAt: NOW.toISOString(),
            finishedAt: NOW.toISOString(),
            scheduledDueTime: dueTime.toISOString(),
            triggerKind: 'schedule',
            noticeWanted: true,
            log: [],
          }),
        ],
      },
    )
    expect(applied.accepted).toBe(1)

    const [settled] = await db.db.select({ state: expectedRuns.state }).from(expectedRuns).where(eq(expectedRuns.id, run.id))
    expect(settled!.state).toBe('received')
    // NO email appeared because of the settle (no missed-run notice, no
    // run-notice — design decision 3).
    expect((await emailJobs()).length).toBe(jobsBefore)
    const [runRow] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-return'))
    expect(runRow!.status).toBe('expired-missed')
    expect(runRow!.noticeSentAt).toBeNull()
  })

  // -------------------------------------------------------------------------
  // 3.7.4 — ONE email per offline period (threshold from the settings route)
  // -------------------------------------------------------------------------

  it('offline period: exactly one email, none on re-run, a new period emails again', async () => {
    const mailer = new ConsoleMailer({ log: () => {} })
    const workerDeps = {
      db: db.db,
      mailer,
      webOrigin: 'http://localhost:5173',
      alerts: { async alert() {} },
      log: () => {},
    }
    const jobDeps = { db: db.db, boss: jobs.boss, alerts: { async alert() {} }, log: () => {} }

    const periodAccount = await createJobAccount(db.db, {
      // Offline for 4 days: BELOW the 5-day threshold set below → no email yet.
      lastSeenAt: new Date(NOW.getTime() - 4 * DAY_MS),
    })
    // The threshold is per ACCOUNT; the fixture account is direct-seeded, so
    // its setting row is too (the route round-trip is tested separately).
    await db.db.insert(accountSettings).values({ accountId: periodAccount.accountId, offlineAlertAfterDays: 5 })
    await createExpectedRun(db.db, periodAccount, {
      lateWindowEnd: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
      state: 'awaiting-device',
    })

    const first = await runOfflineAlert(jobDeps, { now: NOW })
    expect(first.notified).toBe(0)
    expect((await emailJobs()).filter((job) => job.data.kind === 'offline-device')).toHaveLength(0)

    // Now 6 days offline — past the threshold. The claim + enqueue commit
    // together; the worker then resolves and sends the email.
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(NOW.getTime() - 6 * DAY_MS) })
      .where(eq(devices.id, periodAccount.deviceId))
    const second = await runOfflineAlert(jobDeps, { now: NOW })
    expect(second.notified).toBe(1)
    const queued = (await emailJobs()).filter((job) => job.data.kind === 'offline-device')
    expect(queued).toHaveLength(1)
    expect(await processEmailJob(workerDeps, queued[0]!.data, 0)).toBe('sent')
    expect(mailer.sent).toHaveLength(1)
    expect(mailer.sent[0]!.text).toContain('has been offline since')

    // Re-running the job in the SAME period claims nothing → no second email.
    const third = await runOfflineAlert(jobDeps, { now: NOW })
    expect(third.notified).toBe(0)
    expect((await emailJobs()).filter((job) => job.data.kind === 'offline-device')).toHaveLength(1)
    await processEmailJob(workerDeps, queued[0]!.data, 0) // dedupe would also skip
    expect(mailer.sent).toHaveLength(1)

    // The device contacts (new lastSeenAt = new period id), goes offline
    // beyond the threshold again → ONE new email for the NEW period.
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(NOW.getTime() - 8 * DAY_MS) })
      .where(eq(devices.id, periodAccount.deviceId))
    const fourth = await runOfflineAlert(jobDeps, { now: NOW })
    expect(fourth.notified).toBe(1)
    const queued2 = (await emailJobs()).filter((job) => job.data.kind === 'offline-device')
    expect(queued2).toHaveLength(2)
    expect(await processEmailJob(workerDeps, queued2[1]!.data, 0)).toBe('sent')
    expect(mailer.sent).toHaveLength(2)

    // Clean the queue so later tests count offline-device jobs absolutely.
    for (const job of await emailJobs()) {
      if (job.data.kind === 'offline-device') await jobs.boss.deleteJob(QUEUES.email, job.id)
    }
  })

  it('no awaiting runs → no offline email even far beyond the threshold', async () => {
    const quietAccount = await createJobAccount(db.db, {
      lastSeenAt: new Date(NOW.getTime() - 30 * DAY_MS),
    })
    await createExpectedRun(db.db, quietAccount, {
      lateWindowEnd: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
      state: 'received', // settled — nothing is waiting for this device
    })

    const result = await runOfflineAlert({ db: db.db, boss: jobs.boss, alerts: { async alert() {} }, log: () => {} }, { now: NOW })

    expect(result.notified).toBe(0)
    expect((await emailJobs()).filter((job) => job.data.kind === 'offline-device')).toHaveLength(0)
    await db.db.delete(expectedRuns).where(eq(expectedRuns.scheduleRegistrationId, quietAccount.registrationId))
  })

  // -------------------------------------------------------------------------
  // 3.7.5 — heartbeat: scheduler-health discrepancies surface AT ONCE
  // -------------------------------------------------------------------------

  it('heartbeat missing one registered schedule → missing-schedule-alarm immediately; full list → silent', async () => {
    // Register ONE schedule through the real sync route.
    const sync = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/schedules',
      headers: withBearer(deviceA.token),
      payload: {
        schedules: [
          { workflowClientId: 'hb-wf-1', workflowName: 'Heartbeat one', trigger: { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' }, workflowVersion: 1 },
          { workflowClientId: 'hb-wf-2', workflowName: 'Heartbeat two', trigger: { type: 'schedule', cron: '0 10 * * *', timezone: 'UTC' }, workflowVersion: 1 },
        ],
        withdrawn: [],
      },
    })
    expect(sync.statusCode).toBe(200)

    // Contact listing only ONE of the two registered schedules → the missing
    // alarm is surfaced NOW, not after a late window (device-sync spec).
    const alertsBefore = alerts().sent.length
    const partial = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/heartbeat',
      headers: withBearer(deviceA.token),
      payload: { nextDue: [{ workflowClientId: 'hb-wf-1', nextDueTime: '2026-11-27T09:00:00.000Z' }] },
    })
    // Pinned wire contract (harden-run-correctness): HTTP 200 with the
    // contact response body — withdrawnWorkflows empty here (no ownership
    // moves in this account). Additive since add-ratings-and-autonomy: the
    // reply also carries the device's pendingFlags ([] when none). Additive
    // since add-billing: plan + entitlements (enforcement off → reported
    // plan, full set).
    expect(partial.statusCode).toBe(200)
    expect(partial.json()).toEqual({
      withdrawnWorkflows: [],
      pendingFlags: [],
      plan: 'free',
      entitlements: { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true },
      // add-hosted-ai-drafting (additive): the route is off in this test app.
      hostedAiAvailable: false,
      // add-chat-connector (additive): no connector drafts for this account.
      pendingDrafts: 0,
      // add-guided-builder (additive): the trial snapshot of a fresh account.
      trial: { state: 'unused', costUsd: 0 },
    })
    const fresh = alerts().sent.slice(alertsBefore)
    expect(fresh).toHaveLength(1)
    expect(fresh[0]!.kind).toBe('missing-schedule-alarm')
    expect(fresh[0]!.message).toContain('hb-wf-2')

    // The full list → nothing surfaced.
    const beforeFull = alerts().sent.length
    const full = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/heartbeat',
      headers: withBearer(deviceA.token),
      payload: {
        nextDue: [
          { workflowClientId: 'hb-wf-1', nextDueTime: '2026-11-27T09:00:00.000Z' },
          { workflowClientId: 'hb-wf-2', nextDueTime: '2026-11-27T10:00:00.000Z' },
        ],
      },
    })
    expect(full.statusCode).toBe(200)
    expect(full.json()).toEqual({
      withdrawnWorkflows: [],
      pendingFlags: [],
      plan: 'free',
      entitlements: { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true },
      // add-hosted-ai-drafting (additive): the route is off in this test app.
      hostedAiAvailable: false,
      // add-chat-connector (additive): no connector drafts for this account.
      pendingDrafts: 0,
      // add-guided-builder (additive): the trial snapshot of a fresh account.
      trial: { state: 'unused', costUsd: 0 },
    })
    expect(alerts().sent.length).toBe(beforeFull)

    // A listed clientId with no registration → unexpected-schedule.
    const unexpected = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/heartbeat',
      headers: withBearer(deviceA.token),
      payload: { nextDue: [{ workflowClientId: 'hb-wf-ghost', nextDueTime: '2026-11-27T11:00:00.000Z' }] },
    })
    expect(unexpected.statusCode).toBe(200)
    const last = alerts().sent.at(-1)!
    expect(last.kind).toBe('unexpected-schedule')
    expect(last.message).toContain('hb-wf-ghost')

    // Heartbeat requires device auth like every sync route.
    const anon = await app.app.inject({ method: 'POST', url: '/api/v1/sync/heartbeat', payload: { nextDue: [] } })
    expect(anon.statusCode).toBe(401)
  })

  it('heartbeat `missing` list → missing-schedule-alarm per reported entry, never ALSO as absent-from-list', async () => {
    // Two fresh registrations on the same device, through the real sync route.
    const sync = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/schedules',
      headers: withBearer(deviceA.token),
      payload: {
        schedules: [
          { workflowClientId: 'mb-wf-1', workflowName: 'Missing one', trigger: { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' }, workflowVersion: 1 },
          { workflowClientId: 'mb-wf-2', workflowName: 'Missing two', trigger: { type: 'schedule', cron: '0 10 * * *', timezone: 'UTC' }, workflowVersion: 1 },
        ],
        withdrawn: [],
      },
    })
    expect(sync.statusCode).toBe(200)

    // The device reports mb-wf-1 missing (the deleted-alarm drill) while
    // still listing mb-wf-2's alarm: exactly ONE missing-schedule-alarm
    // alert — for the DEVICE'S OWN report — and never a second "absent from
    // the list" alert for the same schedule.
    const before = alerts().sent.length
    const contact = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/heartbeat',
      headers: withBearer(deviceA.token),
      payload: {
        nextDue: [{ workflowClientId: 'mb-wf-2', nextDueTime: '2026-11-27T10:00:00.000Z' }],
        missing: ['mb-wf-1'],
      },
    })
    expect(contact.statusCode).toBe(200)
    const fresh = alerts().sent.slice(before)
    expect(fresh).toHaveLength(1)
    expect(fresh[0]!.kind).toBe('missing-schedule-alarm')
    expect(fresh[0]!.message).toContain('mb-wf-1')
    expect(fresh[0]!.message).toContain('re-arms it from storage')

    // mb-wf-2 (registered, named in NEITHER list) still alerts through the
    // classic absent-from-list check.
    const beforeAbsent = alerts().sent.length
    const absentContact = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/heartbeat',
      headers: withBearer(deviceA.token),
      payload: { nextDue: [{ workflowClientId: 'mb-wf-1', nextDueTime: '2026-11-27T09:00:00.000Z' }], missing: [] },
    })
    expect(absentContact.statusCode).toBe(200)
    const freshAbsent = alerts().sent.slice(beforeAbsent)
    expect(freshAbsent).toHaveLength(1)
    expect(freshAbsent[0]!.kind).toBe('missing-schedule-alarm')
    expect(freshAbsent[0]!.message).toContain('mb-wf-2')

    // Healed (the device re-armed): everything listed again → silent.
    const healed = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/heartbeat',
      headers: withBearer(deviceA.token),
      payload: {
        nextDue: [
          { workflowClientId: 'mb-wf-1', nextDueTime: '2026-11-27T09:00:00.000Z' },
          { workflowClientId: 'mb-wf-2', nextDueTime: '2026-11-27T10:00:00.000Z' },
        ],
        missing: [],
      },
    })
    expect(healed.statusCode).toBe(200)
    expect(alerts().sent.length).toBe(beforeAbsent + 1)
  })

  // This file's app runs with BILLING_ENFORCED=false: the settings reply
  // REPORTS the plan ('free' for a plain account) but keeps every feature
  // open — the full set, same as the heartbeat reply under the same env.
  const FULL = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }

  // -------------------------------------------------------------------------
  // Settings routes (threshold source of truth for the offline job)
  // -------------------------------------------------------------------------

  it('settings: GET answers the default, PUT validates bounds and round-trips', async () => {
    const other = await createVerifiedAccount(app, db, 'offline-bob@example.com')

    const initial = await app.app.inject({ method: 'GET', url: '/api/v1/settings', headers: { cookie: other.sessionCookie } })
    expect(initial.statusCode).toBe(200)
    expect(initial.json()).toEqual({ offlineAlertAfterDays: 3, plan: 'free', entitlements: FULL })

    const saved = await app.app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      headers: { cookie: other.sessionCookie },
      payload: { offlineAlertAfterDays: 14 },
    })
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toEqual({ offlineAlertAfterDays: 14, plan: 'free', entitlements: FULL })

    const reread = await app.app.inject({ method: 'GET', url: '/api/v1/settings', headers: { cookie: other.sessionCookie } })
    expect(reread.json()).toEqual({ offlineAlertAfterDays: 14, plan: 'free', entitlements: FULL })

    // Out of bounds / wrong shape → 400.
    for (const bad of [{ offlineAlertAfterDays: 0 }, { offlineAlertAfterDays: 15 }, { offlineAlertAfterDays: 2.5 }, { offlineAlertAfterDays: '3' }, {}]) {
      const rejected = await app.app.inject({
        method: 'PUT',
        url: '/api/v1/settings',
        headers: { cookie: other.sessionCookie },
        payload: bad,
      })
      expect(rejected.statusCode).toBe(400)
    }

    // Anonymous → 401.
    const anon = await app.app.inject({ method: 'GET', url: '/api/v1/settings' })
    expect(anon.statusCode).toBe(401)
  })
})
