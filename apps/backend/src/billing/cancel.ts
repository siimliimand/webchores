import { eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { subscriptions } from '../db/schema.js'
import type { BillingProvider } from './provider.js'

/**
 * Cancels the account's subscription at the payment provider BEFORE any
 * account data is deleted (add-billing design decision 8; privacy-compliance
 * spec "Deleting an account cancels its subscription first"). The one
 * implementation injected everywhere deletion runs — the pg-boss worker
 * (jobs/register.ts), the dev/test inline path (routes/account.ts) and the
 * operator CLI (scripts/delete-account.ts) — so the three paths cannot drift.
 *
 * Contract the account-deletion job relies on:
 * - no `subscriptions` row, or one without a provider subscription id →
 *   resolves WITHOUT throwing (nothing to cancel);
 * - already-canceled or provider-unknown subscription → resolves without
 *   throwing (the idempotent `BillingProvider.cancelNow` contract) — a job
 *   retry after a successful cancel must not fail;
 * - provider outage / API failure → THROWS: the deletion job propagates the
 *   throw so pg-boss retries and NO data is deleted while charges could
 *   continue.
 *
 * Note this cancels but does not end access: with `status: 'canceled'` and a
 * future `current_period_end`, the entitlements function still grants Solo
 * until the period ends (cancel-at-period-end, billing spec).
 */
export async function cancelAtProvider(
  db: Db,
  accountId: string,
  provider: BillingProvider,
): Promise<void> {
  const [row] = await db
    .select({ providerSubscriptionId: subscriptions.providerSubscriptionId })
    .from(subscriptions)
    .where(eq(subscriptions.accountId, accountId))
    .limit(1)
  if (!row?.providerSubscriptionId) return
  await provider.cancelNow(row.providerSubscriptionId)
}
