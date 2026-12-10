import { and, eq, isNotNull, like, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { billingEvents, pilotAccounts, pilotPayments, subscriptions, user } from '../db/schema.js'
import type { BillingProvider, NormalizedEvent } from './provider.js'

/**
 * The event-application pipeline (add-billing tasks 2.3, design decision 5):
 * "Webhooks are the only source of subscription state" — every provider
 * event flows through THIS one function, whether it arrived on the webhook
 * route or was pulled from the provider's API by the daily reconciliation
 * job (jobs/billing-reconcile.ts wraps the fetched entity in a synthetic
 * `subscription.reconciled` envelope so it takes the same road).
 *
 * Guarantees, in order:
 *
 * 1. STORED ONCE — the row lands in `billing_events` keyed by the provider
 *    event id (UNIQUE). A second delivery of the same event hits the unique
 *    constraint and is answered `duplicate` — nothing is applied again
 *    (spec: "Event delivered twice → applied once and one payment is
 *    recorded").
 * 2. APPLIED IN ORDER — a subscription event OLDER than the newest applied
 *    subscription-family event of the same account is stored but never
 *    applied (`stale`): provider retries must not overwrite newer state
 *    with history. The watermark counts subscription-family events only
 *    (`subscription.*`, including the reconciler's synthetic rows) — the
 *    one-time `deposit-credit-applied` marker and the append-only pilot
 *    payment rows are not subscription state and must never suppress a
 *    late subscription event.
 * 3. IDEMPOTENT UNDER RETRY — the row is stored BEFORE it is applied.
 *    Processing that throws leaves `applied_at` null ("stored-but-unapplied"):
 *    the webhook route answers 500, Paddle redelivers, the unique constraint
 *    routes the retry into re-attempting the pending application.
 * 4. PAYMENTS APPEND ONCE — a paid transaction for a pilot account appends
 *    one `pilot_payments` row, guarded by its note (`provider:<invoice id>`,
 *    design decision 5): Paddle fires both transaction.paid AND
 *    transaction.completed for the same invoice, so the note is what keeps
 *    the gate report counting one payment.
 *
 * The pilot-payment amount and the provider customer id are read from the
 * RAW stored payload (`data.totals.total`, `data.customer_id`), because the
 * NormalizedEvent slices do not carry them and the provider interface must
 * not grow Paddle-specific fields. Both reads are pinned by the integration
 * tests (tests/billing-webhook.test.ts) against the documented Paddle
 * Billing shapes.
 */

export interface ApplyBillingEventDeps {
  db: Db
  /** Provider whose parseEvent maps the raw payload (tests pass a stub). */
  provider: BillingProvider
  log?: (line: string) => void
  /** Written onto `subscriptions.provider` for first-time rows. */
  providerName?: string
}

export interface ApplyBillingEventOptions {
  /**
   * Account the event belongs to, when the caller already knows it (the
   * reconciliation job reads it off the subscriptions row). Overrides any
   * account resolvable from the payload.
   */
  accountIdOverride?: string
}

/** What the pipeline decided. The webhook route maps every variant to 200. */
export type BillingEventOutcome =
  /** Stored AND applied (or a no-op event type — nothing to apply). */
  | 'applied'
  /** The event id was already stored AND applied — nothing done. */
  | 'duplicate'
  /** Stored but deliberately not applied: older than the applied watermark. */
  | 'stale'
  /** Stored but not applied: no account could be resolved (audit keeps it). */
  | 'unresolvable'

/** The event type the checkout route records when it applies the deposit credit (design decision 6). */
export const DEPOSIT_CREDIT_EVENT_TYPE = 'deposit-credit-applied'

/** Deterministic event id for the one-time deposit credit: unique per account. */
export function depositCreditEventId(accountId: string): string {
  return `deposit-credit:${accountId}`
}

/** True for the Postgres unique-violation SQLSTATE (the idempotency signal). Drizzle wraps driver errors, so the cause chain is checked too. */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; current !== null && current !== undefined && depth < 5; depth += 1) {
    if (
      typeof current === 'object' &&
      'code' in current &&
      (current as { code?: unknown }).code === '23505'
    ) {
      return true
    }
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `data.customer_id` off the raw payload (Paddle Billing) — see module doc. */
function readProviderCustomerId(payload: unknown): string | null {
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null
  const customerId = data === null ? null : data.customer_id
  return typeof customerId === 'string' && customerId.length > 0 ? customerId : null
}

/** Minor-units amount (Paddle sends "1539" for $15.39) or null when absent. */
function readMinorUnits(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value)
  return null
}

/**
 * Whole dollars for the pilot ledger, from the raw transaction payload:
 * `data.totals.total`, else the sum of `data.items[].totals.total`. Throws
 * when neither parses — a payment recorded at the wrong amount is worse
 * than a loud, retried failure (the row stays stored-but-unapplied).
 */
function readTransactionAmountDollars(payload: unknown): number {
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null
  const totals = data === null ? null : isRecord(data.totals) ? data.totals : null
  const total = totals === null ? null : readMinorUnits(totals.total)
  if (total !== null) return Math.round(total / 100)
  const items = data !== null && Array.isArray(data.items) ? data.items : []
  let sum = 0
  let sawAny = false
  for (const item of items) {
    if (!isRecord(item) || !isRecord(item.totals)) continue
    const itemTotal = readMinorUnits(item.totals.total)
    if (itemTotal !== null) {
      sawAny = true
      sum += itemTotal
    }
  }
  if (sawAny) return Math.round(sum / 100)
  throw new Error('billing event carries no parseable transaction total (data.totals.total)')
}

/**
 * `max(occurred_at)` comes back from a raw SQL aggregate as the driver's
 * string form of the timestamptz (drizzle does not map raw selections onto
 * Date like it does for typed columns) — normalize before comparing.
 */
function toDbDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Which account the event belongs to, in order: the caller's override (the
 * reconciliation job reads it off the subscriptions row), the checkout
 * passthrough (`custom_data.account_id`, normalized by the provider), or —
 * for transaction events, which name the SUBSCRIPTION rather than the
 * account — the subscriptions row that subscription id belongs to. A
 * candidate that is a plain user id must exist in the `user` table: events
 * for accounts this system does not know are stored with a null
 * `account_id`, never rejected (audit, design decision 5).
 */
async function resolveAccountId(db: Db, event: NormalizedEvent, override?: string): Promise<string | null> {
  if (override) {
    const [known] = await db.select({ id: user.id }).from(user).where(eq(user.id, override)).limit(1)
    if (known) return known.id
  }
  if (event.accountId) {
    const [known] = await db.select({ id: user.id }).from(user).where(eq(user.id, event.accountId)).limit(1)
    if (known) return known.id
  }
  const subscriptionId = event.transaction?.providerSubscriptionId
  if (subscriptionId) {
    const [row] = await db
      .select({ accountId: subscriptions.accountId })
      .from(subscriptions)
      .where(eq(subscriptions.providerSubscriptionId, subscriptionId))
      .limit(1)
    if (row) return row.accountId
  }
  return null
}

export async function applyBillingEvent(
  deps: ApplyBillingEventDeps,
  payload: unknown,
  options: ApplyBillingEventOptions = {},
): Promise<BillingEventOutcome> {
  const event = deps.provider.parseEvent(payload)
  const accountId = await resolveAccountId(deps.db, event, options.accountIdOverride)

  // 1. Store first — the UNIQUE event id is the idempotency key. A retry of
  //    an already-applied event is a plain duplicate; a retry of a
  //    stored-but-unapplied event (applied_at null from a failed pass) falls
  //    through to re-attempt the application.
  let storedId: string
  try {
    const [row] = await deps.db
      .insert(billingEvents)
      .values({
        eventId: event.id,
        type: event.type,
        accountId: accountId ?? null,
        occurredAt: event.occurredAt,
        payload: payload as Record<string, unknown>,
      })
      .returning({ id: billingEvents.id })
    if (!row) throw new Error('billing_events insert returned no row')
    storedId = row.id
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const [existing] = await deps.db
      .select({ id: billingEvents.id, appliedAt: billingEvents.appliedAt })
      .from(billingEvents)
      .where(eq(billingEvents.eventId, event.id))
      .limit(1)
    if (!existing) throw error
    if (existing.appliedAt !== null) return 'duplicate'
    storedId = existing.id
    deps.log?.(`[billing] re-attempting stored-but-unapplied event ${event.id} (${event.type})`)
  }

  // 2. Apply, then stamp the row. 'stale'/'unresolvable' rows keep
  //    applied_at null on purpose: the log line and the newer applied event
  //    they lost to carry the audit story (schema doc: "null = seen but not
  //    yet applied").
  const outcome = await applyResolved(deps, event, accountId, payload)
  if (outcome === 'applied') {
    await deps.db.update(billingEvents).set({ appliedAt: new Date() }).where(eq(billingEvents.id, storedId))
  }
  return outcome
}

/** The state-changing half: ordered, idempotent, guarded by the stored row. */
async function applyResolved(
  deps: ApplyBillingEventDeps,
  event: NormalizedEvent,
  accountId: string | null,
  rawPayload: unknown,
): Promise<BillingEventOutcome> {
  if (accountId === null) {
    deps.log?.(
      `[billing] event ${event.id} (${event.type}) stored unapplied: no resolvable account id in the payload`,
    )
    return 'unresolvable'
  }

  if (event.subscription !== null) {
    // Stale-subscription guard (design decision 5): provider retries must
    // not overwrite newer state with history. Watermark = newest APPLIED
    // subscription-family event of the account (reconciliation snapshots
    // included — they ARE provider state at their instant; deposit-credit
    // markers and payment rows excluded — they are not subscription state).
    const [watermark] = await deps.db
      .select({ newest: sql<string | null>`max(${billingEvents.occurredAt})` })
      .from(billingEvents)
      .where(
        and(
          eq(billingEvents.accountId, accountId),
          isNotNull(billingEvents.appliedAt),
          like(billingEvents.type, 'subscription.%'),
        ),
      )
    const newest = toDbDate(watermark?.newest ?? null)
    if (newest !== null && newest.getTime() > event.occurredAt.getTime()) {
      deps.log?.(
        `[billing] event ${event.id} (${event.type}) stored unapplied: older than the applied event of ${newest.toISOString()}`,
      )
      return 'stale'
    }

    await upsertSubscription(deps, event.subscription, accountId, readProviderCustomerId(rawPayload))
    return 'applied'
  }

  if (event.transaction !== null && (event.type === 'transaction.paid' || event.type === 'transaction.completed')) {
    await recordPilotPaymentIfPilot(deps, event, accountId, rawPayload)
    return 'applied'
  }

  // Other event types (customer.updated, ...) are stored and marked applied
  // — this module models nothing else about them, so there is nothing to apply.
  return 'applied'
}

/**
 * Upsert the account's ONE subscriptions row (account_id UNIQUE) from the
 * normalized slice. Column notes:
 * - past_since keeps the EARLIEST stamp while the row stays past_due
 *   (`coalesce`): the daily reconciliation re-derives it from fetch time,
 *   and an overwritten stamp would restart the 7-day grace forever
 *   (design risk 3).
 * - price_group/provider_customer_id keep the known value when the event
 *   carries none (`coalesce`) — unknown must not erase known.
 * - status, period, canceled_at and the subscription id are provider truth
 *   and overwrite unconditionally.
 * - backup_lapsed_at is cleared when a subscription event REACTIVATES the
 *   row (new status 'active'/'trialing'): the lapsed-backup sweep
 *   (jobs/backup-lapse.ts, design decision 7) stamps it when a paid period
 *   lapses and gates its warn/delete phases on it, so a customer who
 *   resubscribes must get the column reset — a second lapse can then be
 *   re-stamped cleanly instead of inheriting the old timestamp and being
 *   warned/deleted immediately. Any other status leaves the sweep's stamp
 *   untouched; this code never SETS the column.
 */
async function upsertSubscription(
  deps: ApplyBillingEventDeps,
  sub: NormalizedEvent['subscription'],
  accountId: string,
  providerCustomerId: string | null,
): Promise<void> {
  if (sub === null) return // unreachable (caller branch), narrows for TS
  const now = new Date()
  await deps.db
    .insert(subscriptions)
    .values({
      accountId,
      provider: deps.providerName ?? 'paddle',
      providerCustomerId,
      providerSubscriptionId: sub.providerSubscriptionId,
      status: sub.status,
      currentPeriodEnd: sub.currentPeriodEnd,
      pastSince: sub.pastSince,
      canceledAt: sub.canceledAt,
      priceGroup: sub.priceGroup,
    })
    .onConflictDoUpdate({
      target: subscriptions.accountId,
      set: {
        providerCustomerId: sql`coalesce(${providerCustomerId}, ${subscriptions.providerCustomerId})`,
        providerSubscriptionId: sub.providerSubscriptionId,
        status: sub.status,
        currentPeriodEnd: sub.currentPeriodEnd,
        pastSince: sql`case when ${sub.status} = 'past_due'
          then coalesce(${subscriptions.pastSince}, ${sub.pastSince})
          else ${sub.pastSince} end`,
        canceledAt: sub.canceledAt,
        priceGroup: sql`coalesce(${sub.priceGroup}, ${subscriptions.priceGroup})`,
        // Reactivation clears the lapse (design decision 7, see above):
        // active/trialing → NULL, any other status keeps the sweep's stamp.
        backupLapsedAt: sql`case when ${sub.status} in ('active', 'trialing')
          then null
          else ${subscriptions.backupLapsedAt} end`,
        updatedAt: now,
      },
    })
}

/**
 * Paid invoice on a pilot account → one `pilot_payments` row (design
 * decision 5): "A pilot account's paid invoice appends a pilot_payments row
 * (note: provider:<invoice id>), so the operator CLI and the webhook feed
 * one gate report." The note is the per-invoice guard: Paddle fires BOTH
 * transaction.paid and transaction.completed for one payment, and a
 * redelivered (or crashed-and-retried) event must not double-count in the
 * gate report. paidAt is the billed instant (else the event time), matching
 * what scripts/pilot-record.ts writes: whole dollars, append-only, no
 * corrects_payment_id.
 */
async function recordPilotPaymentIfPilot(
  deps: ApplyBillingEventDeps,
  event: NormalizedEvent,
  accountId: string,
  rawPayload: unknown,
): Promise<void> {
  const transaction = event.transaction
  if (transaction === null) return // unreachable (caller branch), narrows for TS
  const [pilot] = await deps.db
    .select({ accountId: pilotAccounts.accountId })
    .from(pilotAccounts)
    .where(eq(pilotAccounts.accountId, accountId))
    .limit(1)
  if (!pilot) return // not a pilot — transaction events change nothing else

  const amountDollars = readTransactionAmountDollars(rawPayload)
  const note =
    transaction.invoiceId !== null
      ? `provider:${transaction.invoiceId}`
      : `provider:${transaction.providerTransactionId}` // no invoice number yet — key on the transaction id
  const [already] = await deps.db
    .select({ id: pilotPayments.id })
    .from(pilotPayments)
    .where(and(eq(pilotPayments.accountId, accountId), eq(pilotPayments.note, note)))
    .limit(1)
  if (already) {
    deps.log?.(`[billing] transaction ${event.id} for account ${accountId}: payment ${note} already recorded`)
    return
  }
  await deps.db.insert(pilotPayments).values({
    accountId,
    amountDollars,
    paidAt: transaction.billedAt ?? event.occurredAt,
    note,
  })
}
