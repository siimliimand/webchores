import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { ConsoleMailer } from '../src/auth/console-mailer.js'
import { PostmarkMailer, PostmarkDeliveryError } from '../src/auth/postmark-mailer.js'
import { emailLog, runs, stepLogs, workflows } from '../src/db/schema.js'
import { missedRunDedupeKey, runNoticeDedupeKey } from '../src/jobs/payloads.js'
import { processEmailJob, type EmailWorkerDeps } from '../src/jobs/email-worker.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * The email worker (task 9.8): dedupe check → compose from stored data →
 * send → email_log row (+ runs.noticeSentAt for run notices). Uses the
 * ConsoleMailer (capturing) and a PostmarkMailer with an injected fake fetch
 * (no network) to drive the real production path per kind.
 */
describe.skipIf(!hasTestDatabase)('email worker', () => {
  let db: TestDatabase
  let account: JobAccount
  let consoleMailer: ConsoleMailer

  const WEB_ORIGIN = 'http://localhost:5173'
  const NOW = new Date('2026-11-26T12:00:00.000Z')

  function depsFor(mailer: ConsoleMailer | PostmarkMailer): EmailWorkerDeps {
    return { db: db.db, mailer, webOrigin: WEB_ORIGIN, alerts: { async alert() {} }, log: () => {} }
  }

  async function insertRun(opts: { status?: string; clientRunId?: string; finishedAt?: Date | null } = {}): Promise<string> {
    const [row] = await db.db
      .insert(runs)
      .values({
        deviceId: account.deviceId,
        workflowId: account.workflowId,
        clientRunId: opts.clientRunId ?? `client-${Math.random().toString(36).slice(2, 10)}`,
        status: (opts.status ?? 'succeeded') as never,
        startedAt: NOW,
        finishedAt: opts.finishedAt === undefined ? NOW : opts.finishedAt,
        triggerKind: 'schedule',
        noticeWanted: true,
      })
      .returning({ id: runs.id })
    return row!.id
  }

  async function insertFailedStepLog(runId: string): Promise<void> {
    await db.db.insert(stepLogs).values({
      runId,
      seq: 0,
      stepId: 'find-price',
      type: 'find',
      status: 'failed',
      startedAt: NOW,
      finishedAt: NOW,
      locatorMatched: null,
      checks: [{ name: 'price matched 19,99 €', passed: false }],
      error: 'no element matched any locator',
    })
  }

  beforeAll(async () => {
    db = await createTestDatabase('email_worker')
    account = await createJobAccount(db.db)
    consoleMailer = new ConsoleMailer({ log: () => {} })
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('sends a run-notice: email_log sent row + runs.noticeSentAt set', async () => {
    const runId = await insertRun({ status: 'succeeded' })
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }

    const outcome = await processEmailJob(depsFor(consoleMailer), payload, 0)

    expect(outcome).toBe('sent')
    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(row).toMatchObject({ status: 'sent', kind: 'run-notice', recipient: `${account.accountId}@jobs.test` })
    expect(row!.subject).toBe('Workflow "Test workflow" ran — succeeded')
    expect(row!.failureReason).toBeNull()

    const [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).not.toBeNull()
    // No page content in the body (privacy spec / baseline).
    expect(consoleMailer.sent.at(-1)!.text).not.toMatch(/locator|element matched|checks/i)
  })

  it('dedupe skips the second send for the same dedupeKey', async () => {
    const runId = await insertRun({ clientRunId: 'dedupe-run' })
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }
    const deps = depsFor(consoleMailer)

    expect(await processEmailJob(deps, payload, 0)).toBe('sent')
    const sentBefore = consoleMailer.sent.length
    expect(await processEmailJob(deps, payload, 0)).toBe('skipped')

    expect(consoleMailer.sent.length).toBe(sentBefore)
    const rows = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(rows).toHaveLength(1) // unique (account, dedupe_key) holds
  })

  it('a failed Postmark send leaves a failed email_log row with the provider reason and sets no noticeSentAt', async () => {
    const runId = await insertRun({ status: 'failed-and-notified', clientRunId: 'fail-run' })
    const payload = { kind: 'failure', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }
    const mailer = new PostmarkMailer({
      serverToken: 'test-token',
      from: 'BWA <no-reply@jobs.test>',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ErrorCode: 300, Message: 'Invalid \u0027To\u0027 address' }), { status: 422 })) as typeof fetch,
    })

    await expect(processEmailJob(depsFor(mailer), payload, 0)).rejects.toThrow(PostmarkDeliveryError)

    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(row!.status).toBe('failed')
    expect(row!.failureReason).toContain('Invalid \u0027To\u0027 address')
    expect(row!.recipient).toBe(`${account.accountId}@jobs.test`)

    const [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).toBeNull()
  })

  it('retries update the existing row instead of inserting a second one (unique index)', async () => {
    const runId = await insertRun({ status: 'succeeded', clientRunId: 'retry-run' })
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }
    let calls = 0
    const flaky = new PostmarkMailer({
      serverToken: 'test-token',
      from: 'BWA <no-reply@jobs.test>',
      fetchImpl: (async () => {
        calls += 1
        if (calls === 1) {
          return new Response(JSON.stringify({ ErrorCode: 4, Message: 'Transient Postmark issue' }), { status: 500 })
        }
        return new Response(JSON.stringify({ MessageId: 'retry-ok-1', ErrorCode: 0 }), { status: 200 })
      }) as typeof fetch,
    })
    const deps = depsFor(flaky)

    // First attempt fails → failed row.
    await expect(processEmailJob(deps, payload, 0)).rejects.toThrow()
    // pg-boss retry (retryCount > 0): re-attempts and UPDATES the same row.
    expect(await processEmailJob(deps, payload, 1)).toBe('sent')

    const rows = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('sent')
    expect(rows[0]!.providerMessageId).toBe('retry-ok-1')
    const [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).not.toBeNull()
  })

  it('a retry against an already-sent row is skipped', async () => {
    const runId = await insertRun({ clientRunId: 'already-sent-run' })
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }
    const deps = depsFor(consoleMailer)
    expect(await processEmailJob(deps, payload, 0)).toBe('sent')
    const sentBefore = consoleMailer.sent.length
    expect(await processEmailJob(deps, payload, 3)).toBe('skipped')
    expect(consoleMailer.sent.length).toBe(sentBefore)
  })

  it('composes a failure email with the stored failure summary (failed check first, then error)', async () => {
    const runId = await insertRun({ status: 'failed-and-notified', clientRunId: 'failure-summary-run' })
    await insertFailedStepLog(runId)
    const payload = { kind: 'failure', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }

    expect(await processEmailJob(depsFor(consoleMailer), payload, 0)).toBe('sent')

    const sent = consoleMailer.sent.at(-1)!
    expect(sent.subject).toBe('Workflow "Test workflow" failed')
    expect(sent.text).toContain('Check "price matched 19,99 €" failed on step "find-price".')
    const [row] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(row!.kind).toBe('failure')
  })

  it('composes a missed-run email from the expected run (workflow, due time)', async () => {
    const { createExpectedRun } = await import('./helpers/jobs-fixtures.js')
    const fixture = await createExpectedRun(db.db, account, {
      lateWindowEnd: new Date(NOW.getTime() - 60 * 60 * 1000),
      dueTime: new Date('2026-11-26T10:00:00.000Z'),
    })
    const payload = {
      kind: 'missed-run',
      accountId: account.accountId,
      expectedRunId: fixture.id,
      dedupeKey: missedRunDedupeKey(fixture.id),
    }

    expect(await processEmailJob(depsFor(consoleMailer), payload, 0)).toBe('sent')

    const sent = consoleMailer.sent.at(-1)!
    expect(sent.kind).toBe('missed-run')
    expect(sent.subject).toBe('Workflow "Test workflow" did not run')
    expect(sent.text).toContain('scheduled for 2026-11-26 10:00 UTC')
    expect(sent.text).toContain('did not run')
  })

  it('composes the offline-device email: device name, offline-since, waiting runs (names only)', async () => {
    const { createExpectedRun, createJobAccount } = await import('./helpers/jobs-fixtures.js')
    const offlineAccount = await createJobAccount(db.db, {
      // Device unseen since the period start — this instant names the email.
      lastSeenAt: new Date('2026-11-22T06:00:00.000Z'),
    })
    await createExpectedRun(db.db, offlineAccount, {
      lateWindowEnd: new Date(NOW.getTime() - 60 * 60 * 1000),
      dueTime: new Date('2026-11-24T08:00:00.000Z'),
      state: 'awaiting-device',
      identitySuffix: 'w1',
    })
    await createExpectedRun(db.db, offlineAccount, {
      lateWindowEnd: new Date(NOW.getTime() - 60 * 60 * 1000),
      dueTime: new Date('2026-11-25T08:00:00.000Z'),
      state: 'awaiting-device',
      identitySuffix: 'w2',
    })
    // A received run must NOT be listed as waiting.
    await createExpectedRun(db.db, offlineAccount, {
      lateWindowEnd: new Date(NOW.getTime() - 60 * 60 * 1000),
      state: 'received',
      identitySuffix: 'done',
    })
    const payload = {
      kind: 'offline-device',
      accountId: offlineAccount.accountId,
      deviceId: offlineAccount.deviceId,
      dedupeKey: `offline-device:${offlineAccount.deviceId}:offline-test`,
    }

    expect(await processEmailJob(depsFor(consoleMailer), payload, 0)).toBe('sent')

    const sent = consoleMailer.sent.at(-1)!
    expect(sent.kind).toBe('offline-device')
    expect(sent.text).toContain('has been offline since 2026-11-22 06:00 UTC')
    expect(sent.text).toContain('2 scheduled runs are waiting')
    expect(sent.text).toContain('"Test workflow" (due 2026-11-24 08:00 UTC)')
    expect(sent.text).toContain('"Test workflow" (due 2026-11-25 08:00 UTC)')
    // Privacy baseline: names, times, counts — never page content.
    expect(sent.text).not.toMatch(/locator|element matched|checks/i)
  })

  it('sign-in emails carry the bring-forward link (ext+site) or the web origin fallback', async () => {
    const single = {
      kind: 'sign-in',
      accountId: account.accountId,
      sites: ['github.com'],
      extId: 'ext-abc-123',
      dedupeKey: 'signin-email:entry-1',
    } as const
    await processEmailJob(depsFor(consoleMailer), single, 0)
    const singleSent = consoleMailer.sent.at(-1)!
    expect(singleSent.subject).toBe('Sign-in needed for github.com')
    expect(singleSent.text).toContain(`${WEB_ORIGIN}/bring-forward?ext=ext-abc-123&site=github.com`)

    const grouped = {
      kind: 'grouped-sign-in',
      accountId: account.accountId,
      sites: ['example.com', 'other.example'],
      dedupeKey: 'signin-email:entry-2',
    } as const
    await processEmailJob(depsFor(consoleMailer), grouped, 0)
    const groupedSent = consoleMailer.sent.at(-1)!
    expect(groupedSent.subject).toBe('Sign-in needed for 2 sites')
    expect(groupedSent.text).toContain('example.com')
    expect(groupedSent.text).toContain(WEB_ORIGIN) // no extId → plain web origin (page degrades honestly)
    expect(groupedSent.text).not.toContain('/bring-forward')
  })

  it('an unknown runId fails the job visibly (no email_log row yet)', async () => {
    const payload = {
      kind: 'run-notice',
      accountId: account.accountId,
      runId: '00000000-0000-4000-8000-000000000000',
      dedupeKey: 'notice:ghost',
    }
    await expect(processEmailJob(depsFor(consoleMailer), payload, 0)).rejects.toThrow('not found')
    const rows = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, 'notice:ghost'))
    expect(rows).toHaveLength(0)
  })

  it('an invalid payload is rejected (contract drift surfaces)', async () => {
    await expect(processEmailJob(depsFor(consoleMailer), { kind: 'bogus' }, 0)).rejects.toThrow('invalid email job payload')
  })

  it('workflow names are escaped in the HTML variant', async () => {
    const [wf] = await db.db
      .select({ id: workflows.id })
      .from(workflows)
      .where(eq(workflows.accountId, account.accountId))
      .limit(1)
    const evilName = 'Evil <script>alert(1)</script>'
    await db.db.update(workflows).set({ name: evilName }).where(eq(workflows.id, wf!.id))

    const runId = await insertRun({ clientRunId: 'evil-name-run' })
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }
    await processEmailJob(depsFor(consoleMailer), payload, 0)

    const html = consoleMailer.sent.at(-1)!.html!
    expect(html).toContain('Evil &lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>')
    expect(consoleMailer.sent.at(-1)!.text).toContain(evilName)

    await db.db.update(workflows).set({ name: 'Test workflow' }).where(eq(workflows.id, wf!.id))
  })
})
