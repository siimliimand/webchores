import type {
  Entitlements,
  EntitlementsInput,
  EntitlementsResult,
  SubscriptionState,
} from './types.js'

/**
 * THE one entitlement decision (design decision 2 of add-billing). Every
 * enforcement point (email worker, backup/restore, attachments, Watch
 * change lines, heartbeat reply) calls this one function — never a private
 * re-derivation — so the truth table below is the whole policy, pinned row
 * by row by tests/unit/entitlements.test.ts. Pure: no db imports.
 *
 * Truth table (spec "Enforcement starts with the public launch" +
 * design decision 2):
 *
 * | pilot row | subscription                     | enforced | plan     | entitlements |
 * | --------- | -------------------------------- | -------- | -------- | ------------ |
 * | yes       | (anything)                       | off/on   | 'pilot'  | full set     |
 * | no        | (anything)                       | off      | reported | full set     |
 * | no        | active / trialing                | on       | 'solo'   | full set     |
 * | no        | past_due ≤ 7 days                | on       | 'solo'   | full set     |
 * | no        | canceled, period end in future   | on       | 'solo'   | full set     |
 * | no        | anything else (or no row)        | on       | 'free'   | none         |
 *
 * The plan is REPORTED when enforcement is off ("solo" when an active-ish
 * subscription exists, "free" otherwise) but never enforced — every account
 * keeps the full set until the public launch flips BILLING_ENFORCED.
 */

/** The full Solo/pilot feature set. */
const FULL_ENTITLEMENTS: Entitlements = {
  emailNotices: true,
  backup: true,
  attachments: true,
  watchEmails: true,
  hostedAi: true,
}

/** What an enforced 'free' account gets: ingest and heartbeats only (never gated). */
const NO_ENTITLEMENTS: Entitlements = {
  emailNotices: false,
  backup: false,
  attachments: false,
  watchEmails: false,
  hostedAi: false,
}

/** How long a 'past_due' subscription keeps Solo (design decision 2): 7 days from when it entered past_due. */
export const PAST_DUE_GRACE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Whether a subscription row currently carries Solo ("active-ish"): paid
 * and current, in a trial, within the past_due grace, or cancelled with the
 * paid period still ahead (cancel-at-period-end — access until the period
 * ends). This one predicate both grants Solo (enforced) and picks the
 * REPORTED plan (unenforced), so the plan never lies about the row.
 */
export function subscriptionGrantsSolo(subscription: SubscriptionState, now: Date): boolean {
  switch (subscription.status) {
    case 'active':
    case 'trialing':
      return true
    case 'past_due':
      // Grace window, inclusive of the exact 7th day. No pastSince stamp →
      // cannot verify the grace → no grant.
      return (
        subscription.pastSince !== null &&
        now.getTime() - subscription.pastSince.getTime() <= PAST_DUE_GRACE_MS
      )
    case 'canceled':
      // Cancel-at-period-end: paid through the current period. An ended
      // (or unknown) period grants nothing.
      return (
        subscription.currentPeriodEnd !== null &&
        subscription.currentPeriodEnd.getTime() > now.getTime()
      )
    case 'paused':
      return false
  }
}

export function entitlements(input: EntitlementsInput): EntitlementsResult {
  const { subscription, pilot, now, enforced } = input
  // Pilots keep the full set in either enforcement state (spec: "Pilot
  // accounts MUST keep all server features in either state") — and their
  // plan is 'pilot', never 'solo', whatever the subscription row says.
  if (pilot !== null) {
    return { plan: 'pilot', entitlements: FULL_ENTITLEMENTS }
  }
  const solo = subscription !== null && subscriptionGrantsSolo(subscription, now)
  if (!enforced) {
    // The plan is REPORTED, never enforced (spec: "Enforcement starts with
    // the public launch").
    return { plan: solo ? 'solo' : 'free', entitlements: FULL_ENTITLEMENTS }
  }
  return solo
    ? { plan: 'solo', entitlements: FULL_ENTITLEMENTS }
    : { plan: 'free', entitlements: NO_ENTITLEMENTS }
}
