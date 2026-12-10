import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { billingEvents, deletionLog, devices, subscriptions, user, workflows } from '../src/db/schema.js'
import { runAccountDeletion, type AccountDeletionBoss } from '../src/jobs/account-deletion.js'
import { streamAccountExport } from '../src/account/export.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * The add-billing data-rights slice (task 2.6; privacy-compliance spec
 * "Deleting an account cancels its subscription first", design decision 8):
 * deletion cancels at the payment provider BEFORE any data dies and a failed
 * cancellation deletes NOTHING; the deletion receipt counts the billing rows;
 * the export includes the account's subscriptions row (never the provider
 * webhook payloads). Mirrors tests/account-data-rights.test.ts's approach —
 * the job function driven directly, the export generator read chunk by chunk.
 */
describe.skipIf(!hasTestDatabase)('billing data rights', () => {
  let db: TestDatabase

  const DAY = 24 * 60 * 60 * 1000
  /** Queued-email cancellation is not under test here — an empty pg-boss stub. */
  const stubBoss: AccountDeletionBoss = {
    async findJobs() {
      return []
    },
    async cancel() {
      return {}
    },
  }

  beforeAll(async () => {
    db = await createTestDatabase('billing_data_rights')
  })

  afterAll(async () => {
    await db.teardown()
  })

  // -------------------------------------------------------------------------
  // Deletion cancels at the provider first
  // -------------------------------------------------------------------------

  it('a failing cancelAtProvider fails the deletion and leaves EVERY row intact', async () => {
    const acct: JobAccount = await createJobAccount(db.db)
    await db.db.insert(subscriptions).values({
      accountId: acct.accountId,
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 10 * DAY),
      priceGroup: 'solo',
    })
    const receiptsBefore = (await db.db.select({ id: deletionLog.id }).from(deletionLog)).length

    let calls = 0
    await expect(
      runAccountDeletion(
        {
          db: db.db,
          boss: null,
          cancelAtProvider: async () => {
            calls += 1
            throw new Error('provider unreachable')
          },
          log: () => {},
        },
        { accountId: acct.accountId, requestedVia: 'self' },
      ),
    ).rejects.toThrow('provider unreachable')

    // Privacy-compliance spec "Provider unreachable": NO account data is
    // deleted and the job retries — the user, the subscription, the device,
    // the workflows and the receipt all survive.
    expect(calls).toBe(1)
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, acct.accountId))).toHaveLength(1)
    expect(await db.db.select({ id: subscriptions.id }).from(subscriptions).where(eq(subscriptions.accountId, acct.accountId))).toHaveLength(1)
    expect(await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, acct.accountId))).toHaveLength(1)
    expect(await db.db.select({ id: devices.id }).from(devices).where(eq(devices.accountId, acct.accountId))).toHaveLength(1)
    expect((await db.db.select({ id: deletionLog.id }).from(deletionLog)).length).toBe(receiptsBefore)
  })

  it('a successful cancelAtProvider runs BEFORE any deletion; the deletion then removes the billing rows too', async () => {
    const acct: JobAccount = await createJobAccount(db.db)
    await db.db.insert(subscriptions).values({
      accountId: acct.accountId,
      status: 'canceled',
      canceledAt: new Date(Date.now() - 2 * DAY),
      currentPeriodEnd: new Date(Date.now() + 5 * DAY),
      priceGroup: 'solo',
    })
    await db.db.insert(billingEvents).values({
      eventId: 'evt-deletion-1',
      type: 'subscription.updated',
      accountId: acct.accountId,
      occurredAt: new Date(),
      payload: { raw: 'provider-webhook-payload' },
    })

    const calledWith: string[] = []
    const result = await runAccountDeletion(
      {
        db: db.db,
        boss: stubBoss,
        async cancelAtProvider(accountId): Promise<void> {
          // Ordering proof: at cancel time the user row MUST still exist —
          // the cancel happens before any data dies, not after.
          expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, accountId))).toHaveLength(1)
          calledWith.push(accountId)
        },
        log: () => {},
      },
      { accountId: acct.accountId, requestedVia: 'self' },
    )

    expect(calledWith).toEqual([acct.accountId])
    expect(result.userFound).toBe(true)
    expect(result.counts.subscriptions).toBe(1)
    expect(result.counts.billingEvents).toBe(1)

    // The account is gone — the billing rows included (explicit deletes for
    // the counts; the migration's ON DELETE CASCADE would catch them too).
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, acct.accountId))).toHaveLength(0)
    expect(await db.db.select({ id: subscriptions.id }).from(subscriptions).where(eq(subscriptions.accountId, acct.accountId))).toHaveLength(0)
    expect(await db.db.select({ id: billingEvents.id }).from(billingEvents).where(eq(billingEvents.accountId, acct.accountId))).toHaveLength(0)

    // The anonymous receipt carries the honest per-table counts.
    const receipt = (await db.db.select().from(deletionLog).where(eq(deletionLog.kind, 'account'))).at(-1)
    expect(receipt!.counts).toMatchObject({ subscriptions: 1, billingEvents: 1 })
  })

  it('an account without a subscriptions row deletes fine; the hook is still called harmlessly (the impl owns the no-row case)', async () => {
    const acct: JobAccount = await createJobAccount(db.db)
    let calls = 0
    const result = await runAccountDeletion(
      {
        db: db.db,
        boss: stubBoss,
        async cancelAtProvider(): Promise<void> {
          calls += 1 // resolves quietly: no subscriptions row = nothing to cancel
        },
        log: () => {},
      },
      { accountId: acct.accountId, requestedVia: 'operator' },
    )
    expect(calls).toBe(1) // the job always delegates; the no-row case is the impl's contract
    expect(result.userFound).toBe(true)
    expect(result.counts.subscriptions).toBe(0)
    expect(result.counts.billingEvents).toBe(0)
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, acct.accountId))).toHaveLength(0)
  })

  it('an already-deleted account returns before cancelAtProvider (a retry never re-contacts the provider)', async () => {
    let calls = 0
    const result = await runAccountDeletion(
      {
        db: db.db,
        boss: null,
        async cancelAtProvider(): Promise<void> {
          calls += 1
        },
        log: () => {},
      },
      { accountId: 'no-such-user-id', requestedVia: 'operator' },
    )
    expect(result.userFound).toBe(false)
    expect(calls).toBe(0) // idempotence check precedes the cancel
  })

  // -------------------------------------------------------------------------
  // Export includes the subscription row
  // -------------------------------------------------------------------------

  async function collectExport(accountId: string): Promise<{ subscription: Record<string, unknown> | null }> {
    let raw = ''
    for await (const chunk of streamAccountExport({ db: db.db }, accountId, { now: new Date('2026-12-10T12:00:00.000Z') })) {
      raw += chunk
    }
    return JSON.parse(raw) as { subscription: Record<string, unknown> | null }
  }

  it('export includes the subscription row — and never the billing_events provider payloads', async () => {
    const acct: JobAccount = await createJobAccount(db.db)
    await db.db.insert(subscriptions).values({
      accountId: acct.accountId,
      provider: 'paddle',
      providerCustomerId: 'ctm_export1',
      providerSubscriptionId: 'sub_export1',
      status: 'active',
      currentPeriodEnd: new Date('2027-01-10T00:00:00.000Z'),
      priceGroup: 'solo-pilot',
    })
    await db.db.insert(billingEvents).values({
      eventId: 'evt-export-1',
      type: 'transaction.paid',
      accountId: acct.accountId,
      occurredAt: new Date('2026-12-09T00:00:00.000Z'),
      payload: { markerThatMustNotLeak: 'raw-provider-payload-xyz' },
    })

    const parsed = await collectExport(acct.accountId)

    // Plain row data: status, period end, price group, the ids.
    expect(parsed.subscription).toMatchObject({
      provider: 'paddle',
      providerCustomerId: 'ctm_export1',
      providerSubscriptionId: 'sub_export1',
      status: 'active',
      currentPeriodEnd: '2027-01-10T00:00:00.000Z',
      priceGroup: 'solo-pilot',
    })
    // Card data and invoices live with the merchant of record — but the raw
    // webhook payloads are audit material, not the user's data: never exported.
    expect(JSON.stringify(parsed)).not.toContain('raw-provider-payload-xyz')
    expect(JSON.stringify(parsed)).not.toContain('evt-export-1')
  })

  it('export answers subscription: null for an account that never subscribed', async () => {
    const acct: JobAccount = await createJobAccount(db.db)
    const parsed = await collectExport(acct.accountId)
    expect(parsed.subscription).toBeNull()
  })
})
