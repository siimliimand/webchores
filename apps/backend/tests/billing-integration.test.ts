import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import { resetEnvCacheForTests } from '../src/env.js'
import { QUEUES } from '../src/boss.js'
import { processEmailJob, type EmailWorkerDeps } from '../src/jobs/email-worker.js'
import { runMissedRunDetection } from '../src/jobs/detector.js'
import { missedRunDedupeKey } from '../src/jobs/payloads.js'
import { ConsoleMailer } from '../src/auth/console-mailer.js'
import { emailLog, runs, scheduleRegistrations, subscriptions, workflows } from '../src/db/schema.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, workflowDoc, type Account } from './helpers/sync-fixtures.js'
import { createExpectedRun, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * add-billing task 5.1 — the integration scenarios the sibling billing files
 * do not already pin END-TO-END. Drives the real app (session sign-in +
 * device pairing fixtures, real routes, real pg-boss) for:
 *
 * 1. Cancel → access until period end, through the REAL entitlement loader:
 *    a canceled row with a future period end backs up fine; the SAME row
 *    flipped to a past period end answers 402 plan-required naming backup
 *    (billing-enforcement.test.ts pins only the still-in-grace half).
 * 2. Free account → no notice through the JOB-LEVEL pipeline: the REAL
 *    ingest route / REAL missed-run detector enqueue into real pg-boss and
 *    the email worker (processEmailJob — the exact production function)
 *    gates them; after an upgrade the next send goes out
 *    (billing-enforcement.test.ts drives processEmailJob with hand-built
 *    payloads only).
 * 3. Enforced off → the full feature set with NO subscription, one
 *    cross-cutting test: backup + restore, attachment upload, Watch change
 *    lines, notice emails — the plan only REPORTED via the heartbeat reply.
 * 4. Webhook → device propagation with NO stubs: real signed
 *    subscription.activated / subscription.canceled events (signature
 *    computed like billing-webhook.test.ts) flip the NEXT heartbeat reply
 *    between solo/full and free/none (billing-webhook.test.ts runs
 *    enforcement off deliberately, so the device-facing flip is unpinned).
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

/** Flips BILLING_ENFORCED for loadEntitlements (getEnv() cache dropped) — mirrors billing-enforcement.test.ts. */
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

/** (Re)seeds the account's subscriptions row — each test sets its own row. */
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

/** The queued jobs of the email queue, with their singletonKey (`notices.test.ts` shape). */
async function queuedEmailJobs(boss: PgBoss): Promise<Array<{ key: string | null; data: Record<string, unknown> }>> {
  const found = await boss.findJobs(QUEUES.email, {})
  return found.map((job) => ({
    key: (job as unknown as { singletonKey?: string }).singletonKey ?? null,
    data: job.data as Record<string, unknown>,
  }))
}

// ---------------------------------------------------------------------------
// 1. Cancel → access until period end (the flip through the real loader)
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDatabase)('billing integration — cancel-at-period-end grace, end to end', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }

  beforeAll(async () => {
    enforce(true)
    db = await createTestDatabase('billing_integration_grace')
    app = await createTestApp(db, { BILLING_ENFORCED: 'true' })
    account = await createVerifiedAccount(app, db, 'billing-integration-grace@example.com')
    device = await pairDevice(app, account)
  })

  afterAll(async () => {
    enforce(false)
    await app.close()
    await db.teardown()
  })

  it('a canceled row with a FUTURE period end backs up; the same row flipped to a past one answers 402 naming backup', async () => {
    // Cancel-at-period-end: the customer canceled yesterday but paid through
    // the current period — every feature stays open (and the heartbeat says solo).
    await seedSubscription(db, account.userId, {
      status: 'canceled',
      canceledAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      currentPeriodEnd: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    })

    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(device.token), payload: backupBody() })
    expect(post.statusCode).toBe(200)
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(device.token) })
    expect(get.statusCode).toBe(200)
    const contact = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(contact.json()).toMatchObject({ plan: 'solo', entitlements: FULL })

    // The period ends (no renewal — the row stays canceled): the grace is
    // gone. loadEntitlements re-reads the row per contact, so the very next
    // backup is refused — 402 is the FEATURE answer naming backup, never an
    // auth failure (the device stays paired; the next heartbeat still works).
    await db.db
      .update(subscriptions)
      .set({ currentPeriodEnd: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(subscriptions.accountId, account.userId))

    const lapsedPost = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(device.token), payload: backupBody() })
    expect(lapsedPost.statusCode).toBe(402)
    expect(lapsedPost.json()).toMatchObject({ error: 'plan-required', entitlement: 'backup' })

    const lapsedGet = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(device.token) })
    expect(lapsedGet.statusCode).toBe(402)
    expect(lapsedGet.json()).toMatchObject({ error: 'plan-required', entitlement: 'backup' })

    // The device survived the plan flip: heartbeats are never gated, and the
    // reply now reports free + no entitlements for the same pairing.
    const after = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(after.statusCode).toBe(200)
    expect(after.json()).toMatchObject({ plan: 'free', entitlements: NONE })
  })
})

// ---------------------------------------------------------------------------
// 2. Free account → no notice, JOB LEVEL: real producers → real pg-boss →
//    the email worker; upgrade → the next send goes out
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDatabase)('billing integration — free account notices, job level (real producers)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }
  let mailer: ConsoleMailer
  let deps: EmailWorkerDeps

  beforeAll(async () => {
    enforce(true)
    db = await createTestDatabase('billing_integration_jobs')
    app = await createTestApp(db, { BILLING_ENFORCED: 'true', JOBS_ENABLED: 'true' })
    // Determinism: stop the registered workers so NOTHING consumes the queue
    // behind the test's back (the clean shutdown path jobs.test.ts uses).
    // The tests then feed each REAL queued payload through processEmailJob —
    // the exact production worker function — and read its outcome.
    await app.workers!.stop()
    account = await createVerifiedAccount(app, db, 'billing-integration-jobs@example.com')
    device = await pairDevice(app, account)
    mailer = new ConsoleMailer({ log: () => {} })
    deps = { db: db.db, mailer, webOrigin: 'http://localhost:5173', alerts: { async alert() {} }, log: () => {} }
  })

  afterAll(async () => {
    enforce(false)
    await app.close()
    await db.teardown()
  })

  it('run-notice: the real ingest route enqueues into pg-boss; the worker plan-gates it — nothing sent, plan-gated row', async () => {
    const ingest = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [runResultEntry({ runId: 'int-jobs-notice-1', noticeWanted: true })] },
    })
    expect(ingest.statusCode).toBe(200)
    expect(ingest.json()).toEqual({ accepted: 1 })

    // The queued job is the REAL producer's payload: dedupeKey notice:<runId>
    // over the DB run id (the pinned seam), addressed to the account.
    const [run] = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'int-jobs-notice-1'))
    expect(run).toBeDefined()
    const dedupeKey = `notice:${run!.id}`
    const queued = (await queuedEmailJobs(app.jobs!.boss)).find((job) => job.key === dedupeKey)
    expect(queued).toBeDefined()
    expect(queued!.data).toMatchObject({ kind: 'run-notice', accountId: account.userId, runId: run!.id, dedupeKey })

    // The worker (the production function, fed the production payload) gates
    // the send: nothing reaches the mailer, and the attempt is recorded
    // honestly as plan-gated.
    expect(await processEmailJob(deps, queued!.data, 0)).toBe('skipped')
    expect(mailer.sent.filter((m) => m.to === account.email)).toHaveLength(0)

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, dedupeKey))
    expect(row).toMatchObject({ status: 'plan-gated', kind: 'run-notice', failureReason: 'plan-gated: emailNotices' })
    const [stored] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, run!.id))
    expect(stored!.noticeSentAt).toBeNull()
  })

  it('missed-run: the real detector enqueues into pg-boss; the worker plan-gates it', async () => {
    // The detector needs the schedule skeleton behind the PAIRED device:
    // workflow + live registration, then a past-window expected run. The
    // device's lastSeenAt (pairing time, server-now) is after the past due
    // time → missed while online → the email branch fires.
    const [workflow] = await db.db
      .insert(workflows)
      .values({ accountId: account.userId, clientId: 'wf-int-jobs-det', name: 'Detector workflow' })
      .returning({ id: workflows.id })
    const [registration] = await db.db
      .insert(scheduleRegistrations)
      .values({
        deviceId: device.deviceId,
        workflowId: workflow!.id,
        trigger: { kind: 'daily', at: '08:00', timezone: 'UTC' },
        workflowVersion: 1,
      })
      .returning({ id: scheduleRegistrations.id })
    const jobAccount: JobAccount = {
      accountId: account.userId,
      deviceId: device.deviceId,
      workflowId: workflow!.id,
      registrationId: registration!.id,
    }
    const expected = await createExpectedRun(db.db, jobAccount, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
      identitySuffix: 'int-jobs',
    })

    const result = await runMissedRunDetection(
      { db: db.db, boss: app.jobs!.boss, alerts: { async alert() {} }, log: () => {} },
      { graceMs: 60 * 1000 },
    )
    expect(result.detected).toBe(1)
    expect(result.expectedRunIds).toContain(expected.id)

    // The detector's REAL payload rides the queue; the worker gates it the
    // same way — the detection itself still happened (the row flipped), only
    // the email is withheld for the free plan.
    const dedupeKey = missedRunDedupeKey(expected.id)
    const queued = (await queuedEmailJobs(app.jobs!.boss)).find((job) => job.key === dedupeKey)
    expect(queued).toBeDefined()
    expect(queued!.data).toMatchObject({ kind: 'missed-run', accountId: account.userId, expectedRunId: expected.id })

    const sentBefore = mailer.sent.length
    expect(await processEmailJob(deps, queued!.data, 0)).toBe('skipped')
    expect(mailer.sent.length).toBe(sentBefore)

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, dedupeKey))
    expect(row).toMatchObject({ status: 'plan-gated', kind: 'missed-run', failureReason: 'plan-gated: emailNotices' })
  })

  it('after the upgrade (subscriptions row active) the next notice SENDS — the gated one stays gated', async () => {
    await seedSubscription(db, account.userId)

    // A NEW run → a NEW dedupe key → a fresh send decision under solo.
    const ingest = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [runResultEntry({ runId: 'int-jobs-notice-2', noticeWanted: true })] },
    })
    expect(ingest.statusCode).toBe(200)
    const [run] = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'int-jobs-notice-2'))
    const dedupeKey = `notice:${run!.id}`
    const queued = (await queuedEmailJobs(app.jobs!.boss)).find((job) => job.key === dedupeKey)
    expect(queued).toBeDefined()

    expect(await processEmailJob(deps, queued!.data, 0)).toBe('sent')
    const sent = mailer.sent.find((m) => m.to === account.email && m.kind === 'run-notice')
    expect(sent).toBeDefined()
    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, dedupeKey))
    expect(row).toMatchObject({ status: 'sent', kind: 'run-notice' })
    const [stored] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, run!.id))
    expect(stored!.noticeSentAt).not.toBeNull()

    // The pre-upgrade gated job is NOT retroactively re-sent: its plan-gated
    // row occupies the dedupe slot, so a retry after the upgrade still skips.
    const [oldRun] = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'int-jobs-notice-1'))
    const oldQueued = (await queuedEmailJobs(app.jobs!.boss)).find((job) => job.key === `notice:${oldRun!.id}`)
    expect(await processEmailJob(deps, oldQueued!.data, 0)).toBe('skipped')
    const [stillGated] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, `notice:${oldRun!.id}`))
    expect(stillGated).toMatchObject({ status: 'plan-gated' })
    expect(mailer.sent.filter((m) => m.to === account.email)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 3. Enforced off → the full feature set with NO subscription (one test)
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDatabase)('billing integration — enforcement off, the full feature set', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }
  let mailer: ConsoleMailer
  let deps: EmailWorkerDeps

  beforeAll(async () => {
    enforce(false)
    db = await createTestDatabase('billing_integration_off')
    app = await createTestApp(db, { JOBS_ENABLED: 'true' })
    await app.workers!.stop() // determinism, as above
    account = await createVerifiedAccount(app, db, 'billing-integration-off@example.com')
    device = await pairDevice(app, account)
    mailer = new ConsoleMailer({ log: () => {} })
    deps = { db: db.db, mailer, webOrigin: 'http://localhost:5173', alerts: { async alert() {} }, log: () => {} }
  })

  afterAll(async () => {
    enforce(false)
    await app.close()
    await db.teardown()
  })

  it('no subscription, no pilot row, enforcement off: backup + restore, attachments, Watch lines and notice email all work; the plan is only REPORTED', async () => {
    // The heartbeat reports the (free) plan but keeps the FULL entitlement
    // set — the device cannot even tell it is un-paid.
    const contact = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(contact.statusCode).toBe(200)
    expect(contact.json()).toMatchObject({ plan: 'free', entitlements: FULL })

    // Backup + restore (the paid flagship feature) — open.
    const post = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(device.token), payload: backupBody() })
    expect(post.statusCode).toBe(200)
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(device.token) })
    expect(get.statusCode).toBe(200)
    expect((get.json() as { workflows: Array<{ clientId: string }> }).workflows.map((w) => w.clientId)).toEqual(['wf-1'])

    // Run-result ingest stores the run the attachment will name.
    const ingest = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [runResultEntry({ runId: 'int-off-attach-run', noticeWanted: true })] },
    })
    expect(ingest.statusCode).toBe(200)

    // Attachment upload — open.
    const upload = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(device.token),
      payload: { runId: 'int-off-attach-run', stepId: 's1', filename: 'x.pdf', mime: 'application/pdf', bytesBase64: Buffer.from('pdf').toString('base64') },
    })
    expect(upload.statusCode).toBe(200)
    expect(upload.json()).toEqual({ accepted: true })

    // Watch change lines — open (stored, not refused).
    const lines = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [changeLineEntry('int-off-lines-1')] },
    })
    expect(lines.statusCode).toBe(200)
    expect(lines.json()).toEqual({ accepted: 1 })

    // And the notice email actually SENDS: the plan gate never fires while
    // enforcement is off (the same real queue → worker road as above).
    const [run] = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, 'int-off-attach-run'))
    const dedupeKey = `notice:${run!.id}`
    const queued = (await queuedEmailJobs(app.jobs!.boss)).find((job) => job.key === dedupeKey)
    expect(queued).toBeDefined()
    expect(await processEmailJob(deps, queued!.data, 0)).toBe('sent')
    expect(mailer.sent.find((m) => m.to === account.email && m.kind === 'run-notice')).toBeDefined()
    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, dedupeKey))
    expect(row).toMatchObject({ status: 'sent', kind: 'run-notice' })
  })
})

// ---------------------------------------------------------------------------
// 4. Webhook → device propagation (real signed events, no provider stubs)
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDatabase)('billing integration — webhook to heartbeat propagation', () => {
  const SECRET = 'pdl_ntfset_integration_secret'
  const SUB = 'sub_int_1'

  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }

  /** Compute a REAL Paddle-Signature value: ts=<unix>;h1=<hmac-sha256(ts:body)>. */
  function signatureFor(rawBody: string): string {
    const ts = Math.floor(Date.now() / 1000)
    const digest = createHmac('sha256', SECRET).update(`${ts}:${rawBody}`, 'utf8').digest('hex')
    return `ts=${ts};h1=${digest}`
  }

  /** A signed subscription.* event naming the account through the checkout passthrough. */
  function subscriptionEvent(input: {
    eventId: string
    eventType: 'subscription.activated' | 'subscription.canceled'
    occurredAt: string
    status: string
    periodEnd: string
    canceledAt?: string | null
  }): string {
    return JSON.stringify({
      event_id: input.eventId,
      event_type: input.eventType,
      occurred_at: input.occurredAt,
      data: {
        id: SUB,
        status: input.status,
        customer_id: 'ctm_int_1',
        custom_data: { account_id: account.userId, price_group: 'solo' },
        current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: input.periodEnd },
        canceled_at: input.canceledAt ?? null,
      },
    })
  }

  async function postWebhook(rawBody: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/webhook',
      headers: {
        'content-type': 'application/json',
        'paddle-signature': signatureFor(rawBody),
      },
      payload: rawBody,
    })
    return { status: res.statusCode, body: res.json() as Record<string, unknown> }
  }

  beforeAll(async () => {
    enforce(true)
    db = await createTestDatabase('billing_integration_webhook')
    app = await createTestApp(db, { BILLING_ENFORCED: 'true', PADDLE_WEBHOOK_SECRET: SECRET })
    account = await createVerifiedAccount(app, db, 'billing-integration-webhook@example.com')
    device = await pairDevice(app, account)
  })

  afterAll(async () => {
    enforce(false)
    await app.close()
    await db.teardown()
  })

  it('real signed subscription.activated → the next heartbeat reports solo + full; signed canceled (past period) → free + none', async () => {
    // Before any provider event: the enforced free truth, end to end.
    const before = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(before.json()).toMatchObject({ plan: 'free', entitlements: NONE })

    // The provider activates the subscription (real signature, real route,
    // real apply-event upsert — no stubs anywhere on the path).
    const activated = await postWebhook(
      subscriptionEvent({
        eventId: 'ntf_int_activated',
        eventType: 'subscription.activated',
        occurredAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
        status: 'active',
        periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    )
    expect(activated).toEqual({ status: 200, body: { received: true, result: 'applied' } })

    // The NEXT device contact carries the provider truth: plan solo with the
    // full entitlement set — state flowed provider → webhook → subscriptions
    // row → the real entitlement loader → the device reply.
    const solo = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(solo.statusCode).toBe(200)
    expect(solo.json()).toMatchObject({ plan: 'solo', entitlements: FULL })
    const backup = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(device.token), payload: backupBody() })
    expect(backup.statusCode).toBe(200)

    // The provider cancels with the period ALREADY over (a cancel after the
    // fact, not cancel-at-period-end): the grace predicate reads the past
    // period end and grants nothing.
    const canceled = await postWebhook(
      subscriptionEvent({
        eventId: 'ntf_int_canceled',
        eventType: 'subscription.canceled',
        occurredAt: new Date(Date.now() - 60 * 1000).toISOString(),
        status: 'canceled',
        periodEnd: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        canceledAt: new Date(Date.now() - 60 * 1000).toISOString(),
      }),
    )
    expect(canceled).toEqual({ status: 200, body: { received: true, result: 'applied' } })

    const free = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
    expect(free.statusCode).toBe(200)
    expect(free.json()).toMatchObject({ plan: 'free', entitlements: NONE })
    const lapsedBackup = await app.app.inject({ method: 'POST', url: BACKUP, headers: withBearer(device.token), payload: backupBody() })
    expect(lapsedBackup.statusCode).toBe(402)
    expect(lapsedBackup.json()).toMatchObject({ error: 'plan-required', entitlement: 'backup' })
  })
})
