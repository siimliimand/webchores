import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import type { Auth } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { billingEvents, pilotAccounts, subscriptions } from '../db/schema.js'
import {
  applyBillingEvent,
  depositCreditEventId,
  DEPOSIT_CREDIT_EVENT_TYPE,
  isUniqueViolation,
} from '../billing/apply-event.js'
import { BillingProviderError, type BillingPriceGroup, type BillingProvider } from '../billing/index.js'
import { httpError, parsedBody, requireUser, validateBody } from './helpers.js'

export interface BillingRoutesDeps {
  db: Db
  auth: Auth
  /** The provider seam (design decision 1) — server.ts injects Paddle from env; tests stub it. */
  provider: BillingProvider
  /** env.WEB_ORIGIN ?? env.BASE_URL — the checkout return target. */
  webOrigin: string
  /** env.PADDLE_PRICE_ID_SOLO — the public-listing price. */
  soloPriceId?: string
  /** env.PADDLE_PRICE_ID_SOLO_PILOT — the pilot-deposit price. */
  pilotPriceId?: string
  /**
   * env.PADDLE_DEPOSIT_DISCOUNT_ID — the fixed-amount provider discount
   * object that models the demand-test deposit (design decision 6). The
   * operator creates it once at the provider for the standard deposit
   * amount; unset, the credit is not offered and checkouts bill full price
   * (a warning is logged for pilots).
   */
  depositDiscountId?: string
}

const checkoutBodySchema = z.strictObject({
  priceGroup: z.enum(['solo', 'solo-pilot']).optional(),
})

type CheckoutBody = z.infer<typeof checkoutBodySchema>

/** The only billing return path the web app gets: it shows "processing" and NOTHING else. */
const CHECKOUT_RETURN_PATH = '/billing?checkout=returned'

/**
 * Billing routes (add-billing tasks 2.3/2.4):
 *
 * - POST /api/v1/billing/webhook — UNAUTHENTICATED but signature-verified.
 *   The provider's HMAC covers the EXACT raw request bytes, and Fastify's
 *   global JSON parser would re-serialize before any handler sees them, so
 *   the webhook registers inside its own plugin scope with a route-scoped
 *   content-type parser (`parseAs: 'string'`): the body stays the raw
 *   string, the handler verifies FIRST and JSON.parses afterwards. The
 *   global parser and every other route are untouched. Invalid signature →
 *   403 with no state change (Paddle retries non-2xx; a 403 makes a
 *   garbled body or a rotated secret retry later, which is what we want).
 *   State changes happen only through apply-event.ts (design decision 5 —
 *   webhooks are the only source; there is deliberately NO checkout-return
 *   "confirm" route: a return from checkout never changes state).
 *
 * - POST /api/v1/billing/checkout + /api/v1/billing/portal — SESSION auth
 *   (requireUser), thin wrappers that mint provider URLs. Checkout resolves
 *   the price group (pilots are FORCED onto the pilot price — design
 *   decision 6) and applies the one-time deposit credit; portal answers 409
 *   until the account has a provider customer id, because there is
 *   honestly nothing to manage before checkout.
 */
export function registerBillingRoutes(app: FastifyInstance, deps: BillingRoutesDeps): void {
  // --- webhook: encapsulated scope carries the raw-body parser ------------
  // (Paddle also signs over the raw bytes; parseAs 'string' hands the parser
  // result — the untouched string — to the handler as request.body.)
  app.register(async function billingWebhookScope(scope) {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
      done(null, body)
    })

    scope.post('/api/v1/billing/webhook', async (request, reply) => {
      const rawBody = typeof request.body === 'string' ? request.body : ''
      // Paddle sends a single-value signature header; the cast narrows the
      // IncomingHttpHeaders string[]-or-undefined union to what verify reads.
      const headers = request.headers as Record<string, string>
      if (!deps.provider.verifyWebhook(rawBody, headers)) {
        // 403 (not 400): Paddle retries non-2xx, so a body garbled in transit
        // or a just-rotated secret gets re-delivered instead of dropped.
        request.log.warn({ url: request.url }, 'billing webhook rejected: signature did not verify')
        return reply.code(403).send({ error: 'invalid-signature' })
      }
      let payload: unknown
      try {
        payload = JSON.parse(rawBody)
      } catch {
        // Signature valid but body not JSON: only possible for a malformed
        // event the provider itself sent — store nothing, let it retry.
        return reply.code(400).send({ error: 'bad-request' })
      }
      try {
        const result = await applyBillingEvent(
          { db: deps.db, provider: deps.provider, log: (line) => request.log.info(line) },
          payload,
        )
        return reply.code(200).send({ received: true, result })
      } catch (error) {
        // apply-event stores the event row BEFORE applying, so a processing
        // failure here leaves the row stored-but-unapplied (applied_at null
        // is exactly that marker). 500 makes Paddle retry; the retry hits
        // the unique event id and re-attempts the pending application.
        request.log.warn({ err: error, url: request.url }, 'billing webhook processing failed; the event stays stored-unapplied for retry')
        return reply.code(500).send({ error: 'internal-error' })
      }
    })
  })

  // --- checkout (task 2.4): session auth, mint a hosted-checkout URL ------
  app.post(
    '/api/v1/billing/checkout',
    { preValidation: [requireUser(deps), validateBody(checkoutBodySchema)] },
    async (request, reply) => {
      const accountId = request.account!.id
      const body = parsedBody<CheckoutBody>(request)

      const [pilot] = await deps.db
        .select()
        .from(pilotAccounts)
        .where(eq(pilotAccounts.accountId, accountId))
        .limit(1)
      // Pilots are FORCED onto the pilot-deposit price group (design decision
      // 6) — the $15/$39 group they saw stays a pilot-record fact
      // (price_group_seen / price_converted); the body's group is ignored.
      const priceGroup: BillingPriceGroup = pilot ? 'solo-pilot' : (body.priceGroup ?? 'solo')
      const priceId = priceGroup === 'solo' ? deps.soloPriceId : deps.pilotPriceId
      if (!priceId) {
        // Honest failure: charging the wrong (default) price silently would
        // be worse than a configured-this-away checkout.
        throw httpError(503, 'billing-not-configured', {
          message: `no price is configured for the ${priceGroup} group`,
        })
      }

      const [existingSubscription] = await deps.db
        .select({ providerCustomerId: subscriptions.providerCustomerId })
        .from(subscriptions)
        .where(eq(subscriptions.accountId, accountId))
        .limit(1)
      const customerId = existingSubscription?.providerCustomerId ?? undefined

      const mintCheckout = (discountIds?: string[]) =>
        deps.provider.checkoutUrl({
          customerId,
          customerEmail: request.account!.email,
          accountId,
          priceGroup,
          priceId,
          // The return shows "processing" only (design decision 5) — there is
          // no confirm endpoint and webhook delivery carries the real state.
          successUrl: `${deps.webOrigin}${CHECKOUT_RETURN_PATH}`,
          ...(discountIds !== undefined ? { discountIds } : {}),
        })

      try {
        let checkoutUrl: string
        // Hoisted for the transaction closure (TS narrowing does not reach
        // inside): the pilot's deposit facts that decide the credit.
        const depositDollars = pilot?.depositDollars ?? 0
        const priceGroupSeen = pilot ? pilot.priceGroupSeen : null
        const depositDiscountId = depositDollars > 0 && pilot ? deps.depositDiscountId : undefined
        if (depositDiscountId !== undefined) {
          // Deposit credit, design decision 6: applies ONCE per account. The
          // claim is the deterministic billing_events row (UNIQUE event id —
          // `deposit-credit:<accountId>`); the provider call happens INSIDE
          // the claim transaction so an outage rolls the claim back and the
          // pilot's credit is never consumed by a checkout that never
          // happened. A second checkout (or a concurrent one) loses the
          // insert race and re-mints WITHOUT the discount — still at the
          // pilot price group.
          checkoutUrl = await deps.db.transaction(async (tx) => {
            try {
              await tx.insert(billingEvents).values({
                eventId: depositCreditEventId(accountId),
                type: DEPOSIT_CREDIT_EVENT_TYPE,
                accountId,
                occurredAt: new Date(),
                payload: {
                  discountId: depositDiscountId,
                  depositDollars,
                  priceGroupSeen,
                },
                appliedAt: new Date(),
              })
            } catch (error) {
              if (!isUniqueViolation(error)) throw error
              request.log.info({ accountId }, 'deposit credit already applied once — checkout continues without it')
              return mintCheckout()
            }
            return mintCheckout([depositDiscountId])
          })
        } else {
          if (depositDollars > 0) {
            request.log.warn({ accountId }, 'pilot has a deposit but PADDLE_DEPOSIT_DISCOUNT_ID is not configured — checkout bills full price')
          }
          checkoutUrl = await mintCheckout()
        }
        return reply.code(200).send({ checkoutUrl })
      } catch (error) {
        if (error instanceof BillingProviderError) {
          return reply.code(502).send({ error: 'billing-provider-error', details: { message: error.message } })
        }
        throw error
      }
    },
  )

  // --- portal (task 2.4): fresh single-use provider session ---------------
  app.post('/api/v1/billing/portal', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const [existingSubscription] = await deps.db
      .select({ providerCustomerId: subscriptions.providerCustomerId })
      .from(subscriptions)
      .where(eq(subscriptions.accountId, request.account!.id))
      .limit(1)
    const customerId = existingSubscription?.providerCustomerId ?? null
    if (customerId === null) {
      // 409 (not 404): the account exists but has no billing profile yet —
      // the web app should offer checkout, and this is that honest answer.
      throw httpError(409, 'no-billing-profile', { message: 'no billing profile yet — start with checkout' })
    }
    try {
      const portalUrl = await deps.provider.portalUrl(customerId)
      return reply.code(200).send({ portalUrl })
    } catch (error) {
      if (error instanceof BillingProviderError) {
        return reply.code(502).send({ error: 'billing-provider-error', details: { message: error.message } })
      }
      throw error
    }
  })
}
