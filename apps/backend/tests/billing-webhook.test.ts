import { createHmac, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { billingEvents, pilotAccounts, pilotPayments, subscriptions } from '../src/db/schema.js'
import { createPaddleProvider } from '../src/billing/paddle.js'
import { applyBillingEvent } from '../src/billing/apply-event.js'
import { runBillingReconcile, BILLING_STALE_AFTER_MS } from '../src/jobs/billing-reconcile.js'
import { LogAlerts } from '../src/jobs/alerts.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, type TestApp } from './helpers/test-app.js'
import { insertBareUser } from './helpers/sync-fixtures.js'

/**
 * Billing webhook + event application (add-billing tasks 2.3 integration
 * coverage). Runs with BILLING_ENFORCED off — the default until the public
 * launch — proving events still apply and state builds before enforcement
 * (spec "Enforcement starts with the public launch"). The webhook provider
 * is the REAL Paddle implementation configured from env: signatures are
 * computed for real with node:crypto against the test secret (same approach
 * as tests/unit/paddle.test.ts), and the daily reconciliation runs against
 * an injected fetch.
 *
 * One account, ONE subscription id: an account has exactly one
 * subscriptions row, so every applied event upserts it (later events win).
 */

const SECRET = 'pdl_ntfset_test_secret'
const API_KEY = 'pdl_api_key_test'
const SUB = 'sub_01h'

const provider = createPaddleProvider({ apiKey: API_KEY, webhookSecret: SECRET })

/** Compute a REAL Paddle-Signature value: ts=<unix>;h1=<hmac-sha256(ts:body)>. */
function signatureFor(rawBody: string, secret: string = SECRET): string {
  const ts = Math.floor(Date.now() / 1000)
  const digest = createHmac('sha256', secret).update(`${ts}:${rawBody}`, 'utf8').digest('hex')
  return `ts=${ts};h1=${digest}`
}

async function postWebhook(app: TestApp, rawBody: string, secret: string = SECRET): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.app.inject({
    method: 'POST',
    url: '/api/v1/billing/webhook',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signatureFor(rawBody, secret),
    },
    payload: rawBody,
  })
  return { status: res.statusCode, body: res.json() as Record<string, unknown> }
}

/** A signed subscription.updated event naming `accountId` through the checkout passthrough. */
function subscriptionUpdated(input: {
  eventId: string
  occurredAt: string
  accountId: string
  status?: string
  subscriptionId?: string
  customerId?: string
  periodEnd?: string
}): string {
  return JSON.stringify({
    event_id: input.eventId,
    event_type: 'subscription.updated',
    occurred_at: input.occurredAt,
    data: {
      id: input.subscriptionId ?? SUB,
      status: input.status ?? 'active',
      customer_id: input.customerId ?? 'ctm_01h',
      custom_data: { account_id: input.accountId, price_group: 'solo' },
      current_billing_period: {
        starts_at: '2026-06-01T00:00:00Z',
        ends_at: input.periodEnd ?? '2026-07-01T00:00:00Z',
      },
      canceled_at: null,
    },
  })
}

/** Minimal Paddle GET /subscriptions/{id} response body. */
function subscriptionEntity(subscriptionId: string, status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: subscriptionId,
    status,
    customer_id: 'ctm_reconciled',
    custom_data: { account_id: 'unused-here', price_group: 'solo' },
    current_billing_period: { starts_at: '2026-07-01T00:00:00Z', ends_at: '2026-08-01T00:00:00Z' },
    canceled_at: null,
    ...extra,
  }
}

function fetchResponding(status: number, data: unknown): typeof fetch {
  return (async (): Promise<Response> =>
    new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch
}

/** A fetch stub that answers every GET /subscriptions/{id} with an entity for THAT id. */
function fetchEntityByPath(status: number, buildEntity: (subscriptionId: string) => Record<string, unknown>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const match = String(input).match(/\/subscriptions\/([^/?]+)/)
    const id = match?.[1] !== undefined ? decodeURIComponent(match[1]) : 'unknown'
    return new Response(JSON.stringify({ data: buildEntity(id) }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

describe.skipIf(!hasTestDatabase)('billing webhook and reconciliation', () => {
  let db: TestDatabase
  let app: TestApp
  let accountId: string

  beforeAll(async () => {
    db = await createTestDatabase('billing_webhook')
    app = await createTestApp(db, {
      PADDLE_WEBHOOK_SECRET: SECRET,
      PADDLE_API_KEY: API_KEY,
      // BILLING_ENFORCED intentionally unset — off is the default, and
      // webhook state must build while enforcement is off.
    })
    accountId = await insertBareUser(db, 'pilot-webhook@example.com')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('a valid webhook (real signature) applies the subscription upsert while enforcement is off', async () => {
    const raw = subscriptionUpdated({
      eventId: 'ntf_apply_1',
      occurredAt: '2026-06-15T12:00:00Z',
      accountId,
    })
    const { status, body } = await postWebhook(app, raw)
    expect(status).toBe(200)
    expect(body).toEqual({ received: true, result: 'applied' })

    const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.accountId, accountId))
    expect(sub).toMatchObject({
      accountId,
      provider: 'paddle',
      providerCustomerId: 'ctm_01h',
      providerSubscriptionId: SUB,
      status: 'active',
      priceGroup: 'solo',
    })
    expect(sub?.currentPeriodEnd).toEqual(new Date('2026-07-01T00:00:00Z'))

    const [event] = await db.db.select().from(billingEvents).where(eq(billingEvents.eventId, 'ntf_apply_1'))
    expect(event?.appliedAt).not.toBeNull()
  })

  it('a forged signature is rejected with 403 and no state change (spec: forged event)', async () => {
    const raw = subscriptionUpdated({
      eventId: 'ntf_forged',
      occurredAt: '2026-06-15T13:00:00Z',
      accountId,
      status: 'canceled',
    })
    // Signed with the WRONG secret — a garbled or rotated-secret delivery.
    const wrongSecret = await postWebhook(app, raw, 'pdl_ntfset_wrong_secret')
    expect(wrongSecret.status).toBe(403)

    // Also: a valid signature over a DIFFERENT body than the one sent.
    const res2 = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/webhook',
      headers: {
        'content-type': 'application/json',
        'paddle-signature': signatureFor('{"other":"body"}'),
      },
      payload: raw,
    })
    expect(res2.statusCode).toBe(403)

    const subs = await db.db.select().from(subscriptions)
    expect(subs).toHaveLength(1)
    expect(subs[0]?.status).toBe('active') // unchanged
    expect(await db.db.select().from(billingEvents).where(eq(billingEvents.eventId, 'ntf_forged'))).toHaveLength(0)
  })

  it('the same event delivered twice is applied once (spec: event delivered twice)', async () => {
    const raw = subscriptionUpdated({
      eventId: 'ntf_twice',
      occurredAt: '2026-06-15T14:00:00Z',
      accountId,
      customerId: 'ctm_twice',
    })
    const first = await postWebhook(app, raw)
    const second = await postWebhook(app, raw)
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(first.body).toEqual({ received: true, result: 'applied' })
    expect(second.body).toEqual({ received: true, result: 'duplicate' })

    const rows = await db.db.select().from(billingEvents).where(eq(billingEvents.eventId, 'ntf_twice'))
    expect(rows).toHaveLength(1)
    const subs = await db.db.select().from(subscriptions).where(eq(subscriptions.accountId, accountId))
    expect(subs).toHaveLength(1) // one row per account, however many deliveries
  })

  it('a stale (older-timestamped) subscription event is stored but not applied', async () => {
    const newer = subscriptionUpdated({
      eventId: 'ntf_new',
      occurredAt: '2026-06-16T12:00:00Z',
      accountId,
      status: 'past_due',
      periodEnd: '2026-06-10T00:00:00Z',
    })
    expect((await postWebhook(app, newer)).body).toEqual({ received: true, result: 'applied' })

    // An event carrying OLDER state arriving after the newer one (retry lag).
    const older = subscriptionUpdated({
      eventId: 'ntf_old',
      occurredAt: '2026-06-15T12:00:00Z',
      accountId,
      status: 'active',
      periodEnd: '2026-07-01T00:00:00Z',
    })
    const { status, body } = await postWebhook(app, older)
    expect(status).toBe(200)
    expect(body).toEqual({ received: true, result: 'stale' })

    const [row] = await db.db.select().from(billingEvents).where(eq(billingEvents.eventId, 'ntf_old'))
    expect(row?.appliedAt).toBeNull() // stored for audit, deliberately unapplied
    const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.accountId, accountId))
    expect(sub?.status).toBe('past_due') // newer state won
  })

  it('an event for an unknown account is stored unapplied, not rejected', async () => {
    const raw = subscriptionUpdated({
      eventId: 'ntf_unknown',
      occurredAt: '2026-06-17T12:00:00Z',
      accountId: randomUUID(), // no user row
    })
    const { status, body } = await postWebhook(app, raw)
    expect(status).toBe(200)
    expect(body).toEqual({ received: true, result: 'unresolvable' })

    const [row] = await db.db.select().from(billingEvents).where(eq(billingEvents.eventId, 'ntf_unknown'))
    expect(row?.accountId).toBeNull()
    expect(row?.appliedAt).toBeNull()
  })

  describe('pilot payments', () => {
    beforeAll(async () => {
      await db.db.insert(pilotAccounts).values({
        accountId,
        priceGroupSeen: 15,
        priceConverted: 15,
        depositDollars: 20,
        depositPaidAt: new Date('2026-05-01T00:00:00Z'),
        pilotStartAt: new Date('2026-05-01T00:00:00Z'),
      })
    })

    it('a paid invoice appends exactly one pilot_payments row — paid AND completed, redelivered', async () => {
      const paid = JSON.stringify({
        event_id: 'ntf_pay_1',
        event_type: 'transaction.paid',
        occurred_at: '2026-06-15T12:01:00Z',
        data: {
          id: 'txn_001',
          status: 'paid',
          customer_id: 'ctm_01h',
          subscription_id: SUB,
          invoice_number: 'inv_001',
          billed_at: '2026-06-15T11:59:00Z',
          totals: { total: '1500', currency_code: 'USD' },
        },
      })
      expect(await postWebhook(app, paid)).toEqual({ status: 200, body: { received: true, result: 'applied' } })

      // Paddle fires transaction.completed for the SAME invoice — the note
      // guard must keep the ledger at one row.
      const completed = JSON.stringify({
        event_id: 'ntf_pay_2',
        event_type: 'transaction.completed',
        occurred_at: '2026-06-15T12:02:00Z',
        data: {
          id: 'txn_001',
          status: 'completed',
          subscription_id: SUB,
          invoice_number: 'inv_001',
          billed_at: '2026-06-15T11:59:00Z',
          totals: { total: '1500', currency_code: 'USD' },
        },
      })
      expect(await postWebhook(app, completed)).toEqual({ status: 200, body: { received: true, result: 'applied' } })

      // And a redelivery of the paid event (retry after a crash): same
      // invoice, new event id — still exactly one payment.
      const redelivery = JSON.parse(paid) as Record<string, unknown>
      redelivery.event_id = 'ntf_pay_3'
      expect(await postWebhook(app, JSON.stringify(redelivery))).toEqual({
        status: 200,
        body: { received: true, result: 'applied' },
      })

      const payments = await db.db.select().from(pilotPayments).where(eq(pilotPayments.accountId, accountId))
      expect(payments).toHaveLength(1) // the gate report counts ONE payment
      expect(payments[0]).toMatchObject({
        amountDollars: 15, // minor units 1500 → whole dollars
        note: 'provider:inv_001', // design decision 5's exact note key
        correctsPaymentId: null,
      })
      expect(payments[0]?.paidAt).toEqual(new Date('2026-06-15T11:59:00Z'))
    })

    it('a paid invoice with no parseable total stays stored-unapplied and answers 500 (Paddle retries)', async () => {
      const raw = JSON.stringify({
        event_id: 'ntf_pay_bad',
        event_type: 'transaction.paid',
        occurred_at: '2026-06-15T12:03:00Z',
        data: {
          id: 'txn_bad',
          status: 'paid',
          subscription_id: SUB,
          invoice_number: 'inv_bad',
          // no totals
        },
      })
      const { status } = await postWebhook(app, raw)
      expect(status).toBe(500)

      const [row] = await db.db.select().from(billingEvents).where(eq(billingEvents.eventId, 'ntf_pay_bad'))
      expect(row).toBeDefined()
      expect(row?.appliedAt).toBeNull() // stored-but-unapplied — the retry marker
    })

    it('a paid invoice for a NON-pilot account records nothing', async () => {
      const plainId = await insertBareUser(db, 'plain@example.com')
      const raw = JSON.stringify({
        event_id: 'ntf_pay_plain',
        event_type: 'transaction.paid',
        occurred_at: '2026-06-15T12:04:00Z',
        data: {
          id: 'txn_plain',
          status: 'paid',
          custom_data: { account_id: plainId, price_group: 'solo' },
          subscription_id: 'sub_plain',
          invoice_number: 'inv_plain',
          billed_at: '2026-06-15T11:59:00Z',
          totals: { total: '3900', currency_code: 'USD' },
        },
      })
      const { status, body } = await postWebhook(app, raw)
      expect(status).toBe(200)
      expect(body).toEqual({ received: true, result: 'applied' })
      expect(await db.db.select().from(pilotPayments).where(eq(pilotPayments.accountId, plainId))).toHaveLength(0)
    })
  })

  describe('daily reconciliation (webhook-outage backstop)', () => {
    it('pulls provider state for an account past the staleness window and resets it', async () => {
      // The account's newest event is from 2026-06-16 — far past 24 hours.
      const fetchImpl = fetchResponding(200, subscriptionEntity(SUB, 'active'))
      const alerts = new LogAlerts(() => {})
      const result = await runBillingReconcile(
        { db: db.db, alerts, log: () => {}, apiKey: API_KEY, webhookSecret: SECRET, fetchImpl },
        { now: new Date('2026-07-02T04:15:00Z') },
      )
      expect(result).toEqual({ checked: 1, reconciled: 1, failed: 0, skipped: 0 })

      const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.accountId, accountId))
      expect(sub?.status).toBe('active') // provider truth replaced the stale past_due
      expect(sub?.providerCustomerId).toBe('ctm_reconciled')

      const [snapshot] = await db.db
        .select()
        .from(billingEvents)
        .where(eq(billingEvents.eventId, `reconciliation:${accountId}:2026-07-02T04:15:00.000Z`))
      expect(snapshot?.type).toBe('subscription.reconciled')
      expect(snapshot?.appliedAt).not.toBeNull()

      // The snapshot resets the window: an immediate re-run finds nothing stale.
      const rerun = await runBillingReconcile(
        { db: db.db, alerts, log: () => {}, apiKey: API_KEY, webhookSecret: SECRET, fetchImpl },
        { now: new Date('2026-07-02T04:16:00Z') },
      )
      expect(rerun.checked).toBe(0)
    })

    it('keeps the earliest past_since stamp — the 7-day grace must not restart daily', async () => {
      const memberId = await insertBareUser(db, 'grace@example.com')
      // …past_due stamped by a webhook at T1…
      const pastDue = subscriptionUpdated({
        eventId: 'ntf_grace_1',
        occurredAt: '2026-07-01T00:00:00Z',
        accountId: memberId,
        subscriptionId: 'sub_grace',
        status: 'past_due',
        periodEnd: '2026-06-25T00:00:00Z',
      })
      expect(await applyBillingEvent({ db: db.db, provider, log: () => {} }, JSON.parse(pastDue))).toBe('applied')

      // …then a daily reconciliation (later instant, still past_due) must
      // NOT move the stamp, or the grace window would never expire
      // (design risk 3). The stub answers each subscription id with its own
      // entity, since the sweep touches every stale account.
      const fetchImpl = fetchEntityByPath(200, (subscriptionId) => ({
        id: subscriptionId,
        status: 'past_due',
        customer_id: 'ctm_grace',
        current_billing_period: { ends_at: '2026-06-25T00:00:00Z' },
      }))
      await runBillingReconcile(
        { db: db.db, alerts: new LogAlerts(() => {}), log: () => {}, apiKey: API_KEY, webhookSecret: SECRET, fetchImpl },
        { now: new Date('2026-07-05T04:15:00Z'), staleAfterMs: BILLING_STALE_AFTER_MS },
      )
      const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.providerSubscriptionId, 'sub_grace'))
      expect(sub?.pastSince).toEqual(new Date('2026-07-01T00:00:00Z'))
    })

    it('alerts (never throws) when the provider fetch fails', async () => {
      // A fresh account whose newest event is days old — the only stale one
      // at this instant (earlier tests' reconciliations reset their windows).
      const staleId = await insertBareUser(db, 'stale-fetch@example.com')
      await applyBillingEvent(
        { db: db.db, provider, log: () => {} },
        JSON.parse(
          subscriptionUpdated({
            eventId: 'ntf_stale_fetch',
            occurredAt: '2026-07-01T00:00:00Z',
            accountId: staleId,
          }),
        ),
      )
      const failing = (async (): Promise<Response> => {
        throw new Error('ECONNREFUSED')
      }) as typeof fetch
      const alerts = new LogAlerts(() => {})
      const result = await runBillingReconcile(
        { db: db.db, alerts, log: () => {}, apiKey: API_KEY, webhookSecret: SECRET, fetchImpl: failing },
        { now: new Date('2026-07-07T04:15:00Z') },
      )
      // Every account whose newest event predates the window (the two
      // accounts the grace test reconciled at 07-05, plus the fresh stale
      // one) fails against the dead fetch — and every failure alerts.
      expect(result).toMatchObject({ checked: 3, reconciled: 0, failed: 3, skipped: 0 })
      expect(alerts.sent.map((alert) => alert.kind)).toContain('billing-reconcile-failed')
    })

    it('does nothing without an API key', async () => {
      const result = await runBillingReconcile(
        { db: db.db, alerts: new LogAlerts(() => {}), log: () => {} },
        { now: new Date('2026-07-06T04:15:00Z') },
      )
      expect(result).toEqual({ checked: 0, reconciled: 0, failed: 0, skipped: 0 })
    })
  })

  it('the deposit-credit marker never makes older provider events stale', async () => {
    const memberId = await insertBareUser(db, 'deposit-order@example.com')
    // The checkout route records the credit NOW (occurred_at = today)…
    await db.db.insert(billingEvents).values({
      eventId: `deposit-credit:${memberId}`,
      type: 'deposit-credit-applied',
      accountId: memberId,
      occurredAt: new Date(),
      payload: { depositDollars: 20 },
      appliedAt: new Date(),
    })
    // …and Paddle's subscription.created from the checkout moment (a hair
    // earlier, or retried late) must STILL apply — the credit is not
    // subscription state and must not set the ordering watermark.
    const outcome = await applyBillingEvent(
      { db: db.db, provider, log: () => {} },
      JSON.parse(
        subscriptionUpdated({
          eventId: 'ntf_after_deposit',
          occurredAt: new Date(Date.now() - 60_000).toISOString(),
          accountId: memberId,
          subscriptionId: 'sub_deposit_order',
        }),
      ),
    )
    expect(outcome).toBe('applied')
    const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.providerSubscriptionId, 'sub_deposit_order'))
    expect(sub?.accountId).toBe(memberId)
    expect(sub?.status).toBe('active')
  })

  describe('lapsed-backup integration (jobs/backup-lapse.ts, task 2.6)', () => {
    /** Seeds a subscriptions row the way the lapsed-backup sweep leaves it: stamped. */
    async function seedLapsedRow(accountIdFor: string, subscriptionId: string): Promise<void> {
      await db.db.insert(subscriptions).values({
        accountId: accountIdFor,
        provider: 'paddle',
        providerCustomerId: 'ctm_lapsed',
        providerSubscriptionId: subscriptionId,
        status: 'canceled',
        currentPeriodEnd: new Date('2026-07-20T00:00:00Z'),
        canceledAt: new Date('2026-07-20T00:00:00Z'),
        backupLapsedAt: new Date('2026-07-20T00:00:00Z'), // the sweep's stamp
      })
    }

    it('reactivation (active) through a webhook clears backup_lapsed_at', async () => {
      const reactivatedId = await insertBareUser(db, 'reactivated@example.com')
      await seedLapsedRow(reactivatedId, 'sub_reactivate')
      const outcome = await applyBillingEvent(
        { db: db.db, provider, log: () => {} },
        JSON.parse(
          subscriptionUpdated({
            eventId: 'ntf_reactivate',
            occurredAt: '2026-08-01T00:00:00Z',
            accountId: reactivatedId,
            subscriptionId: 'sub_reactivate',
            status: 'active',
            periodEnd: '2026-09-01T00:00:00Z',
          }),
        ),
      )
      expect(outcome).toBe('applied')
      const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.providerSubscriptionId, 'sub_reactivate'))
      expect(sub?.status).toBe('active')
      expect(sub?.backupLapsedAt).toBeNull() // a second lapse can be re-stamped cleanly
    })

    it('a non-reactivating status keeps the sweep stamp (the webhook never sets the column)', async () => {
      const keptId = await insertBareUser(db, 'lapse-kept@example.com')
      await seedLapsedRow(keptId, 'sub_lapse_keep')
      const outcome = await applyBillingEvent(
        { db: db.db, provider, log: () => {} },
        JSON.parse(
          subscriptionUpdated({
            eventId: 'ntf_lapse_keep',
            occurredAt: '2026-08-01T00:00:00Z',
            accountId: keptId,
            subscriptionId: 'sub_lapse_keep',
            status: 'past_due',
            periodEnd: '2026-07-20T00:00:00Z',
          }),
        ),
      )
      expect(outcome).toBe('applied')
      const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.providerSubscriptionId, 'sub_lapse_keep'))
      expect(sub?.backupLapsedAt).toEqual(new Date('2026-07-20T00:00:00Z')) // untouched
    })

    it('reconciliation ignores provider=internal marker rows — marker-only accounts still count as stale', async () => {
      const markerAccountId = await insertBareUser(db, 'internal-markers@example.com')
      await db.db.insert(subscriptions).values({
        accountId: markerAccountId,
        provider: 'paddle',
        providerCustomerId: 'ctm_markers',
        providerSubscriptionId: 'sub_markers',
        status: 'canceled',
        backupLapsedAt: new Date('2026-07-10T00:00:00Z'),
      })
      // The sweep's dedupe markers are FRESH — without the provider filter
      // in the staleness join, this account would look freshly synced and
      // never be reconciled.
      await db.db.insert(billingEvents).values([
        {
          eventId: 'backup-lapse:sub_markers',
          type: 'backup-lapse-email-marker',
          provider: 'internal',
          accountId: markerAccountId,
          occurredAt: new Date('2026-07-08T00:00:00Z'),
          payload: {},
          appliedAt: new Date('2026-07-08T00:00:00Z'),
        },
        {
          eventId: 'backup-deletion-warning:sub_markers',
          type: 'backup-deletion-warning-marker',
          provider: 'internal',
          accountId: markerAccountId,
          occurredAt: new Date('2026-07-08T00:30:00Z'),
          payload: {},
          appliedAt: new Date('2026-07-08T00:30:00Z'),
        },
      ])

      const alerts = new LogAlerts(() => {})
      const fetchImpl = fetchEntityByPath(200, (subscriptionId) => ({
        id: subscriptionId,
        status: 'active',
        customer_id: 'ctm_markers',
        current_billing_period: { starts_at: '2026-08-01T00:00:00Z', ends_at: '2026-09-01T00:00:00Z' },
      }))
      const result = await runBillingReconcile(
        { db: db.db, alerts, log: () => {}, apiKey: API_KEY, webhookSecret: SECRET, fetchImpl },
        { now: new Date('2026-07-08T04:15:00Z') },
      )
      expect(result.failed).toBe(0)
      expect(result.checked).toBeGreaterThanOrEqual(1)

      // THE assertion: the marker-only account WAS reconciled (a snapshot
      // row exists for it, applied). Without the provider='internal'
      // exclusion, its fresh markers would have suppressed this.
      const [snapshot] = await db.db
        .select()
        .from(billingEvents)
        .where(eq(billingEvents.eventId, `reconciliation:${markerAccountId}:2026-07-08T04:15:00.000Z`))
      expect(snapshot?.appliedAt).not.toBeNull()
      const [sub] = await db.db.select().from(subscriptions).where(eq(subscriptions.providerSubscriptionId, 'sub_markers'))
      expect(sub?.status).toBe('active')
    })
  })
})
