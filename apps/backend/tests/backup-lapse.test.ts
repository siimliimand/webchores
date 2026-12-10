import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { billingEvents, devices, subscriptions, user, workflowVersions, workflows } from '../src/db/schema.js'
import type { SubscriptionStatus } from '../src/db/schema/app.js'
import type { Mailer, OutgoingEmail } from '../src/auth/mailer.js'
import { runBackupLapse, type BackupLapseDeps } from '../src/jobs/backup-lapse.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * The lapsed-backup sweep (add-billing task 2.6, design decision 7; billing
 * spec "Backups outlive a lapsed plan for 90 days"): phase boundaries, the
 * once-per-lapse email dedupe (billing_events marker rows with deterministic
 * event ids) and the 90-day deletion, driven directly like retention.test.ts
 * drives runRetention (injected `now`, no pg-boss).
 */
describe.skipIf(!hasTestDatabase)('backup lapse sweep', () => {
  let db: TestDatabase

  const NOW = new Date('2026-12-10T04:25:00.000Z')
  const DAY = 24 * 60 * 60 * 1000
  const WEB_ORIGIN = 'https://app.example.test'

  /** A Mailer that captures sends (the sweep emails go DIRECTLY through the Mailer). */
  function capturingMailer(): { mailer: Mailer; sent: OutgoingEmail[] } {
    const sent: OutgoingEmail[] = []
    return {
      sent,
      mailer: {
        async send(email): Promise<void> {
          sent.push(email)
        },
      },
    }
  }

  function failingMailer(): Mailer {
    return {
      async send(): Promise<void> {
        throw new Error('postmark down')
      },
    }
  }

  /** Account fixture (user + device + workflow) plus its subscriptions row. */
  async function createSubscribedAccount(
    email: string,
    subscription: {
      status?: SubscriptionStatus
      periodEnd?: Date | null
      backupLapsedAt?: Date | null
      priceGroup?: string
    } = {},
  ): Promise<JobAccount & { subscriptionId: string }> {
    const account = await createJobAccount(db.db)
    const [row] = await db.db
      .insert(subscriptions)
      .values({
        accountId: account.accountId,
        status: subscription.status ?? 'canceled',
        priceGroup: subscription.priceGroup ?? 'solo',
        ...(subscription.periodEnd !== undefined ? { currentPeriodEnd: subscription.periodEnd } : {}),
        ...(subscription.backupLapsedAt !== undefined ? { backupLapsedAt: subscription.backupLapsedAt } : {}),
      })
      .returning({ id: subscriptions.id })
    return { ...account, subscriptionId: row!.id }
  }

  async function insertVersions(workflowId: string, count: number): Promise<string[]> {
    const rows = await db.db
      .insert(workflowVersions)
      .values(
        Array.from({ length: count }, (_, index) => ({
          workflowId,
          version: index + 1,
          doc: { version: 1, name: 'doc', steps: [] },
        })),
      )
      .returning({ id: workflowVersions.id })
    return rows.map((row) => row.id)
  }

  function sweep(mailer: Mailer): BackupLapseDeps {
    return { db: db.db, mailer, webOrigin: WEB_ORIGIN, log: () => {} }
  }

  beforeAll(async () => {
    db = await createTestDatabase('backup_lapse')
  })

  afterAll(async () => {
    await db.teardown()
  })

  // -------------------------------------------------------------------------
  // STAMP phase
  // -------------------------------------------------------------------------

  it('stamps a freshly canceled subscription and sends the lapse email with the Billing link', async () => {
    const periodEnd = new Date(NOW.getTime() - 1 * DAY)
    const account = await createSubscribedAccount('lapse-fresh@example.test', { periodEnd })
    const { sent, mailer } = capturingMailer()

    const result = await runBackupLapse(sweep(mailer), { now: NOW })

    expect(result.stamped).toBe(1)
    expect(result.lapseEmailsSent).toBe(1)
    expect(result.lapseEmailFailures).toBe(0)

    // Stamped to the PERIOD END (the spec's clock), not to the run instant.
    const [row] = await db.db
      .select({ backupLapsedAt: subscriptions.backupLapsedAt })
      .from(subscriptions)
      .where(eq(subscriptions.id, account.subscriptionId))
    expect(row!.backupLapsedAt!.getTime()).toBe(periodEnd.getTime())

    // The email: period ended, 90-day window, honest device line, Billing link.
    expect(sent).toHaveLength(1)
    expect(sent[0]!.kind).toBe('backup-lapsed')
    expect(sent[0]!.to).toBe(`${account.accountId}@jobs.test`)
    expect(sent[0]!.subject).toContain('90 days')
    expect(sent[0]!.text).toContain('kept for 90 days')
    expect(sent[0]!.text).toContain('deleted after that')
    expect(sent[0]!.text).toContain(`${WEB_ORIGIN}/billing`)

    // The dedupe marker: one billing_events row with the deterministic id.
    const markers = await db.db
      .select({ eventId: billingEvents.eventId })
      .from(billingEvents)
      .where(eq(billingEvents.accountId, account.accountId))
    expect(markers.map((marker) => marker.eventId)).toEqual([`backup-lapse:${account.subscriptionId}`])
  })

  it('leaves active, future-period and period-less canceled rows alone', async () => {
    const active = await createSubscribedAccount('lapse-active@example.test', {
      status: 'active',
      periodEnd: new Date(NOW.getTime() + 20 * DAY),
    })
    const canceledAtPeriodEnd = await createSubscribedAccount('lapse-future@example.test', {
      periodEnd: new Date(NOW.getTime() + 5 * DAY), // cancel-at-period-end: access until then
    })
    const noPeriod = await createSubscribedAccount('lapse-noperiod@example.test', { periodEnd: null })
    const { sent, mailer } = capturingMailer()

    const result = await runBackupLapse(sweep(mailer), { now: NOW })

    expect(result.stamped).toBe(0)
    expect(sent).toHaveLength(0)
    for (const subscriptionId of [active.subscriptionId, canceledAtPeriodEnd.subscriptionId, noPeriod.subscriptionId]) {
      const [row] = await db.db
        .select({ backupLapsedAt: subscriptions.backupLapsedAt })
        .from(subscriptions)
        .where(eq(subscriptions.id, subscriptionId))
      expect(row!.backupLapsedAt).toBeNull()
    }
  })

  it('keeps the stamp when the lapse email fails; the email is never re-sent later', async () => {
    const periodEnd = new Date(NOW.getTime() - 2 * DAY)
    const account = await createSubscribedAccount('lapse-fail@example.test', { periodEnd })

    const first = await runBackupLapse(sweep(failingMailer()), { now: NOW })

    // The stamp stands (the 90-day deletion deadline must not slip on a
    // mailer outage); the failure is counted, not swallowed.
    expect(first.stamped).toBe(1)
    expect(first.lapseEmailFailures).toBe(1)
    const [row] = await db.db
      .select({ backupLapsedAt: subscriptions.backupLapsedAt })
      .from(subscriptions)
      .where(eq(subscriptions.id, account.subscriptionId))
    expect(row!.backupLapsedAt!.getTime()).toBe(periodEnd.getTime())
    const markers = await db.db
      .select({ eventId: billingEvents.eventId })
      .from(billingEvents)
      .where(eq(billingEvents.accountId, account.accountId))
    expect(markers).toHaveLength(1)

    // A later sweep must NOT re-send the lapse email for the stamped row.
    const { sent, mailer } = capturingMailer()
    const second = await runBackupLapse(sweep(mailer), { now: NOW })
    expect(second.lapseEmailsSent).toBe(0)
    expect(second.stamped).toBe(0)
    expect(sent).toHaveLength(0)
  })

  // -------------------------------------------------------------------------
  // WARN phase
  // -------------------------------------------------------------------------

  it('warns at the 83-day boundary, exactly once across runs (dedupe)', async () => {
    const lapsedAt = new Date(NOW.getTime() - 83 * DAY) // window opens INCLUSIVE here
    const account = await createSubscribedAccount('warn-83@example.test', { periodEnd: lapsedAt, backupLapsedAt: lapsedAt })
    const { sent, mailer } = capturingMailer()

    const first = await runBackupLapse(sweep(mailer), { now: NOW })

    expect(first.warningEmailsSent).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.kind).toBe('backup-deletion-warning')
    expect(sent[0]!.subject).toContain('7 days')
    expect(sent[0]!.text).toContain('in 7 days')
    expect(sent[0]!.text).toContain(`${WEB_ORIGIN}/billing`)

    // Dedupe: a second run (same and later instant, still inside the window)
    // sends nothing more — and never re-fires the lapse email either.
    const second = await runBackupLapse(sweep(mailer), { now: new Date(NOW.getTime() + DAY) })
    expect(second.warningEmailsSent).toBe(0)
    expect(second.stamped).toBe(0)
    expect(second.lapseEmailsSent).toBe(0)
    expect(sent).toHaveLength(1)

    // The warning marker row exists once.
    const markers = await db.db
      .select({ eventId: billingEvents.eventId })
      .from(billingEvents)
      .where(eq(billingEvents.accountId, account.accountId))
    expect(markers.map((marker) => marker.eventId)).toEqual([`backup-deletion-warning:${account.subscriptionId}`])
  })

  it('does not warn before the 83-day boundary', async () => {
    const lapsedAt = new Date(NOW.getTime() - 82 * DAY) // 1 day before the window opens
    await createSubscribedAccount('warn-82@example.test', { periodEnd: lapsedAt, backupLapsedAt: lapsedAt })
    const { sent, mailer } = capturingMailer()

    const result = await runBackupLapse(sweep(mailer), { now: NOW })

    expect(result.warningEmailsSent).toBe(0)
    expect(sent).toHaveLength(0)
  })

  it('does not warn or delete a resubscribed (active) account inside the window', async () => {
    const lapsedAt = new Date(NOW.getTime() - 85 * DAY)
    await createSubscribedAccount('warn-active@example.test', {
      status: 'active',
      periodEnd: new Date(NOW.getTime() + 30 * DAY),
      backupLapsedAt: lapsedAt,
    })
    const { sent, mailer } = capturingMailer()

    const result = await runBackupLapse(sweep(mailer), { now: NOW })

    // Billing spec "Return within 90 days": a paying customer's backups are
    // restorable — no warning, no deletion.
    expect(result.warningEmailsSent).toBe(0)
    expect(result.cleared).toBe(0)
    expect(result.deletedWorkflows).toBe(0)
    expect(sent).toHaveLength(0)
  })

  it('releases the warning claim when the send fails, so a later run retries', async () => {
    const lapsedAt = new Date(NOW.getTime() - 84 * DAY)
    const account = await createSubscribedAccount('warn-fail@example.test', { periodEnd: lapsedAt, backupLapsedAt: lapsedAt })
    const myEmail = `${account.accountId}@jobs.test`
    const warningMarker = async (): Promise<number> =>
      (
        await db.db
          .select({ eventId: billingEvents.eventId })
          .from(billingEvents)
          .where(eq(billingEvents.eventId, `backup-deletion-warning:${account.subscriptionId}`))
      ).length

    const first = await runBackupLapse(sweep(failingMailer()), { now: NOW })
    expect(first.warningEmailFailures).toBe(1)
    // The failed send's claim was RELEASED — no marker row.
    expect(await warningMarker()).toBe(0)

    // Tomorrow's sweep retries inside the window: exactly one warning to THIS
    // account (other fixtures may legitimately warn at that instant too), and
    // the claim now stands.
    const { sent, mailer } = capturingMailer()
    await runBackupLapse(sweep(mailer), { now: new Date(NOW.getTime() + DAY) })
    const mine = sent.filter((email) => email.to === myEmail)
    expect(mine).toHaveLength(1)
    expect(mine[0]!.kind).toBe('backup-deletion-warning')
    expect(await warningMarker()).toBe(1)
    // The retry does not double-send: a third run emails nothing more to us.
    await runBackupLapse(sweep(mailer), { now: new Date(NOW.getTime() + 2 * DAY) })
    expect(sent.filter((email) => email.to === myEmail)).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // DELETE phase
  // -------------------------------------------------------------------------

  it('keeps the backups at exactly 90 days (strict boundary, no warning either)', async () => {
    const lapsedAt = new Date(NOW.getTime() - 90 * DAY)
    const account = await createSubscribedAccount('delete-boundary@example.test', {
      periodEnd: lapsedAt,
      backupLapsedAt: lapsedAt,
    })
    const versionIds = await insertVersions(account.workflowId, 2)
    const { sent, mailer } = capturingMailer()

    const result = await runBackupLapse(sweep(mailer), { now: NOW })

    // The window [83d, 90d) has closed but the deletion is strictly past 90d.
    expect(result.warningEmailsSent).toBe(0)
    expect(result.deletedWorkflows).toBe(0)
    expect(result.deletedWorkflowVersions).toBe(0)
    expect(result.cleared).toBe(0)
    expect(await db.db.select({ id: workflowVersions.id }).from(workflowVersions).where(inArray(workflowVersions.id, versionIds))).toHaveLength(2)
    expect(sent).toHaveLength(0)
  })

  it('deletes the stored backups past 90 days, leaves the account intact and never emails again', async () => {
    // Full lifecycle: stamp at day 0 (run "90 days ago"), sweep at day 91.
    const periodEnd = new Date(NOW.getTime() - 91 * DAY)
    const account = await createSubscribedAccount('delete-91@example.test', { periodEnd })
    // A second, SOFT-DELETED workflow — backup rows die even when the user
    // deleted the workflow locally long ago.
    const [softDeleted] = await db.db
      .insert(workflows)
      .values({ accountId: account.accountId, clientId: 'client-gone', name: 'Deleted long ago', deletedAt: periodEnd })
      .returning({ id: workflows.id })
    const versionIds = [...(await insertVersions(account.workflowId, 2)), ...(await insertVersions(softDeleted!.id, 1))]

    const { sent, mailer } = capturingMailer()
    const stampRun = await runBackupLapse(sweep(mailer), { now: new Date(NOW.getTime() - DAY) }) // day 90 of the period: stamps
    expect(stampRun.stamped).toBe(1)
    expect(stampRun.lapseEmailsSent).toBe(1)

    const sweepRun = await runBackupLapse(sweep(mailer), { now: NOW }) // day 91: deletes
    expect(sweepRun.deletedWorkflows).toBe(2)
    expect(sweepRun.deletedWorkflowVersions).toBe(3)
    expect(sweepRun.cleared).toBe(1)

    // The stored backups are gone — live AND soft-deleted workflows.
    expect(await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, account.accountId))).toHaveLength(0)
    expect(await db.db.select({ id: workflowVersions.id }).from(workflowVersions).where(inArray(workflowVersions.id, versionIds))).toHaveLength(0)

    // The ACCOUNT is untouched: user, device, subscription row (status kept).
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, account.accountId))).toHaveLength(1)
    expect(await db.db.select({ id: devices.id }).from(devices).where(eq(devices.accountId, account.accountId))).toHaveLength(1)
    const [row] = await db.db
      .select({ backupLapsedAt: subscriptions.backupLapsedAt, status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.id, account.subscriptionId))
    expect(row!.backupLapsedAt).toBeNull()
    expect(row!.status).toBe('canceled')

    // Only ONE email ever reaches THIS account — the lapse email from the
    // stamp run; the deletion run emails nobody (scoped: other fixtures may
    // legitimately lapse at this sweep's shifted instants).
    const mine = sent.filter((email) => email.to === `${account.accountId}@jobs.test`)
    expect(mine).toHaveLength(1)
    expect(mine[0]!.kind).toBe('backup-lapsed')

    // A much later run: NOTHING further ever happens to THIS row — the
    // cleared row + the lapse marker stop every phase (deleted backups must
    // not re-email, ever).
    await runBackupLapse(sweep(mailer), { now: new Date(NOW.getTime() + 30 * DAY) })
    expect(sent.filter((email) => email.to === `${account.accountId}@jobs.test`)).toHaveLength(1)
    expect(await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, account.accountId))).toHaveLength(0)
    const [stillCleared] = await db.db
      .select({ backupLapsedAt: subscriptions.backupLapsedAt })
      .from(subscriptions)
      .where(eq(subscriptions.id, account.subscriptionId))
    expect(stillCleared!.backupLapsedAt).toBeNull()
  })
})
