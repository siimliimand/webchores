/**
 * Plan and entitlement types (change add-billing). Plain data, no DB: the
 * entitlement function (entitlements.ts) is pure and its callers pass rows
 * in, exactly like the pilot module's input types. The schema declares its
 * own copy of SubscriptionStatus for the column $type — keep the two lists
 * in sync (same precedent as PriceGroup, declared in both places).
 */

/**
 * Plans (decision log 011). 'free' covers everything local with no
 * workflow cap; 'solo' sells what runs on our servers; 'pilot' is
 * operator-assigned (Solo features, billed as today).
 */
export type PlanName = 'free' | 'solo' | 'pilot'

/**
 * Price groups a checkout can bill at. 'solo' is the public-listing price
 * (PADDLE_PRICE_ID_SOLO); 'solo-pilot' is the pilot-deposit price
 * (PADDLE_PRICE_ID_SOLO_PILOT) — the price group the pilot saw at sign-up
 * (`pilot_accounts.price_group_seen`, the $15 / $39 groups), with their
 * `deposit_dollars` credited once against the first invoice (design
 * decision 6).
 */
export type BillingPriceGroup = 'solo' | 'solo-pilot'

/**
 * Provider subscription statuses the entitlement logic reads. Mirrors the
 * schema's SubscriptionStatus (the $type on subscriptions.status) — keep in
 * sync.
 */
export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'paused'

/**
 * The server-side features a plan can grant. Local runs are NEVER metered
 * (proposal): these gate only what runs on our servers. Account and
 * security emails are not an entitlement — they are never gated.
 */
export interface Entitlements {
  /** Workflow email notices (missed-run, offline, …) other than account/security emails. */
  emailNotices: boolean
  /** Backup and restore endpoints. */
  backup: boolean
  /** Run file attachments. */
  attachments: boolean
  /** Watch change-line emails. */
  watchEmails: boolean
  /** Hosted AI (part of Solo, decision 011 — ships later; granted, nothing consumes it yet). */
  hostedAi: boolean
}

/** What entitlements() reads from the account: its id (the Better Auth user id). */
export interface EntitlementsAccount {
  id: string
}

/** Minimal subscriptions-row shape. Null means no subscription — the free plan. */
export interface SubscriptionState {
  accountId: string
  provider: string
  providerCustomerId: string | null
  providerSubscriptionId: string | null
  status: SubscriptionStatus
  currentPeriodEnd: Date | null
  /** When the row entered 'past_due' — starts the ≤ 7-day grace window. */
  pastSince: Date | null
  canceledAt: Date | null
  priceGroup: BillingPriceGroup | null
}

/** Minimal pilot_accounts-row shape. Null means not a pilot. */
export interface PilotState {
  accountId: string
}

/**
 * Everything entitlements() needs — design decision 2's signature
 * `entitlements(account, subscription, pilot, now, enforced)` as one object.
 */
export interface EntitlementsInput {
  account: EntitlementsAccount
  subscription: SubscriptionState | null
  pilot: PilotState | null
  now: Date
  /** BILLING_ENFORCED. Off: full features for everyone, the plan is only reported. */
  enforced: boolean
}

export interface EntitlementsResult {
  plan: PlanName
  entitlements: Entitlements
}
