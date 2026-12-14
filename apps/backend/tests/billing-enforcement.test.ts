import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { resetEnvCacheForTests } from '../src/env.js'
import { noticeGateEntitlement, processEmailJob, type EmailWorkerDeps } from '../src/jobs/email-worker.js'
import { ConsoleMailer } from '../src/auth/console-mailer.js'
import { attachmentEmailDedupeKey, missedRunDedupeKey, runNoticeDedupeKey } from '../src/jobs/payloads.js'
import {
  emailLog,
  expectedRuns,
  pilotAccounts,
  runAttachments,
  runChangeLines,
  runs,
  subscriptions,
} from '../src/db/schema.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, workflowDoc, type Account } from './helpers/sync-fixtures.js'
import { createExpectedRun, createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * Billing enforcement points (add-billing task 2.5; device-sync + billing
 * specs): the heartbeat reply carries plan + entitlements; backup/restore,
 * attachments and Watch change lines answer the 402 plan-required FEATURE
 * answer (never an auth failure — the device stays paired and ingest +
 * heartbeats work for every plan); the email worker plan-gates notice kinds
 * at send time while account/security email stays free; enforcement off
 * keeps today's behaviour with the plan only REPORTED. `BILLING_ENFORCED`
 * is controlled per test through process.env + `resetEnvCacheForTests()`
 * (loadEntitlements reads getEnv() per call).
 */

const BACKUP = '/api/v1/sync/backup'
const HEARTBEAT = '/api/v1/sync/heartbeat'
const INGEST = '/api/v1/ingest'
const UPLOAD = '/api/v1/runs/attachments'

/** The full Solo/pilot set (entitlements.ts FULL_ENTITLEMENTS). */
const FULL = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
/** What an enforced free account gets — ingest and heartbeats only. */
const NONE = { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }

const LINE_A = 'Alpha ordering opened at 09:12'
const LINE_B = 'Beta invoice 42 marked paid'

/** Flips BILLING_ENFORCED for loadEntitlements (getEnv() cache dropped). */
function enforce(on: boolean): void {
  if (on) process.env.BILLING_ENFORCED = 'true'
  else delete process.env.BILLING_ENFORCED
  resetEnvCacheForTests()
}

/** A minimal valid backup body (one workflow, one version, no approvals). */
function backupBody(): { workflows: unknown[] } {
  return {
    workflows: [
      {
        clientId: 'wf-1',
        name: 'Monthly statements',
        versions: { '1': workflowDoc('wf-1', 1) },
        activeVersion: 1,
        approvals: {},
        testCases: [],
      },
    ],
  }
}

/** A succeeded watch entry carrying the changed lines (includeChanges). */
function changeLineEntry(runId: string): Record<string, unknown> {
  return {
    ...runResultEntry({ runId, noticeWanted: true, status: 'succeeded' }),
    changeCount: 2,
    changeLines: [LINE_A, LINE_B],
  }
}

/** (Re)seeds the account's subscriptions row — each test sets its own truth-table row. */
async function seedSubscription(
  db: TestDatabase,
  accountId: string,
  values: Partial<typeof subscriptions.$inferInsert> = {},
): Promise<void> {
  await db.db.delete(subscriptions).where(eq(subscriptions.accountId, accountId))
  await db.db.insert(subscriptions).values({
    accountId,
    provider: 'paddle',
    status: 'active',
    currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    priceGroup: 'solo',
    ...values,
  })
}

/** Seeds the operator-entered pilot_accounts row (the pilot plan marker). */
async function seedPilot(db: TestDatabase, accountId: string): Promise<void> {
  await db.db.insert(pilotAccounts).values({
    accountId,
    priceGroupSeen: 15,
    priceConverted: 15,
    pilotStartAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
  })
}

describe.skipIf(!hasTestDatabase)('billing enforcement on — free account, device routes', () => {
  let db: TestDatabase
  let app: TestApp
  let free: Account
  let device: { token: string; deviceId: string }
  let pilot: Account
  let pilotDevice: { token: string; deviceId: string }
  let solo: Account
  let soloDevice: { token: string; deviceId: string }

  beforeAll(async () => {
    enforce(true)
    db = await createTestDatabase('billing_enforced_app')
    app = await createTestApp(db, { BILLING_ENFORCED: 'true' })
    free = await createVerifiedAccount(app, db, 'billing-free@example.com')
    device = await pairDevice(app, free)
    solo = await createVerifiedAccount(app, db, 'billing-solo@example.com')
    soloDevice = await pairDevice(app, solo)
    pilot = await createVerifiedAccount(app, db, 'billing-pilot@example.com')
    pilotDevice = await pairDevice(app, pilot)
    await seedPilot(db, pilot.userId)
  })

  afterAll(async () => {
    enforce(false)
    await app.close()
    await db.teardown()
  })

  it('backup answers 402 plan-required naming backup (POST and restore GET)', async () => {
    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(device.token), payload: backupBody() })
    expect(post.statusCode).toBe(402)
    expect(post.json()).toMatchObject({ error: 'plan-required', entitlement: 'backup' })
    expect((post.json() as { message: string }).message).toContain('Solo')

    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(device.token) })
    expect(get.statusCode).toBe(402)
    expect(get.json()).toMatchObject({ error: 'plan-required', entitlement: 'backup' })
  })

  it('heartbeat still succeeds and carries plan free + NO entitlements (never gated, cached while offline)', async () => {
    const res = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      withdrawnWorkflows: [],
      pendingFlags: [],
      plan: 'free',
      entitlements: NONE,
      // add-hosted-ai-drafting (additive): the hosted route is off in this
      // test app (no AI_* env).
      hostedAiAvailable: false,
      // add-chat-connector (additive): no drafts for this fresh account.
      pendingDrafts: 0,
      // add-guided-builder (additive): the trial snapshot of a fresh account.
      trial: { state: 'unused', costUsd: 0 },
    })
  })

  it('run-result ingest still succeeds (the no-silent-failure record never depends on payment)', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [runResultEntry({ runId: 'free-ingest-1' })] },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ accepted: 1 })
  })

  it('schedules sync (a device contact) is not gated', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/schedules',
      headers: withBearer(device.token),
      payload: { schedules: [], withdrawn: [] },
    })
    expect(res.statusCode).toBe(200)
  })

  it('attachment upload answers 402 naming attachments', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(device.token),
      payload: { runId: 'free-attach', stepId: 's1', filename: 'x.pdf', mime: 'application/pdf', bytesBase64: Buffer.from('pdf').toString('base64') },
    })
    expect(res.statusCode).toBe(402)
    expect(res.json()).toMatchObject({ error: 'plan-required', entitlement: 'attachments' })
  })

  it('ingest carrying Watch change lines answers 402 naming watchEmails and stores nothing', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [changeLineEntry('free-lines-1')] },
    })
    expect(res.statusCode).toBe(402)
    expect(res.json()).toMatchObject({ error: 'plan-required', entitlement: 'watchEmails' })

    // Refused BEFORE any entry is applied: no run, no change-lines row.
    const stored = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'free-lines-1'))
    expect(stored).toHaveLength(0)
    expect(await db.db.select({ id: runChangeLines.id }).from(runChangeLines).where(eq(runChangeLines.accountId, free.userId))).toHaveLength(0)
  })

  it('a count-only watch result still ingests (only the change LINES are the paid delivery)', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: {
        entries: [{ ...runResultEntry({ runId: 'free-count-only', noticeWanted: true, status: 'succeeded' }), changeCount: 3 }],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ accepted: 1 })
  })

  it('verification email was sent for the free account (account/security email is never gated)', async () => {
    const verification = app.mailer.sent.find((m) => m.kind === 'email-verification' && m.to === free.email)
    expect(verification).toBeDefined()
  })

  it('solo subscription (status active): backup + restore succeed, heartbeat reports solo, upload + change lines pass', async () => {
    await seedSubscription(db, solo.userId)

    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(soloDevice.token), payload: backupBody() })
    expect(post.statusCode).toBe(200)
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(soloDevice.token) })
    expect(get.statusCode).toBe(200)
    const payload = get.json() as { workflows: Array<{ clientId: string }> }
    expect(payload.workflows.map((w) => w.clientId)).toEqual(['wf-1'])

    const contact = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(soloDevice.token), payload: { nextDue: [] } })
    expect(contact.json()).toMatchObject({ plan: 'solo', entitlements: FULL })

    // Upload passes the gate and lands (the run it names arrives by ingest first).
    const ingest = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(soloDevice.token),
      payload: { entries: [runResultEntry({ runId: 'solo-attach-run', noticeWanted: true })] },
    })
    expect(ingest.statusCode).toBe(200)
    const upload = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(soloDevice.token),
      payload: { runId: 'solo-attach-run', stepId: 's1', filename: 'x.pdf', mime: 'application/pdf', bytesBase64: Buffer.from('pdf').toString('base64') },
    })
    expect(upload.statusCode).toBe(200)
    expect(upload.json()).toEqual({ accepted: true })

    const lines = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(soloDevice.token),
      payload: { entries: [changeLineEntry('solo-lines-1')] },
    })
    expect(lines.statusCode).toBe(200)
    const stored = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'solo-lines-1'))
    expect(stored).toHaveLength(1)
  })

  it('past_due within the 7-day grace keeps solo treatment', async () => {
    await seedSubscription(db, solo.userId, { status: 'past_due', pastSince: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000) })

    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(soloDevice.token), payload: backupBody() })
    expect(post.statusCode).toBe(200)
    const contact = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(soloDevice.token), payload: { nextDue: [] } })
    expect(contact.json()).toMatchObject({ plan: 'solo', entitlements: FULL })
  })

  it('past_due beyond the 7-day grace is the free plan (gate back on)', async () => {
    await seedSubscription(db, solo.userId, { status: 'past_due', pastSince: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })

    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(soloDevice.token), payload: backupBody() })
    expect(post.statusCode).toBe(402)
    const contact = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(soloDevice.token), payload: { nextDue: [] } })
    expect(contact.json()).toMatchObject({ plan: 'free', entitlements: NONE })
  })

  it('canceled with the paid period still ahead keeps solo treatment (cancel-at-period-end)', async () => {
    await seedSubscription(db, solo.userId, {
      status: 'canceled',
      canceledAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      currentPeriodEnd: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    })

    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(soloDevice.token), payload: backupBody() })
    expect(post.statusCode).toBe(200)
  })

  it('pilot account with enforcement on: everything allowed, plan reported as pilot', async () => {
    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(pilotDevice.token), payload: backupBody() })
    expect(post.statusCode).toBe(200)
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(pilotDevice.token) })
    expect(get.statusCode).toBe(200)

    const contact = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(pilotDevice.token), payload: { nextDue: [] } })
    expect(contact.json()).toMatchObject({ plan: 'pilot', entitlements: FULL })
  })
})

describe.skipIf(!hasTestDatabase)('billing enforcement off — the pre-launch behaviour', () => {
  let db: TestDatabase
  let app: TestApp
  let free: Account
  let device: { token: string; deviceId: string }

  beforeAll(async () => {
    enforce(false)
    db = await createTestDatabase('billing_enforcement_off')
    app = await createTestApp(db)
    free = await createVerifiedAccount(app, db, 'billing-off-free@example.com')
    device = await pairDevice(app, free)
  })

  afterAll(async () => {
    enforce(false)
    await app.close()
    await db.teardown()
  })

  it('the same free account (no subscription, no pilot row) backs up fine', async () => {
    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(device.token), payload: backupBody() })
    expect(post.statusCode).toBe(200)
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(device.token) })
    expect(get.statusCode).toBe(200)
    expect((get.json() as { workflows: unknown[] }).workflows).toHaveLength(1)
  })

  it('the plan is only REPORTED: heartbeat says free but keeps the full entitlement set', async () => {
    const res = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      withdrawnWorkflows: [],
      pendingFlags: [],
      plan: 'free',
      entitlements: FULL,
      // add-hosted-ai-drafting (additive): the route is off in this test app.
      hostedAiAvailable: false,
      // add-chat-connector (additive): no drafts for this fresh account.
      pendingDrafts: 0,
      // add-guided-builder (additive): the trial snapshot of a fresh account.
      trial: { state: 'unused', costUsd: 0 },
    })
  })

  it('Watch change lines ingest for a free account (enforcement off)', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [changeLineEntry('off-lines-1')] },
    })
    expect(res.statusCode).toBe(200)
  })

  it('attachment upload for a free account (enforcement off)', async () => {
    const ingest = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [runResultEntry({ runId: 'off-attach-run' })] },
    })
    expect(ingest.statusCode).toBe(200)
    const upload = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(device.token),
      payload: { runId: 'off-attach-run', stepId: 's1', filename: 'x.pdf', mime: 'application/pdf', bytesBase64: Buffer.from('pdf').toString('base64') },
    })
    expect(upload.statusCode).toBe(200)
  })
})

describe.skipIf(!hasTestDatabase)('billing enforcement on — email worker notice gating', () => {
  let db: TestDatabase
  let free: JobAccount
  let solo: JobAccount
  let mailer: ConsoleMailer
  let deps: EmailWorkerDeps

  async function insertRun(account: JobAccount, clientRunId: string, status = 'succeeded'): Promise<string> {
    const [row] = await db.db
      .insert(runs)
      .values({
        deviceId: account.deviceId,
        workflowId: account.workflowId,
        clientRunId,
        status: status as never,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 30_000),
        triggerKind: 'schedule',
        noticeWanted: true,
      })
      .returning({ id: runs.id })
    return row!.id
  }

  beforeAll(async () => {
    enforce(true)
    db = await createTestDatabase('billing_enforced_worker')
    free = await createJobAccount(db.db)
    solo = await createJobAccount(db.db)
    await seedSubscription(db, solo.accountId)
    mailer = new ConsoleMailer({ log: () => {} })
    deps = { db: db.db, mailer, webOrigin: 'http://localhost:5173', alerts: { async alert() {} }, log: () => {} }
  })

  afterAll(async () => {
    enforce(false)
    await db.teardown()
  })

  it('free account: the run notice is NOT sent, recorded honestly as plan-gated, no noticeSentAt', async () => {
    const runId = await insertRun(free, 'gated-notice')
    const sentBefore = mailer.sent.length

    expect(
      await processEmailJob(deps, { kind: 'run-notice', accountId: free.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }, 0),
    ).toBe('skipped')

    expect(mailer.sent.length).toBe(sentBefore)
    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(row).toMatchObject({ status: 'plan-gated', kind: 'run-notice', failureReason: 'plan-gated: emailNotices' })
    const [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).toBeNull()
  })

  it('free account: the missed-run notice is plan-gated (the detector still materialised the run — only the email is gated)', async () => {
    const expected = await createExpectedRun(db.db, free, { lateWindowEnd: new Date(Date.now() - 60 * 60 * 1000) })

    expect(
      await processEmailJob(deps, { kind: 'missed-run', accountId: free.accountId, expectedRunId: expected.id, dedupeKey: missedRunDedupeKey(expected.id) }, 0),
    ).toBe('skipped')

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, missedRunDedupeKey(expected.id)))
    expect(row).toMatchObject({ status: 'plan-gated', kind: 'missed-run', failureReason: 'plan-gated: emailNotices' })
    // The expected run stays materialised (nothing was deleted).
    const [expectedRow] = await db.db.select({ id: expectedRuns.id }).from(expectedRuns).where(eq(expectedRuns.id, expected.id))
    expect(expectedRow).toBeDefined()
  })

  it('free account: the offline-device alert is plan-gated', async () => {
    const dedupeKey = `offline-device:${free.deviceId}:period-1`
    expect(
      await processEmailJob(deps, { kind: 'offline-device', accountId: free.accountId, deviceId: free.deviceId, dedupeKey }, 0),
    ).toBe('skipped')

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, dedupeKey))
    expect(row).toMatchObject({ status: 'plan-gated', kind: 'offline-device' })
  })

  it('free account: the Watch change-line notice is gated by watchEmails and the lines are NOT deleted', async () => {
    const runId = await insertRun(free, 'gated-watch')
    await db.db.insert(runChangeLines).values({
      accountId: free.accountId,
      runId,
      changeCount: 2,
      lines: [LINE_A, LINE_B],
      expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
    })

    expect(
      await processEmailJob(deps, { kind: 'run-notice', accountId: free.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }, 0),
    ).toBe('skipped')

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(row).toMatchObject({ status: 'plan-gated', failureReason: 'plan-gated: watchEmails' })
    // No send-then-delete: the lines stay for the expiry sweep (honest — we did not deliver them).
    expect(await db.db.select({ id: runChangeLines.id }).from(runChangeLines).where(eq(runChangeLines.runId, runId))).toHaveLength(1)
  })

  it('free account: the late-attachment email is gated by attachments and the file is NOT deleted', async () => {
    const runId = await insertRun(free, 'gated-attach')
    await db.db.insert(runAttachments).values({
      accountId: free.accountId,
      runId,
      stepId: 's1',
      filename: 'statement.pdf',
      mime: 'application/pdf',
      size: 3,
      bytes: Buffer.from('pdf'),
      expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
    })
    const dedupeKey = attachmentEmailDedupeKey(runId, 's1')

    expect(await processEmailJob(deps, { kind: 'attachment-email', accountId: free.accountId, runId, stepId: 's1', dedupeKey }, 0)).toBe('skipped')

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, dedupeKey))
    expect(row).toMatchObject({ status: 'plan-gated', failureReason: 'plan-gated: attachments' })
    expect(await db.db.select({ id: runAttachments.id }).from(runAttachments).where(eq(runAttachments.runId, runId))).toHaveLength(1)
  })

  it('free account: a sign-in request email still sends (account/security is never gated)', async () => {
    const dedupeKey = 'signin-email:billing-never-gated'
    const sentBefore = mailer.sent.length

    expect(
      await processEmailJob(deps, { kind: 'sign-in', accountId: free.accountId, sites: ['https://bank.example'], dedupeKey }, 0),
    ).toBe('sent')

    expect(mailer.sent.length).toBe(sentBefore + 1)
    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, dedupeKey))
    expect(row).toMatchObject({ status: 'sent', kind: 'sign-in' })
  })

  it('solo account: the notice sends normally (email_log sent + noticeSentAt)', async () => {
    const runId = await insertRun(solo, 'solo-notice')

    expect(
      await processEmailJob(deps, { kind: 'run-notice', accountId: solo.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }, 0),
    ).toBe('sent')

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(row).toMatchObject({ status: 'sent', kind: 'run-notice' })
    const [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).not.toBeNull()
  })

  it('a re-enqueued gated job dedupes on the existing plan-gated row (no double row, no send after upgrade either)', async () => {
    const runId = await insertRun(free, 'gated-dedupe')
    const payload = { kind: 'run-notice' as const, accountId: free.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }
    const sentBefore = mailer.sent.filter((m) => m.to === `${free.accountId}@jobs.test`).length

    expect(await processEmailJob(deps, payload, 0)).toBe('skipped')
    expect(await processEmailJob(deps, payload, 0)).toBe('skipped')

    expect(await db.db.select({ id: emailLog.id }).from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))).toHaveLength(1)
    expect(mailer.sent.filter((m) => m.to === `${free.accountId}@jobs.test`)).toHaveLength(sentBefore)
  })
})

/** Pure classification table — no database needed, never skipped. */
describe('noticeGateEntitlement — the kind → entitlement map', () => {
  it('pins every kind (never-gated list included)', () => {
    expect(noticeGateEntitlement({ kind: 'run-notice' }, true)).toBe('watchEmails')
    expect(noticeGateEntitlement({ kind: 'run-notice' }, false)).toBe('emailNotices')
    expect(noticeGateEntitlement({ kind: 'failure' }, false)).toBe('emailNotices')
    expect(noticeGateEntitlement({ kind: 'failure' }, true)).toBe('emailNotices') // failures never compose lines
    expect(noticeGateEntitlement({ kind: 'missed-run' }, false)).toBe('emailNotices')
    expect(noticeGateEntitlement({ kind: 'offline-device' }, false)).toBe('emailNotices')
    expect(noticeGateEntitlement({ kind: 'attachment-email' }, false)).toBe('attachments')
    expect(noticeGateEntitlement({ kind: 'sign-in' }, false)).toBeNull()
    expect(noticeGateEntitlement({ kind: 'grouped-sign-in' }, false)).toBeNull()
  })
})
