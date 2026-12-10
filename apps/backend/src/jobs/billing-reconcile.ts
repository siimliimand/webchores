import { and, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { billingEvents, subscriptions } from '../db/schema.js'
import { createPaddleProvider } from '../billing/paddle.js'
import { BillingProviderError, type BillingProvider } from '../billing/provider.js'
import { applyBillingEvent } from '../billing/apply-event.js'
import type { Alerts } from './alerts.js'

/**
 * Daily billing reconciliation (add-billing task 2.3, design risk 3:
 * "Webhook outage leaves state stale → a daily reconciliation pulls
 * subscription state for accounts with an event older than 24 hours").
 *
 * For every account whose subscriptions row's newest billing_event
 * occurred_at is older than 24 hours (or absent entirely), the CURRENT
 * subscription entity is fetched from the provider and pushed through the
 * SAME idempotent apply pipeline as webhook events (billing/apply-event.ts)
 * — wrapped in a synthetic `subscription.reconciled` envelope so
 * parseEvent's status/period/cancel mapping is reused, not re-implemented.
 *
 * The applied snapshot doubles as the staleness window reset: the next
 * webhook-outage sweep ignores the account until another 24 hours pass.
 * Correctness rests on the snapshot semantics — the fetch returns provider
 * state AS OF the fetch instant, so any provider event older than that
 * instant is genuinely stale and apply-event ignores it.
 *
 * Like every other worker (jobs/reconcile.ts conventions): business logic
 * lives in the exported run* function, failures NEVER throw out of the
 * worker — per-account failures go through the Alerts channel and the
 * sweep returns counts.
 */

/** How stale an account's newest event may get before it is reconciled (design risk 3). */
export const BILLING_STALE_AFTER_MS = 24 * 60 * 60 * 1000

const DEFAULT_API_BASE = 'https://api.paddle.com'

export interface BillingReconcileDeps {
  db: Db
  alerts: Alerts
  log: (line: string) => void
  /** env.PADDLE_API_KEY — unset, the sweep logs and does nothing (billing not wired up yet). */
  apiKey?: string
  /**
   * env.PADDLE_WEBHOOK_SECRET — only seeds the parse provider (the webhook
   * secret is never used here: nothing is verified, everything is fetched).
   */
  webhookSecret?: string
  /** Sandbox override (task 5.2); default is the production API base. */
  apiBaseUrl?: string
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch
}

export interface BillingReconcileOptions {
  now?: Date
  staleAfterMs?: number
}

export interface BillingReconcileResult {
  /** Accounts whose newest event was older than the staleness window. */
  checked: number
  /** Accounts whose provider state was fetched and applied. */
  reconciled: number
  /** Provider fetches or applications that failed (alerted, never thrown). */
  failed: number
  /** Accounts with no provider subscription id to fetch (nothing to pull yet). */
  skipped: number
}

export async function runBillingReconcile(
  deps: BillingReconcileDeps,
  options: BillingReconcileOptions = {},
): Promise<BillingReconcileResult> {
  const now = options.now ?? new Date()
  const staleAfterMs = options.staleAfterMs ?? BILLING_STALE_AFTER_MS
  const result: BillingReconcileResult = { checked: 0, reconciled: 0, failed: 0, skipped: 0 }

  if (!deps.apiKey) {
    deps.log('[jobs:billing-reconcile] PADDLE_API_KEY not set — sweep skipped')
    return result
  }

  // Accounts with a subscriptions row whose newest event is older than the
  // window (or with NO events at all — e.g. a row created by an early
  // checkout whose webhooks never arrived). Small scale (a pilot handful of
  // subscriptions): one grouped query, per-account fetch.
  //
  // The join counts ONLY real provider events (`provider = 'paddle'`): the
  // lapsed-backup sweep (jobs/backup-lapse.ts) writes dedupe marker rows
  // with provider 'internal' (backup-lapse-email-marker /
  // backup-deletion-warning-marker), and those must never make a lapsed
  // account look freshly synced — they are bookkeeping, not provider
  // contact. The filter lives in the JOIN condition, not a WHERE, so an
  // account carrying ONLY marker rows still gets a null max and is
  // reconciled (it has no provider events to stand on).
  const cutoff = new Date(now.getTime() - staleAfterMs)
  const staleAccounts = await deps.db
    .select({
      accountId: subscriptions.accountId,
      providerSubscriptionId: subscriptions.providerSubscriptionId,
      newestEventAt: sql<string | null>`max(${billingEvents.occurredAt})`,
    })
    .from(subscriptions)
    .leftJoin(
      billingEvents,
      and(eq(billingEvents.accountId, subscriptions.accountId), eq(billingEvents.provider, 'paddle')),
    )
    .groupBy(subscriptions.accountId, subscriptions.providerSubscriptionId)
    .having(sql`max(${billingEvents.occurredAt}) is null or max(${billingEvents.occurredAt}) < ${cutoff}`)

  result.checked = staleAccounts.length
  if (staleAccounts.length === 0) {
    deps.log('[jobs:billing-reconcile] no account is past the staleness window')
    return result
  }

  // A provider instance for parseEvent only — verification never happens on
  // this path (the webhook secret is unused here by construction).
  const parseProvider: BillingProvider = createPaddleProvider({
    apiKey: deps.apiKey,
    webhookSecret: deps.webhookSecret ?? '',
    apiBaseUrl: deps.apiBaseUrl,
    fetchImpl: deps.fetchImpl,
  })

  for (const account of staleAccounts) {
    if (!account.providerSubscriptionId) {
      result.skipped += 1
      deps.log(`[jobs:billing-reconcile] account ${account.accountId} has no provider subscription id — nothing to pull`)
      continue
    }

    let entity: Record<string, unknown>
    try {
      entity = await fetchSubscriptionEntity(deps, account.providerSubscriptionId)
    } catch (cause) {
      result.failed += 1
      await deps.alerts.alert({
        kind: 'billing-reconcile-failed',
        message: `billing reconciliation could not fetch subscription ${account.providerSubscriptionId} for account ${account.accountId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        details: { accountId: account.accountId, providerSubscriptionId: account.providerSubscriptionId },
      })
      continue
    }

    // Wrap the fetched entity as a synthetic provider event so it flows
    // through the same store → order-check → upsert pipeline as webhooks
    // (design decision 5 keeps ONE source of subscription state: this row).
    const envelope = {
      event_id: `reconciliation:${account.accountId}:${now.toISOString()}`,
      event_type: 'subscription.reconciled',
      occurred_at: now.toISOString(),
      data: entity,
    }
    try {
      const outcome = await applyBillingEvent(
        { db: deps.db, provider: parseProvider, log: deps.log },
        envelope,
        { accountIdOverride: account.accountId },
      )
      if (outcome === 'applied') {
        result.reconciled += 1
        deps.log(`[jobs:billing-reconcile] reconciled account ${account.accountId} from provider state`)
      } else {
        // 'duplicate' (same-instant rerun) / 'stale' / 'unresolvable' —
        // nothing failed, count it reconciled-but-quiet and keep the sweep
        // honest in the summary line below.
        result.reconciled += 1
        deps.log(`[jobs:billing-reconcile] account ${account.accountId} snapshot stored with outcome ${outcome}`)
      }
    } catch (cause) {
      result.failed += 1
      await deps.alerts.alert({
        kind: 'billing-reconcile-failed',
        message: `billing reconciliation could not apply provider state for account ${account.accountId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        details: { accountId: account.accountId, providerSubscriptionId: account.providerSubscriptionId },
      })
    }
  }

  deps.log(
    `[jobs:billing-reconcile] checked ${result.checked} stale account(s): ${result.reconciled} reconciled, ${result.failed} failed, ${result.skipped} skipped`,
  )
  return result
}

/** GET /subscriptions/{id} on plain fetch — errors flattened like paddle.ts's raw(). */
async function fetchSubscriptionEntity(deps: BillingReconcileDeps, subscriptionId: string): Promise<Record<string, unknown>> {
  const apiBase = (deps.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/$/, '')
  let response: Response
  try {
    response = await (deps.fetchImpl ?? globalThis.fetch)(`${apiBase}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { authorization: `Bearer ${deps.apiKey}` },
    })
  } catch (cause) {
    throw new BillingProviderError('Paddle GET subscription request failed', { cause })
  }
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    // Non-JSON bodies produce the typed error below.
  }
  if (!response.ok) {
    throw new BillingProviderError(`Paddle GET subscription failed (HTTP ${response.status})`, { status: response.status })
  }
  const data = typeof payload === 'object' && payload !== null && 'data' in payload ? (payload as { data: unknown }).data : null
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new BillingProviderError('Paddle GET subscription response carries no data object')
  }
  return data as Record<string, unknown>
}
