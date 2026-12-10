import { eq } from 'drizzle-orm'
import type { FastifyReply } from 'fastify'
import type { Db } from '../db/client.js'
import { pilotAccounts, subscriptions } from '../db/schema.js'
import { entitlements } from './entitlements.js'
import type { BillingPriceGroup, Entitlements, PlanName, SubscriptionState } from './types.js'
import { getEnv } from '../env.js'

/**
 * The DB half of the entitlement decision (change add-billing, task 2.5):
 * loads the account's `subscriptions` row and `pilot_accounts` row and hands
 * them to THE one pure `entitlements()` (design decision 2 — never a private
 * re-derivation). Every enforcement point (email worker, backup/restore,
 * attachments, Watch change lines, heartbeat reply) calls this one loader so
 * the reads stay identical everywhere. `enforced` is read per call (see
 * `billingEnforced`) — flipping BILLING_ENFORCED at launch (or via
 * `resetEnvCacheForTests()` in tests) takes effect on the next contact.
 */
export interface LoadedEntitlements {
  plan: PlanName
  entitlements: Entitlements
  /** BILLING_ENFORCED as read at call time — gates check this explicitly. */
  enforced: boolean
}

/** The subscriptions-row shape loadEntitlements selects (exactly the SubscriptionState columns). */
interface SubscriptionRow {
  accountId: string
  provider: string
  providerCustomerId: string | null
  providerSubscriptionId: string | null
  status: SubscriptionState['status']
  currentPeriodEnd: Date | null
  pastSince: Date | null
  canceledAt: Date | null
  priceGroup: string | null
}

/** Maps the selected row onto SubscriptionState (the pure function's input). */
function toSubscriptionState(row: SubscriptionRow): SubscriptionState {
  return {
    accountId: row.accountId,
    provider: row.provider,
    providerCustomerId: row.providerCustomerId,
    providerSubscriptionId: row.providerSubscriptionId,
    status: row.status,
    currentPeriodEnd: row.currentPeriodEnd,
    pastSince: row.pastSince,
    canceledAt: row.canceledAt,
    // The column is free text; anything outside the two price groups maps to
    // null (entitlements() never reads it — this keeps the type honest).
    priceGroup: row.priceGroup === 'solo' || row.priceGroup === 'solo-pilot' ? (row.priceGroup as BillingPriceGroup) : null,
  }
}

/**
 * Reads BILLING_ENFORCED per call. Primary source: `getEnv().BILLING_ENFORCED`
 * (the launch flip takes effect per contact once the env cache resets). In a
 * bare test fork — where the required DATABASE_URL/AUTH_SECRET/BASE_URL live
 * only in buildApp's envSource, never in process.env — the full parse throws
 * on unrelated missing keys; there the flag alone is read with env.ts's
 * semantics ('true' → on, anything else → off, the env default). Production
 * always takes the primary path: main.ts has already validated the full env
 * at boot, and the fallback would only ever fire on a misconfigured process.
 */
function billingEnforced(): boolean {
  try {
    return getEnv().BILLING_ENFORCED
  } catch {
    return process.env.BILLING_ENFORCED === 'true'
  }
}

/** Loads the account's plan + entitlements (see the module doc). */
export async function loadEntitlements(
  db: Db,
  accountId: string,
  now: Date = new Date(),
): Promise<LoadedEntitlements> {
  const [subscriptionRow] = await db
    .select({
      accountId: subscriptions.accountId,
      provider: subscriptions.provider,
      providerCustomerId: subscriptions.providerCustomerId,
      providerSubscriptionId: subscriptions.providerSubscriptionId,
      status: subscriptions.status,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      pastSince: subscriptions.pastSince,
      canceledAt: subscriptions.canceledAt,
      priceGroup: subscriptions.priceGroup,
    })
    .from(subscriptions)
    .where(eq(subscriptions.accountId, accountId))
    .limit(1)
  // A pilot row is existence-only for the decision (entitlements.ts reads
  // nothing else from it), so the probe selects the key alone.
  const [pilotRow] = await db
    .select({ accountId: pilotAccounts.accountId })
    .from(pilotAccounts)
    .where(eq(pilotAccounts.accountId, accountId))
    .limit(1)

  const enforced = billingEnforced()
  const result = entitlements({
    account: { id: accountId },
    subscription: subscriptionRow ? toSubscriptionState(subscriptionRow) : null,
    pilot: pilotRow ? { accountId: pilotRow.accountId } : null,
    now,
    enforced,
  })
  return { ...result, enforced }
}

/**
 * The entitlements a route/job can gate on (design decision 2). `hostedAi`
 * joins the gates in add-hosted-ai-drafting (task 2.3): the drafting relay
 * is the feature the entitlement has been waiting for.
 */
export type PlanGateEntitlement = 'emailNotices' | 'backup' | 'attachments' | 'watchEmails' | 'hostedAi'

/** The upgrade hint shown next to the refused action (device-sync spec: the device offers the upgrade path). */
const PLAN_REQUIRED_MESSAGES: Record<PlanGateEntitlement, string> = {
  emailNotices: 'Email notices need the Solo plan.',
  backup: 'Backup and restore need the Solo plan.',
  attachments: 'Attachments need the Solo plan.',
  watchEmails: 'Watch change lines need the Solo plan.',
  hostedAi: 'AI drafting through our hosted service needs the Solo plan.',
}

/**
 * THE plan-required feature answer (design decision 4: "402 is a feature
 * answer, not an auth failure"). Pinned wire shape the extension's 4.1
 * `plan-required` handling reads — the entitlement name rides the BODY's top
 * level, deliberately NOT wrapped in the HttpError `details` envelope:
 *
 * ```json
 * { "error": "plan-required", "entitlement": "backup", "message": "…" }
 * ```
 *
 * Unlike 401/410 this NEVER unpairs a device (device-sync spec "Plan answers
 * never unpair a device"): it only names the missing feature so the upgrade
 * link can appear next to the action that needs it.
 */
export async function planRequiredReply(reply: FastifyReply, entitlement: PlanGateEntitlement): Promise<void> {
  await reply.code(402).send({
    error: 'plan-required',
    entitlement,
    message: PLAN_REQUIRED_MESSAGES[entitlement],
  })
}
