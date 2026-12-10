import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { asc, eq, inArray } from 'drizzle-orm'
import { occurrenceIdentity } from '@bwa/workflow-schema'
import {
  account,
  accountSettings,
  deletionLog,
  devices,
  emailLog,
  expectedRuns,
  pilotAccounts,
  pilotPayments,
  runs,
  scheduleRegistrations,
  session,
  stepLogs,
  supportLog,
  twoFactor,
  user,
  verification,
  workflows,
} from '../src/db/schema.js'
import type { PgBoss } from 'pg-boss'
import { extendExpectedRunHorizon } from '../src/sync/horizon.js'
import { runMissedRunDetection } from '../src/jobs/detector.js'
import { runReconciliation, isAccountedFor } from '../src/jobs/reconcile.js'
import { runAccountDeletion, type AccountDeletionBoss } from '../src/jobs/account-deletion.js'
import { enqueueAccountDeletion } from '../src/jobs/payloads.js'
import { QUEUES } from '../src/boss.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { cookieHeaderFrom, createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createExpectedRun } from './helpers/jobs-fixtures.js'
import { createVerifiedAccount, pairDevice, runResultEntry, workflowDoc } from './helpers/sync-fixtures.js'
import { secretFromTotpUri, totpCode } from './helpers/totp.js'

/**
 * Account data rights (add-account-data-rights): whole-account deletion
 * (task 1.3), run-history deletion semantics (task 1.4: past expected runs
 * flip to 'deleted-by-user', future ones keep monitoring, detector and
 * reconciliation stay silent), export (task 1.5: only the account's own data,
 * streamed, nothing persisted) and the re-auth gate (task 1.2: a session
 * cookie alone is never enough).
 */

const PASSWORD = 'password-123456'

/** Enrolls + activates TOTP through the REAL Better Auth surface; returns the secret and the POST-ROTATION session cookie. */
async function enableTotp(app: TestApp, sessionCookie: string): Promise<{ secret: string; sessionCookie: string }> {
  const enable = await app.app.inject({
    method: 'POST',
    url: '/api/auth/two-factor/enable',
    headers: { cookie: sessionCookie },
    payload: { password: PASSWORD, method: 'totp' },
  })
  expect(enable.statusCode).toBe(200)
  const { totpURI } = enable.json() as { totpURI: string }
  const secret = secretFromTotpUri(totpURI)
  const activate = await app.app.inject({
    method: 'POST',
    url: '/api/auth/two-factor/verify-totp',
    headers: { cookie: sessionCookie },
    payload: { code: totpCode(secret) },
  })
  expect(activate.statusCode).toBe(200)
  // Activating TOTP rotates the session (better-auth swaps the session row).
  return { secret, sessionCookie: cookieHeaderFrom(activate) || sessionCookie }
}

/** Backs up one workflow (v1) for the device — via the pinned sync route. */
async function backupWorkflow(app: TestApp, token: string, clientId: string, name: string): Promise<void> {
  const post = await app.app.inject({
    method: 'POST',
    url: '/api/v1/sync/backup',
    headers: withBearer(token),
    payload: {
      workflows: [
        {
          clientId,
          name,
          versions: { '1': workflowDoc(clientId, 1, name) },
          activeVersion: 1,
          approvals: { '1': { approvedAt: '2026-12-01T08:00:00.000Z' } },
          testCases: [{ name: 'demo', steps: [] }],
        },
      ],
    },
  })
  expect(post.statusCode).toBe(200)
}

/** Registers a daily 09:00 UTC schedule for the workflow (live registration). */
async function registerDailySchedule(app: TestApp, token: string, clientId: string, name: string): Promise<void> {
  const post = await app.app.inject({
    method: 'POST',
    url: '/api/v1/sync/schedules',
    headers: withBearer(token),
    payload: {
      schedules: [{ workflowClientId: clientId, workflowName: name, trigger: { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC', lateRunHours: 6 }, workflowVersion: 1 }],
      withdrawn: [],
    },
  })
  expect(post.statusCode).toBe(200)
}

describe.skipIf(!hasTestDatabase)('account data rights', () => {
  let db: TestDatabase
  let app: TestApp

  beforeAll(async () => {
    db = await createTestDatabase('account_data_rights')
    app = await createTestApp(db)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  // -------------------------------------------------------------------------
  // Task 1.2 — the re-auth gate
  // -------------------------------------------------------------------------

  it('export requires the password: wrong or missing proof never exports', async () => {
    const account1 = await createVerifiedAccount(app, db, 'export-auth@example.com')

    // Wrong password → 403 reauth-failed (session alone is not enough).
    const wrong = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: account1.sessionCookie },
      payload: { password: 'not-the-password' },
    })
    expect(wrong.statusCode).toBe(403)
    expect(wrong.json()).toEqual({ error: 'reauth-failed' })

    // Missing password entirely → body validation error (pinned zod shape:
    // password is required) — and still nothing exported, nothing deleted.
    const missing = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: account1.sessionCookie },
      payload: {},
    })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error).toBe('validation-error')

    // No session at all → the usual 401 unauthorized.
    const unauthed = await app.app.inject({ method: 'POST', url: '/api/v1/account/export', payload: { password: PASSWORD } })
    expect(unauthed.statusCode).toBe(401)

    const [userRow] = await db.db.select({ id: user.id }).from(user).where(eq(user.id, account1.userId))
    expect(userRow).toBeDefined() // untouched
  })

  it('export with TOTP enrolled: missing/wrong code 403, the correct code exports', async () => {
    const account1 = await createVerifiedAccount(app, db, 'export-totp@example.com')
    const { secret, sessionCookie } = await enableTotp(app, account1.sessionCookie)
    expect(secret).toBeTruthy()

    const missing = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: sessionCookie },
      payload: { password: PASSWORD },
    })
    expect(missing.statusCode).toBe(403)
    expect(missing.json()).toEqual({ error: 'reauth-failed' })

    const wrong = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: sessionCookie },
      payload: { password: PASSWORD, totpCode: '000000' },
    })
    expect(wrong.statusCode).toBe(403)

    const good = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: sessionCookie },
      payload: { password: PASSWORD, totpCode: totpCode(secret) },
    })
    expect(good.statusCode).toBe(200)
    const parsed = JSON.parse(good.body) as { about: { kind: string } }
    expect(parsed.about.kind).toBe('bwa-account-export')
  })

  // -------------------------------------------------------------------------
  // Task 1.4 — run-history deletion
  // -------------------------------------------------------------------------

  it('delete-runs: wipes runs + step logs, marks PAST expected runs deleted-by-user, keeps FUTURE ones, and detector/reconciliation stay silent', async () => {
    const account1 = await createVerifiedAccount(app, db, 'history@example.com')
    const device = await pairDevice(app, account1)

    await backupWorkflow(app, device.token, 'wf-history', 'History workflow')
    await registerDailySchedule(app, device.token, 'wf-history', 'History workflow')
    // The schedules route materializes FUTURE expected runs (from real now);
    // grab the seeded fixture ids and add two guaranteed PAST-DUE occurrences
    // on the same registration (occurrenceIdentity identities so ingest can
    // match them like any device-delivered result).
    const [seeded] = await db.db
      .select({ workflowId: workflows.id, registrationId: scheduleRegistrations.id })
      .from(scheduleRegistrations)
      .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
      .where(eq(scheduleRegistrations.deviceId, device.deviceId))
    expect(seeded).toBeDefined()
    const nowBeforeIngest = new Date()
    const pastDue = new Date(nowBeforeIngest.getTime() - 2 * 60 * 60 * 1000)
    const pastRun1 = await createExpectedRun(
      db.db,
      { accountId: account1.userId, deviceId: device.deviceId, workflowId: seeded!.workflowId, registrationId: seeded!.registrationId },
      { dueTime: pastDue, lateWindowEnd: new Date(pastDue.getTime() + 6 * 60 * 60 * 1000), identity: occurrenceIdentity('wf-history', pastDue.toISOString()) },
    )
    const pastDue2 = new Date(nowBeforeIngest.getTime() - 3 * 60 * 60 * 1000)
    const pastRun2 = await createExpectedRun(
      db.db,
      { accountId: account1.userId, deviceId: device.deviceId, workflowId: seeded!.workflowId, registrationId: seeded!.registrationId },
      { dueTime: pastDue2, lateWindowEnd: new Date(pastDue2.getTime() + 6 * 60 * 60 * 1000), identity: occurrenceIdentity('wf-history', pastDue2.toISOString()) + '#2' },
    )
    const pastRunIds = [pastRun1.id, pastRun2.id]

    const allRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, device.deviceId))
    const routeRows = allRows.length - 2 // the route's future occurrences
    expect(routeRows).toBeGreaterThan(0)

    // A real run result delivered through the pinned ingest route, matching
    // one past-due occurrence by its pinned identity.
    const target = pastRun1
    const ingest = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(device.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-history-1',
            workflowClientId: 'wf-history',
            workflowName: 'History workflow',
            status: 'succeeded',
            scheduledDueTime: target.dueTime.toISOString(),
            log: [
              {
                stepId: 's1',
                type: 'navigate',
                status: 'succeeded',
                startedAt: '2026-12-01T09:00:00.000Z',
                finishedAt: '2026-12-01T09:00:02.000Z',
                locatorMatched: null,
                checks: [{ name: 'page loaded', passed: true }],
              },
            ],
          }),
        ],
      },
    })
    expect(ingest.statusCode).toBe(200)

    // Sanity: the run + its log exist and the delivered entry settled its
    // expected run to 'received' before the history deletion.
    const seededRuns = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.deviceId, device.deviceId))
    expect(seededRuns).toHaveLength(1)
    expect((await db.db.select({ id: stepLogs.id }).from(stepLogs).where(inArray(stepLogs.runId, seededRuns.map((row) => row.id)))).length).toBe(1)
    const [targetRow] = await db.db.select({ state: expectedRuns.state }).from(expectedRuns).where(eq(expectedRuns.id, target.id))
    expect(targetRow!.state).toBe('received')

    // A seeded email_log row so we can assert delete-runs does NOT touch it.
    await db.db.insert(emailLog).values({
      accountId: account1.userId,
      recipient: account1.email,
      kind: 'run-notice',
      subject: 'Run finished',
      status: 'sent',
    })

    const receiptsBefore = await db.db.select({ id: deletionLog.id }).from(deletionLog)

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/delete-runs',
      headers: { cookie: account1.sessionCookie },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { ok: boolean; deletedRuns: number; deletedStepLogs: number }
    expect(body).toEqual({ ok: true, deletedRuns: 1, deletedStepLogs: 1 })

    // Runs + step logs GONE.
    expect(await db.db.select({ id: runs.id }).from(runs).where(eq(runs.deviceId, device.deviceId))).toHaveLength(0)
    expect(await db.db.select({ id: stepLogs.id }).from(stepLogs)).toHaveLength(0)

    // Pinned rule: PAST occurrences (all states — the received one included)
    // are 'deleted-by-user'; FUTURE ones stay 'expected'.
    const afterRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, device.deviceId))
    for (const row of afterRows) {
      if (row.dueTime.getTime() <= nowBeforeIngest.getTime()) {
        expect(row.state, `past row ${row.identity}`).toBe('deleted-by-user')
      } else {
        expect(row.state, `future row ${row.identity}`).toBe('expected')
      }
    }
    expect(afterRows.filter((row) => row.state === 'deleted-by-user').length).toBe(2)
    expect(afterRows.filter((row) => row.state === 'expected').length).toBe(routeRows)

    // Deletion receipt: kind 'runs', requestedVia 'self', honest counts,
    // exactly one new row.
    const receipts = await db.db.select().from(deletionLog).orderBy(asc(deletionLog.deletedAt))
    expect(receipts.length).toBe(receiptsBefore.length + 1)
    const receipt = receipts.at(-1)!
    expect(receipt.kind).toBe('runs')
    expect(receipt.requestedVia).toBe('self')
    expect(receipt.counts).toEqual({ runs: 1, stepLogs: 1, expectedRunsMarked: 2 })
    expect(Object.keys(receipt).sort()).toEqual(['counts', 'deletedAt', 'id', 'kind', 'requestedVia'])

    // The email log is NOT history — it stays.
    expect((await db.db.select({ id: emailLog.id }).from(emailLog).where(eq(emailLog.accountId, account1.userId))).length).toBe(1)

    // No missed-run email anywhere (mailer captured nothing of that kind).
    expect(app.mailer.sent.filter((mail) => mail.kind === 'missed-run')).toHaveLength(0)

    // Detector sweep: the deleted-by-user rows are NEVER selected (only
    // state='expected' rows are candidates, and the future ones are inside
    // their window), so nothing is detected and nothing is enqueued.
    let enqueued = 0
    const detectorBoss = { send: async () => { enqueued += 1; return 'job-id' } } as unknown as PgBoss
    const detection = await runMissedRunDetection(
      { db: db.db, boss: detectorBoss, alerts: { async alert() {} } as never, log: () => {} },
      { graceMs: 0 },
    )
    expect(detection.detected).toBe(0)
    expect(enqueued).toBe(0)

    // Reconciliation sweep (with the real horizon extender): deleted-by-user
    // rows are accounted for → no discrepancy, no alert. The horizon
    // extension only ever APPENDS new future occurrences — an erased history
    // is never resurrected.
    const alerts: Array<{ kind: string; message: string }> = []
    const reconciliation = await runReconciliation({
      db: db.db,
      alerts: { async alert(alert) { alerts.push(alert) } },
      log: () => {},
      extendHorizon: async (opts: unknown) => extendExpectedRunHorizon(opts as { db: typeof db.db }),
    })
    expect(reconciliation.flagged).toBe(0)
    expect(alerts).toHaveLength(0)
    expect(app.mailer.sent.filter((mail) => mail.kind === 'missed-run')).toHaveLength(0)
    const afterSweeps = await db.db.select().from(expectedRuns).where(eq(expectedRuns.deviceId, device.deviceId))
    for (const row of afterSweeps.filter((candidate) => pastRunIds.includes(candidate.id))) {
      expect(row.state).toBe('deleted-by-user')
    }
  })

  it('detector skips deleted-by-user rows even when their late window is long past', async () => {
    const account1 = await createVerifiedAccount(app, db, 'detector-skip@example.com')
    const device = await pairDevice(app, account1)
    await registerDailySchedule(app, device.token, 'wf-detector-skip', 'Detector skip')
    const [seeded] = await db.db
      .select({ workflowId: workflows.id, registrationId: scheduleRegistrations.id })
      .from(scheduleRegistrations)
      .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
      .where(eq(scheduleRegistrations.deviceId, device.deviceId))
    expect(seeded).toBeDefined()
    const past = new Date(Date.now() - 8 * 60 * 60 * 1000)
    const fixture = await createExpectedRun(
      db.db,
      { accountId: account1.userId, deviceId: device.deviceId, workflowId: seeded!.workflowId, registrationId: seeded!.registrationId },
      { dueTime: past, lateWindowEnd: new Date(past.getTime() + 6 * 60 * 60 * 1000), state: 'deleted-by-user' },
    )
    expect(fixture.lateWindowEnd.getTime()).toBeLessThan(Date.now())

    const detection = await runMissedRunDetection(
      { db: db.db, boss: { send: async () => 'x' } as unknown as PgBoss, alerts: { async alert() {} } as never, log: () => {} },
      { graceMs: 0 },
    )
    expect(detection.detected).toBe(0)
    expect(detection.awaiting).toBe(0)
  })

  it('reconciliation accounts deleted-by-user rows (no discrepancy, no alert)', async () => {
    const account1 = await createVerifiedAccount(app, db, 'reconcile-skip@example.com')
    const device = await pairDevice(app, account1)
    await registerDailySchedule(app, device.token, 'wf-reconcile-skip', 'Reconcile skip')
    const [seeded] = await db.db
      .select({ workflowId: workflows.id, registrationId: scheduleRegistrations.id })
      .from(scheduleRegistrations)
      .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
      .where(eq(scheduleRegistrations.deviceId, device.deviceId))
    expect(seeded).toBeDefined()
    const past = new Date(Date.now() - 8 * 60 * 60 * 1000)
    const fixture = await createExpectedRun(
      db.db,
      { accountId: account1.userId, deviceId: device.deviceId, workflowId: seeded!.workflowId, registrationId: seeded!.registrationId },
      { dueTime: past, lateWindowEnd: new Date(past.getTime() + 6 * 60 * 60 * 1000), state: 'deleted-by-user' },
    )

    // The accounting rule itself.
    expect(await isAccountedFor(db.db, fixture.id, 'deleted-by-user', null)).toBe(true)

    const alerts: Array<{ kind: string; message: string }> = []
    const result = await runReconciliation({
      db: db.db,
      alerts: { async alert(alert) { alerts.push(alert) } },
      log: () => {},
    })
    expect(result.flagged).toBe(0)
    expect(alerts).toHaveLength(0)
  })

  // -------------------------------------------------------------------------
  // Task 1.5 — export
  // -------------------------------------------------------------------------

  it('export streams ONLY the account\'s own data with the pinned framing, persisting nothing', async () => {
    const account1 = await createVerifiedAccount(app, db, 'export-own@example.com')
    const account2 = await createVerifiedAccount(app, db, 'export-other@example.com')
    const device1 = await pairDevice(app, account1)
    const device2 = await pairDevice(app, account2)

    await backupWorkflow(app, device1.token, 'wf-export-1', 'Mine')
    await backupWorkflow(app, device2.token, 'wf-export-2', 'Theirs')
    await registerDailySchedule(app, device1.token, 'wf-export-1', 'Mine')

    // Free-text / personal-data tables the export must cover: an email-log
    // entry per account, and pilot records (account row, payment, support
    // note) per account.
    await db.db.insert(emailLog).values([
      {
        accountId: account1.userId,
        recipient: account1.email,
        kind: 'failure',
        subject: 'Run failed',
        status: 'sent',
        dedupeKey: 'notice:export-1',
      },
      {
        accountId: account2.userId,
        recipient: account2.email,
        kind: 'failure',
        subject: 'Their run failed',
        status: 'sent',
        dedupeKey: 'notice:export-2',
      },
    ])
    await db.db.insert(pilotAccounts).values({
      accountId: account1.userId,
      priceGroupSeen: 15,
      priceConverted: 15,
      pilotStartAt: new Date('2026-11-01T00:00:00.000Z'),
      note: 'wants weekly reports',
    })
    await db.db.insert(pilotPayments).values({
      accountId: account1.userId,
      amountDollars: 15,
      paidAt: new Date('2026-11-02T00:00:00.000Z'),
      note: 'first month',
    })
    await db.db.insert(supportLog).values({
      accountId: account1.userId,
      bucket: 'setup',
      blocks: 2,
      happenedAt: new Date('2026-11-01T00:00:00.000Z'),
      note: 'onboarding call',
    })
    await db.db.insert(pilotAccounts).values({
      accountId: account2.userId,
      priceGroupSeen: 39,
      priceConverted: 39,
      pilotStartAt: new Date('2026-11-01T00:00:00.000Z'),
      note: 'theirs',
    })

    const ingest = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(device1.token),
      payload: {
        entries: [
          runResultEntry({ runId: 'run-export-1', workflowClientId: 'wf-export-1', workflowName: 'Mine', status: 'succeeded' }),
        ],
      },
    })
    expect(ingest.statusCode).toBe(200)
    await app.app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      headers: { cookie: account1.sessionCookie },
      payload: { offlineAlertAfterDays: 7 },
    })

    // Nothing may be persisted by an export: full-table row counts before…
    const countAll = async (): Promise<number> => {
      return (await db.db.select({ id: deletionLog.id }).from(deletionLog)).length +
        (await db.db.select({ id: runs.id }).from(runs)).length +
        (await db.db.select({ id: emailLog.id }).from(emailLog)).length +
        (await db.db.select({ id: user.id }).from(user)).length
    }
    const rowsBefore = await countAll()

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: account1.sessionCookie },
      payload: { password: PASSWORD },
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('application/json')
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="bwa-export-\d{4}-\d{2}-\d{2}\.json"$/)

    const parsed = JSON.parse(res.body) as {
      about: { kind: string; generatedAt: string; schema: Record<string, string> }
      account: { id: string; email: string; name: string; createdAt: string }
      settings: { offlineAlertAfterDays: number }
      devices: Array<{ id: string; tokenHash?: string }>
      workflows: Array<{ clientId: string; versions: Array<{ version: number; envelope: { doc: unknown; testCases: unknown[] } }> }>
      emailLog: Array<{ recipient: string; kind: string; subject: string; status: string }>
      schedules: {
        registrations: Array<{ deviceId: string; workflowId: string; trigger: unknown; workflowVersion: number; withdrawnAt: string | null }>
        approvals: Array<{ deviceId: string; version: number; approvedAt: string }>
        expectedRuns: Array<{ deviceId: string; dueTime: string; state: string }>
      }
      sessions: Array<{ id: string; ipAddress: string | null; userAgent: string | null; token?: string }>
      pilot: {
        account: { accountId: string; priceGroupSeen: number; note: string } | null
        payments: Array<{ accountId: string; amountDollars: number; note: string }>
        support: Array<{ accountId: string; bucket: string; blocks: number; note: string }>
      }
      runs: Array<{ clientRunId: string; stepLogs: unknown[] }>
    }
    // …and after: not one table gained a row.
    expect(await countAll()).toBe(rowsBefore)

    expect(parsed.about.kind).toBe('bwa-account-export')
    expect(parsed.about.schema).toHaveProperty('account')
    expect(parsed.account.id).toBe(account1.userId)
    expect(parsed.account.email).toBe(account1.email)
    expect(parsed.settings).toEqual({ offlineAlertAfterDays: 7 })

    // ONLY account 1's rows: its device, workflow, run — never account 2's.
    expect(parsed.devices).toHaveLength(1)
    expect(parsed.devices[0]!.id).toBe(device1.deviceId)
    expect(parsed.devices[0]!.tokenHash).toBeUndefined() // token hashes never leave
    expect(parsed.workflows).toHaveLength(1)
    expect(parsed.workflows[0]!.clientId).toBe('wf-export-1')
    expect(parsed.workflows[0]!.versions[0]!.version).toBe(1)
    expect(parsed.workflows[0]!.versions[0]!.envelope.testCases).toEqual([{ name: 'demo', steps: [] }])
    expect(parsed.workflows.map((wf) => wf.clientId)).not.toContain('wf-export-2')
    expect(parsed.runs).toHaveLength(1)
    expect(parsed.runs[0]!.clientRunId).toBe('run-export-1')
    expect(parsed.runs[0]!.stepLogs).toHaveLength(1)

    // Email log: this account's entries (recipient addresses and what was
    // sent) — never account 2's.
    expect(parsed.emailLog).toHaveLength(1)
    expect(parsed.emailLog[0]).toMatchObject({ recipient: account1.email, kind: 'failure', subject: 'Run failed', status: 'sent' })
    expect(JSON.stringify(parsed.emailLog)).not.toContain(account2.email)

    // Schedules: device 1's live registration (trigger verbatim), its
    // materialized expected runs, and its backup-recorded approval — none of
    // device 2's (it registered nothing).
    expect(parsed.schedules.registrations).toHaveLength(1)
    expect(parsed.schedules.registrations[0]!.deviceId).toBe(device1.deviceId)
    expect(parsed.schedules.registrations[0]!.trigger).toEqual({ type: 'schedule', cron: '0 9 * * *', timezone: 'UTC', lateRunHours: 6 })
    expect(parsed.schedules.registrations[0]!.withdrawnAt).toBeNull()
    expect(parsed.schedules.expectedRuns.length).toBeGreaterThan(0)
    expect(parsed.schedules.expectedRuns.every((row) => row.deviceId === device1.deviceId)).toBe(true)
    expect(parsed.schedules.approvals).toHaveLength(1)
    expect(parsed.schedules.approvals[0]!.deviceId).toBe(device1.deviceId)
    expect(parsed.schedules.approvals[0]!.version).toBe(1)

    // Sessions: the requesting session itself — sign-in instant, IP and user
    // agent; the token column never leaves.
    expect(parsed.sessions.length).toBeGreaterThanOrEqual(1)
    for (const row of parsed.sessions) {
      expect(row.token).toBeUndefined()
      expect(typeof row.id).toBe('string')
    }

    // Pilot records: the operator-entered rows about this account, free-text
    // notes included — never account 2's.
    expect(parsed.pilot.account).toMatchObject({ accountId: account1.userId, priceGroupSeen: 15, note: 'wants weekly reports' })
    expect(parsed.pilot.payments).toHaveLength(1)
    expect(parsed.pilot.payments[0]).toMatchObject({ accountId: account1.userId, amountDollars: 15, note: 'first month' })
    expect(parsed.pilot.support).toHaveLength(1)
    expect(parsed.pilot.support[0]).toMatchObject({ accountId: account1.userId, bucket: 'setup', blocks: 2, note: 'onboarding call' })
    expect(JSON.stringify(parsed.pilot)).not.toContain(account2.userId)
  })

  it('export includes the per-version provenance map the backup stores (add-launch-metrics)', async () => {
    const account1 = await createVerifiedAccount(app, db, 'export-provenance@example.com')
    const device1 = await pairDevice(app, account1)

    // One workflow with provenance (mirrors the push the extension sends),
    // one legacy workflow without the map.
    const doc = workflowDoc('wf-export-prov', 1, 'With provenance')
    const withProvenance = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(device1.token),
      payload: {
        workflows: [
          {
            clientId: 'wf-export-prov',
            name: 'With provenance',
            versions: { '1': doc, '2': workflowDoc('wf-export-prov', 2, 'With provenance v2') },
            activeVersion: 2,
            approvals: {},
            testCases: [],
            provenance: {
              '1': { source: 'ai', route: 'paste', autoApplied: false },
              '2': { source: 'recording' },
            },
          },
          {
            clientId: 'wf-export-noprov',
            name: 'Without provenance',
            versions: { '1': workflowDoc('wf-export-noprov', 1, 'Without provenance') },
            activeVersion: 1,
            approvals: {},
            testCases: [],
          },
        ],
      },
    })
    expect(withProvenance.statusCode).toBe(200)

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: account1.sessionCookie },
      payload: { password: PASSWORD },
    })
    expect(res.statusCode).toBe(200)

    const parsed = JSON.parse(res.body) as {
      workflows: Array<{ clientId: string; provenance?: Record<string, { source: string; route?: string; autoApplied?: boolean }> }>
    }
    const withMap = parsed.workflows.find((wf) => wf.clientId === 'wf-export-prov')!
    expect(withMap.provenance).toEqual({
      '1': { source: 'ai', route: 'paste', autoApplied: false },
      '2': { source: 'recording' },
    })
    // The legacy workflow (no stored provenance) carries no map at all —
    // absent, not an empty object, mirroring the restore response.
    const withoutMap = parsed.workflows.find((wf) => wf.clientId === 'wf-export-noprov')!
    expect('provenance' in withoutMap).toBe(false)
  })

  it('export answers the defaults when the account never saved settings', async () => {
    const account1 = await createVerifiedAccount(app, db, 'export-defaults@example.com')
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: account1.sessionCookie },
      payload: { password: PASSWORD },
    })
    expect(res.statusCode).toBe(200)
    const parsed = JSON.parse(res.body) as { settings: { offlineAlertAfterDays: number }; devices: unknown[]; workflows: unknown[]; runs: unknown[] }
    expect(parsed.settings).toEqual({ offlineAlertAfterDays: 3 })
    expect(parsed.devices).toEqual([])
    expect(parsed.workflows).toEqual([])
    expect(parsed.runs).toEqual([])
  })

  // -------------------------------------------------------------------------
  // Task 1.3 — whole-account deletion
  // -------------------------------------------------------------------------

  it('delete: confirmation is checked BEFORE re-auth, and a session alone cannot delete', async () => {
    const account1 = await createVerifiedAccount(app, db, 'delete-gate@example.com')
    const device = await pairDevice(app, account1)
    await backupWorkflow(app, device.token, 'wf-gate', 'Gate')

    // Wrong confirmation + wrong password → confirmation-mismatch (400),
    // proving the order.
    const mismatch = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/delete',
      headers: { cookie: account1.sessionCookie },
      payload: { password: 'wrong', confirmation: 'delete everything' },
    })
    expect(mismatch.statusCode).toBe(400)
    expect(mismatch.json()).toEqual({ error: 'confirmation-mismatch' })

    // Right confirmation + wrong password → reauth-failed (403).
    const wrongPassword = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/delete',
      headers: { cookie: account1.sessionCookie },
      payload: { password: 'wrong', confirmation: 'delete my account' },
    })
    expect(wrongPassword.statusCode).toBe(403)
    expect(wrongPassword.json()).toEqual({ error: 'reauth-failed' })

    // Nothing was deleted, and no receipt was written (the table already
    // carries receipts from earlier tests in this file — snapshot + compare).
    const receiptsBefore = await db.db.select({ id: deletionLog.id }).from(deletionLog)
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, account1.userId))).toHaveLength(1)
    expect((await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, account1.userId))).length).toBe(1)
    expect(await db.db.select({ id: deletionLog.id }).from(deletionLog)).toHaveLength(receiptsBefore.length)
  })

  it('delete with the correct proof: 200 ok and the account is gone (pg-boss path in dev = same job function inline)', async () => {
    const account1 = await createVerifiedAccount(app, db, 'delete-ok@example.com')
    const device = await pairDevice(app, account1)
    await backupWorkflow(app, device.token, 'wf-delete-ok', 'Delete me')
    await app.app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      headers: { cookie: account1.sessionCookie },
      payload: { offlineAlertAfterDays: 5 },
    })

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/delete',
      headers: { cookie: account1.sessionCookie },
      payload: { password: PASSWORD, confirmation: 'delete my account' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })

    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ id: devices.id }).from(devices).where(eq(devices.accountId, account1.userId))).toHaveLength(0)
    const receipts = await db.db.select().from(deletionLog)
    expect(receipts.at(-1)!.kind).toBe('account')

    // The session cookie died with the user cascade.
    const after = await app.app.inject({ method: 'GET', url: '/api/v1/devices', headers: { cookie: account1.sessionCookie } })
    expect(after.statusCode).toBe(401)
  })

  it('complete deletion: every app + Better Auth table row is gone for the deleted account and only it', async () => {
    const account1 = await createVerifiedAccount(app, db, 'delete-full@example.com')
    const account2 = await createVerifiedAccount(app, db, 'delete-survivor@example.com')
    const device1 = await pairDevice(app, account1)
    const device2 = await pairDevice(app, account2)

    await backupWorkflow(app, device1.token, 'wf-full-1', 'Full one')
    await backupWorkflow(app, device2.token, 'wf-full-2', 'Survivor')
    await registerDailySchedule(app, device1.token, 'wf-full-1', 'Full one')
    await registerDailySchedule(app, device2.token, 'wf-full-2', 'Survivor')
    // The schedules route materializes expected runs for BOTH devices (from
    // real now) — every occurrence is live app data the deletion must remove.
    const expectedBefore = await db.db.select({ id: expectedRuns.id }).from(expectedRuns).where(eq(expectedRuns.deviceId, device1.deviceId))
    expect(expectedBefore.length).toBeGreaterThan(0)

    // A run + step log + approval + email + settings for account 1.
    const ingest = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(device1.token),
      payload: { entries: [runResultEntry({ runId: 'run-full-1', workflowClientId: 'wf-full-1', workflowName: 'Full one', status: 'failed-and-notified', noticeWanted: true })] },
    })
    expect(ingest.statusCode).toBe(200)
    const runRows1 = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.deviceId, device1.deviceId))
    expect(runRows1).toHaveLength(1)
    await db.db.insert(emailLog).values({
      accountId: account1.userId,
      recipient: account1.email,
      kind: 'failure',
      subject: 'Run failed',
      status: 'sent',
      dedupeKey: 'notice:seed',
    })
    await app.app.inject({
      method: 'PUT',
      url: '/api/v1/settings',
      headers: { cookie: account1.sessionCookie },
      payload: { offlineAlertAfterDays: 2 },
    })
    // A pending password-reset token: better-auth's forgetPassword stores a
    // verification row whose `value` IS the user id (identifier
    // `reset-password:<token>`) and the table has NO FK to `user` — exactly
    // the row the user cascade would leave behind.
    await db.db.insert(verification).values({
      id: 'ver-reset-account1',
      identifier: 'reset-password:sometoken',
      value: account1.userId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
    await db.db.insert(verification).values({
      id: 'ver-reset-survivor',
      identifier: 'reset-password:survivortoken',
      value: account2.userId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })

    // The receipt: the one NEW 'account' row this deletion wrote (an earlier
    // test's receipt is also in the table — the log is anonymous, so scope by
    // count, not by account), counts > 0, requestedVia 'self', and the row
    // carries NO identifier — exactly the five anonymous columns.
    const accountReceiptsBefore = (await db.db.select({ id: deletionLog.id }).from(deletionLog).where(eq(deletionLog.kind, 'account'))).length

    // The pg-boss stub captures the pinned cancellation: one pending email
    // job of the account is found and cancelled BEFORE any row dies.
    const cancelled: Array<{ queue: string; ids: string[] }> = []
    const stubBoss: AccountDeletionBoss = {
      async findJobs(name, options) {
        expect(name).toBe('email')
        expect(options?.queued).toBe(true)
        expect(options?.data).toEqual({ accountId: account1.userId })
        return [{ id: 'pending-email-1' }, { id: 'pending-email-2' }]
      },
      async cancel(name, id) {
        cancelled.push({ queue: name, ids: Array.isArray(id) ? id : [id] })
        return {}
      },
    }

    const result = await runAccountDeletion(
      { db: db.db, boss: stubBoss, cancelAtProvider: async () => {}, log: () => {} },
      { accountId: account1.userId, requestedVia: 'self' },
      { revokedTokenDays: 90 },
    )
    expect(result.userFound).toBe(true)
    expect(result.cancelledEmailJobs).toBe(2)
    expect(cancelled).toEqual([{ queue: 'email', ids: ['pending-email-1', 'pending-email-2'] }])
    expect(result.counts.workflows).toBe(1)
    expect(result.counts.devices).toBe(1)
    expect(result.counts.runs).toBe(1)
    expect(result.counts.stepLogs).toBeGreaterThan(0)
    expect(result.counts.expectedRuns).toBeGreaterThan(0)
    expect(result.counts.scheduleRegistrations).toBe(1)
    expect(result.counts.workflowVersions).toBe(1)
    expect(result.counts.deviceWorkflowApprovals).toBe(1)
    expect(result.counts.emailLog).toBe(1)
    expect(result.counts.accountSettings).toBe(1)
    expect(result.counts.verifications).toBe(1)
    expect(result.counts.users).toBe(1)

    // EVERY app table: zero rows left for account 1…
    expect(await db.db.select({ id: devices.id }).from(devices).where(eq(devices.accountId, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, account1.userId))).toHaveLength(0)
    const survivingWorkflow = await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, account2.userId))
    expect(survivingWorkflow).toHaveLength(1)
    // …including the device/workflow-scoped ones (checked globally: account
    // 1's rows are the only ones this test created besides account 2's).
    expect(await db.db.select({ id: stepLogs.id }).from(stepLogs).where(inArray(stepLogs.runId, runRows1.map((row) => row.id)))).toHaveLength(0)
    expect(await db.db.select({ id: expectedRuns.id }).from(expectedRuns).where(eq(expectedRuns.deviceId, device1.deviceId))).toHaveLength(0)
    expect(await db.db.select({ id: emailLog.id }).from(emailLog).where(eq(emailLog.accountId, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ accountId: accountSettings.accountId }).from(accountSettings).where(eq(accountSettings.accountId, account1.userId))).toHaveLength(0)

    // Better Auth tables: user/session/account(password hash)/twoFactor all
    // cascaded with the user row…
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ id: session.id }).from(session).where(eq(session.userId, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ id: account.id }).from(account).where(eq(account.userId, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ id: twoFactor.id }).from(twoFactor).where(eq(twoFactor.userId, account1.userId))).toHaveLength(0)
    // …and the verification row — no FK to the user, deleted explicitly by
    // its user-id `value` — is gone too, while the survivor's stays.
    expect(await db.db.select({ id: verification.id }).from(verification).where(eq(verification.value, account1.userId))).toHaveLength(0)
    expect(await db.db.select({ id: verification.id }).from(verification).where(eq(verification.value, account2.userId))).toHaveLength(1)

    // The survivor's rows are ALL still there.
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, account2.userId))).toHaveLength(1)
    expect(await db.db.select({ id: session.id }).from(session).where(eq(session.userId, account2.userId))).toHaveLength(1)
    expect(await db.db.select({ id: account.id }).from(account).where(eq(account.userId, account2.userId))).toHaveLength(1)
    expect(await db.db.select({ id: devices.id }).from(devices).where(eq(devices.accountId, account2.userId))).toHaveLength(1)
    const survivorRuns = await db.db.select({ id: expectedRuns.id }).from(expectedRuns).where(eq(expectedRuns.deviceId, device2.deviceId))
    expect(survivorRuns.length).toBeGreaterThan(0)

    // The receipt: exactly one NEW 'account' row (scoped by count — the log
    // is anonymous), counts > 0, requestedVia 'self', and the row carries NO
    // identifier — exactly the five anonymous columns.
    const accountReceipts = await db.db.select().from(deletionLog).where(eq(deletionLog.kind, 'account')).orderBy(asc(deletionLog.deletedAt))
    expect(accountReceipts.length).toBe(accountReceiptsBefore + 1)
    const receipt = accountReceipts.at(-1)!
    expect(receipt.requestedVia).toBe('self')
    expect(Object.values(receipt.counts).every((value) => typeof value === 'number')).toBe(true)
    expect(receipt.counts.workflows).toBeGreaterThan(0)
    expect(Object.keys(receipt).sort()).toEqual(['counts', 'deletedAt', 'id', 'kind', 'requestedVia'])
  })

  it('runAccountDeletion is idempotent when the user row is already gone', async () => {
    const result = await runAccountDeletion(
      { db: db.db, boss: null, cancelAtProvider: async () => {}, log: () => {} },
      { accountId: 'no-such-user-id', requestedVia: 'operator' },
    )
    expect(result.userFound).toBe(false)
    expect(result.revokedTokens).toBe(0)
    expect(result.cancelledEmailJobs).toBe(0)
  })

  it('enqueueAccountDeletion sends into the pinned account-deletion queue with the payload', async () => {
    const sent: Array<{ name: string; data: unknown }> = []
    const jobId = await enqueueAccountDeletion(
      { send: async (name: string, data: object | null) => { sent.push({ name, data }); return 'job-1' } },
      { accountId: 'user-1', requestedVia: 'self' },
    )
    expect(jobId).toBe('job-1')
    expect(sent).toEqual([{ name: QUEUES.accountDeletion, data: { accountId: 'user-1', requestedVia: 'self' } }])
    expect(QUEUES.accountDeletion).toBe('account-deletion')
  })
})
