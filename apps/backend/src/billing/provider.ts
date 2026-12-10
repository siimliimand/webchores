import type { BillingPriceGroup, SubscriptionStatus } from './types.js'

/**
 * The payment-provider seam (design decision 1 of add-billing). Paddle is
 * the merchant of record today; this interface keeps the choice swappable —
 * webhook routes and the checkout/portal endpoints are written against
 * THIS, never against Paddle shapes.
 *
 * Errors are typed: implementations throw BillingProviderError (a provider
 * outage, a bad response), never a raw fetch or parse failure, so callers
 * can catch one error kind.
 */

/**
 * A billing-provider failure, already flattened into a message: provider
 * outages, non-2xx API answers, malformed webhook payloads. `status` is
 * the provider HTTP status when one was received.
 */
export class BillingProviderError extends Error {
  readonly status: number | undefined
  readonly providerCode: string | undefined

  constructor(
    message: string,
    options: { status?: number; providerCode?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'BillingProviderError'
    this.status = options.status
    this.providerCode = options.providerCode
  }
}

export interface CheckoutUrlInput {
  /**
   * Existing provider customer id (e.g. Paddle `ctm_…`). Omit to have the
   * provider create the customer from `customerEmail` at checkout.
   */
  customerId?: string
  /** Customer email — used to create the provider customer when `customerId` is absent. */
  customerEmail: string
  /**
   * Account the checkout belongs to. Carried through the provider's
   * passthrough data so webhook events can be resolved back to the account
   * (string values only — a provider constraint).
   */
  accountId: string
  /** Price group being subscribed — echoed through the passthrough data onto later events. */
  priceGroup: BillingPriceGroup
  /** Provider price id for the chosen price group (from the PADDLE_PRICE_ID_* env vars). */
  priceId: string
  /** Where the provider sends the customer after payment (domain must be approved with the provider). */
  successUrl: string
  /**
   * One-time discount ids to apply at checkout — the pilot's deposit credit
   * (design decision 6). The route guarantees a credit is used once.
   */
  discountIds?: string[]
}

/** The subscription slice of a provider event — what upserts a `subscriptions` row. */
export interface NormalizedSubscription {
  providerSubscriptionId: string
  status: SubscriptionStatus
  currentPeriodEnd: Date | null
  /** When the subscription entered 'past_due' (provider-stamped, else derived from the event time). */
  pastSince: Date | null
  canceledAt: Date | null
  /** Price group from the checkout's passthrough data; null when unknown. */
  priceGroup: BillingPriceGroup | null
}

/** The transaction slice of a provider event — what records a paid invoice. */
export interface NormalizedTransaction {
  providerTransactionId: string
  providerCustomerId: string | null
  providerSubscriptionId: string | null
  /** Provider invoice id — the pilot-payment note key `provider:<invoice id>` (design decision 5). */
  invoiceId: string | null
  billedAt: Date | null
}

/** A provider event mapped onto one shape, whatever the provider is. */
export interface NormalizedEvent {
  /** Provider event id — the `billing_events.event_id` idempotency key. */
  id: string
  /** Provider event type, e.g. 'subscription.updated'. */
  type: string
  /** Provider timestamp — the ordering key for applying events. */
  occurredAt: Date
  /** Account the event belongs to (checkout passthrough); null when unresolvable. */
  accountId: string | null
  subscription: NormalizedSubscription | null
  transaction: NormalizedTransaction | null
}

export interface BillingProvider {
  /**
   * Mint a hosted-checkout URL for one price. Creates the customer when no
   * `customerId` exists. Returns only the URL — a return from checkout
   * never changes subscription state (webhooks are the only source,
   * design decision 5).
   */
  checkoutUrl(input: CheckoutUrlInput): Promise<string>
  /**
   * Mint a FRESH customer-portal URL (card changes, cancellation, invoices).
   * Portal URLs are single-use and short-lived — callers must mint one per
   * click and never store it.
   */
  portalUrl(customerId: string): Promise<string>
  /**
   * Cancel a subscription NOW (used by account deletion, design decision 8).
   * Idempotent: an already-canceled or unknown-at-the-provider subscription
   * resolves without error — a provider outage fails loudly instead.
   */
  cancelNow(subscriptionId: string): Promise<void>
  /**
   * Verify a webhook request against the provider's signature scheme over
   * the RAW body (never a re-serialized parse). False = forged or replayed
   * — reject without touching subscription state.
   */
  verifyWebhook(rawBody: string, headers: Record<string, string>): boolean
  /**
   * Map a verified provider event onto the normalized shape. Event types
   * this module does not model pass through with null slices (the route
   * still stores them); malformed envelopes throw BillingProviderError.
   */
  parseEvent(event: unknown): NormalizedEvent
}
