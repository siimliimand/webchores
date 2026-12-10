import { describe, expect, it } from 'vitest'
import { PAST_DUE_GRACE_MS, entitlements, subscriptionGrantsSolo } from '../../src/billing/entitlements.js'
import type { EntitlementsInput, EntitlementsResult, SubscriptionState } from '../../src/billing/types.js'

/**
 * The entitlement truth table (design decision 2 of add-billing), pinned
 * ROW BY ROW with fixtures — pure, no DB. Every enforcement point calls
 * this one function, so these rows are the whole billing policy: a change
 * to any row must change a test here on purpose (same rule as the pilot
 * gate fixtures).
 */

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = new Date('2026-06-15T12:00:00Z')

const FULL = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
const NONE = { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }

function subscription(overrides: Partial<SubscriptionState> = {}): SubscriptionState {
  return {
    accountId: 'acc-1',
    provider: 'paddle',
    providerCustomerId: 'ctm_1',
    providerSubscriptionId: 'sub_1',
    status: 'active',
    currentPeriodEnd: new Date(NOW.getTime() + 15 * DAY_MS),
    pastSince: null,
    canceledAt: null,
    priceGroup: 'solo',
    ...overrides,
  }
}

function input(parts: Partial<EntitlementsInput> = {}): EntitlementsInput {
  return {
    account: { id: 'acc-1' },
    subscription: parts.subscription ?? null,
    pilot: parts.pilot ?? null,
    now: parts.now ?? NOW,
    enforced: parts.enforced ?? false,
  }
}

function decide(parts: Partial<EntitlementsInput>): EntitlementsResult {
  return entitlements(input(parts))
}

// The grace constant IS policy: past_due keeps Solo for exactly 7 days.
describe('PAST_DUE_GRACE_MS', () => {
  it('pins the past_due grace at 7 days', () => {
    expect(PAST_DUE_GRACE_MS).toBe(7 * DAY_MS)
  })
})

// ---------------------------------------------------------------------------
// enforced=false — the full set for everyone; the plan is only REPORTED.
// ---------------------------------------------------------------------------
describe('enforcement off: full set for every account, plan reported', () => {
  it('no subscription → free (reported) + full set', () => {
    expect(decide({ enforced: false })).toEqual({ plan: 'free', entitlements: FULL })
  })

  it('active subscription → solo (reported) + full set', () => {
    expect(decide({ enforced: false, subscription: subscription() })).toEqual({
      plan: 'solo',
      entitlements: FULL,
    })
  })

  it('pilot account → pilot + full set', () => {
    expect(decide({ enforced: false, pilot: { accountId: 'acc-1' } })).toEqual({
      plan: 'pilot',
      entitlements: FULL,
    })
  })

  it('pilot WITH an active subscription still reports pilot (pilot wins)', () => {
    expect(decide({ enforced: false, subscription: subscription(), pilot: { accountId: 'acc-1' } })).toEqual({
      plan: 'pilot',
      entitlements: FULL,
    })
  })

  it('a lapsed subscription (past_due 8 days) reports free even though the features still flow', () => {
    const lapsed = subscription({ status: 'past_due', pastSince: new Date(NOW.getTime() - 8 * DAY_MS) })
    expect(decide({ enforced: false, subscription: lapsed })).toEqual({ plan: 'free', entitlements: FULL })
  })
})

// ---------------------------------------------------------------------------
// enforced=true — the truth table of design decision 2, every row.
// ---------------------------------------------------------------------------
describe('enforcement on: the truth table', () => {
  it('no subscription → free + nothing', () => {
    expect(decide({ enforced: true })).toEqual({ plan: 'free', entitlements: NONE })
  })

  it('active → solo + full set', () => {
    expect(decide({ enforced: true, subscription: subscription() })).toEqual({
      plan: 'solo',
      entitlements: FULL,
    })
  })

  it('trialing → solo + full set', () => {
    const trialing = subscription({ status: 'trialing' })
    expect(decide({ enforced: true, subscription: trialing })).toEqual({
      plan: 'solo',
      entitlements: FULL,
    })
  })

  it('past_due fresh (3 days ago) → solo + full set (grace)', () => {
    const fresh = subscription({ status: 'past_due', pastSince: new Date(NOW.getTime() - 3 * DAY_MS) })
    expect(decide({ enforced: true, subscription: fresh })).toEqual({ plan: 'solo', entitlements: FULL })
  })

  it('past_due at exactly 7 days → still solo (grace is inclusive)', () => {
    const boundary = subscription({ status: 'past_due', pastSince: new Date(NOW.getTime() - PAST_DUE_GRACE_MS) })
    expect(decide({ enforced: true, subscription: boundary })).toEqual({ plan: 'solo', entitlements: FULL })
  })

  it('past_due 8 days → free + nothing (grace expired)', () => {
    const lapsed = subscription({ status: 'past_due', pastSince: new Date(NOW.getTime() - 8 * DAY_MS) })
    expect(decide({ enforced: true, subscription: lapsed })).toEqual({ plan: 'free', entitlements: NONE })
  })

  it('past_due with no past_since stamp → free + nothing (grace unverifiable)', () => {
    const unstamped = subscription({ status: 'past_due', pastSince: null })
    expect(decide({ enforced: true, subscription: unstamped })).toEqual({ plan: 'free', entitlements: NONE })
  })

  it('canceled with current_period_end in the future → solo + full set (cancel-at-period-end)', () => {
    const pending = subscription({ status: 'canceled', canceledAt: new Date(NOW.getTime() - DAY_MS) })
    expect(decide({ enforced: true, subscription: pending })).toEqual({ plan: 'solo', entitlements: FULL })
  })

  it('canceled with current_period_end in the past → free + nothing', () => {
    const ended = subscription({
      status: 'canceled',
      canceledAt: new Date(NOW.getTime() - 20 * DAY_MS),
      currentPeriodEnd: new Date(NOW.getTime() - 2 * DAY_MS),
    })
    expect(decide({ enforced: true, subscription: ended })).toEqual({ plan: 'free', entitlements: NONE })
  })

  it('canceled with current_period_end exactly now → free + nothing (period over)', () => {
    const boundary = subscription({
      status: 'canceled',
      currentPeriodEnd: NOW,
    })
    expect(decide({ enforced: true, subscription: boundary })).toEqual({ plan: 'free', entitlements: NONE })
  })

  it('canceled with no period end → free + nothing', () => {
    const unknown = subscription({ status: 'canceled', currentPeriodEnd: null })
    expect(decide({ enforced: true, subscription: unknown })).toEqual({ plan: 'free', entitlements: NONE })
  })

  it('paused → free + nothing (even with a period end still ahead)', () => {
    const paused = subscription({ status: 'paused' })
    expect(decide({ enforced: true, subscription: paused })).toEqual({ plan: 'free', entitlements: NONE })
  })

  it('pilot account → pilot + full set (pilots keep everything in either state)', () => {
    expect(decide({ enforced: true, pilot: { accountId: 'acc-1' } })).toEqual({
      plan: 'pilot',
      entitlements: FULL,
    })
  })

  it('pilot with a canceled expired subscription → still pilot + full set (pilot wins)', () => {
    const ended = subscription({
      status: 'canceled',
      currentPeriodEnd: new Date(NOW.getTime() - 2 * DAY_MS),
    })
    expect(decide({ enforced: true, subscription: ended, pilot: { accountId: 'acc-1' } })).toEqual({
      plan: 'pilot',
      entitlements: FULL,
    })
  })
})

// subscriptionGrantsSolo is the single predicate behind both the grant and
// the reported plan — pin its cross statuses directly.
describe('subscriptionGrantsSolo', () => {
  it('mirrors the enforced table: active/trialing yes, paused no', () => {
    expect(subscriptionGrantsSolo(subscription(), NOW)).toBe(true)
    expect(subscriptionGrantsSolo(subscription({ status: 'trialing' }), NOW)).toBe(true)
    expect(subscriptionGrantsSolo(subscription({ status: 'paused' }), NOW)).toBe(false)
  })

  it('past_due grant flips exactly at the 7-day boundary', () => {
    const inside = subscription({ status: 'past_due', pastSince: new Date(NOW.getTime() - PAST_DUE_GRACE_MS) })
    const outside = subscription({ status: 'past_due', pastSince: new Date(NOW.getTime() - PAST_DUE_GRACE_MS - 1) })
    expect(subscriptionGrantsSolo(inside, NOW)).toBe(true)
    expect(subscriptionGrantsSolo(outside, NOW)).toBe(false)
  })
})
