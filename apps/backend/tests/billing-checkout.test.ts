import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { billingEvents, pilotAccounts, subscriptions } from '../src/db/schema.js'
import { buildApp } from '../src/server.js'
import { BillingProviderError, type BillingProvider, type CheckoutUrlInput } from '../src/billing/index.js'
import { buildTestEnv, type TestApp } from './helpers/test-app.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createVerifiedAccount, type Account } from './helpers/sync-fixtures.js'

/**
 * Billing checkout + portal endpoints (add-billing task 2.4, session auth).
 * The billing provider is a capturing STUB injected through buildApp — the
 * route logic (price-group forcing, the once-only deposit credit, the 409
 * without a billing profile) is pinned here; the Paddle HTTP shapes are
 * pinned by tests/unit/paddle.test.ts.
 */

interface CapturingStub extends BillingProvider {
  checkoutCalls: CheckoutUrlInput[]
  portalCalls: string[]
  /** When set, the NEXT checkoutUrl call throws this (the provider-outage path). */
  failNextCheckoutWith: BillingProviderError | null
}

function stubProvider(): CapturingStub {
  const stub: CapturingStub = {
    checkoutCalls: [],
    portalCalls: [],
    failNextCheckoutWith: null,
    async checkoutUrl(input) {
      if (stub.failNextCheckoutWith) {
        const error = stub.failNextCheckoutWith
        stub.failNextCheckoutWith = null
        throw error
      }
      stub.checkoutCalls.push(input)
      return 'https://buy.example.com/checkout?_ptxn=stub'
    },
    async portalUrl(customerId) {
      stub.portalCalls.push(customerId)
      return 'https://portal.example.com/session'
    },
    async cancelNow() {},
    verifyWebhook() {
      return false
    },
    parseEvent(): never {
      throw new Error('not exercised by checkout tests')
    },
  }
  return stub
}

describe.skipIf(!hasTestDatabase)('billing checkout and portal', () => {
  let db: TestDatabase
  let app: TestApp
  let billingStub: CapturingStub
  let ada: Account

  beforeAll(async () => {
    db = await createTestDatabase('billing_checkout')
    billingStub = stubProvider()
    const handle = await buildApp({
      envSource: buildTestEnv(db, {
        PADDLE_PRICE_ID_SOLO: 'pri_solo',
        PADDLE_PRICE_ID_SOLO_PILOT: 'pri_pilot',
        PADDLE_DEPOSIT_DISCOUNT_ID: 'dsc_deposit',
      }),
      authRateLimit: false,
      billingProvider: billingStub,
    })
    app = handle as TestApp
    ada = await createVerifiedAccount(app, db, 'ada-checkout@example.com')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  async function makePilot(account: Account, depositDollars = 20): Promise<void> {
    await db.db.insert(pilotAccounts).values({
      accountId: account.userId,
      priceGroupSeen: 39,
      priceConverted: 39,
      depositDollars,
      depositPaidAt: new Date('2026-05-01T00:00:00Z'),
      pilotStartAt: new Date('2026-05-01T00:00:00Z'),
    })
  }

  function depositRow(account: Account) {
    return db.db
      .select()
      .from(billingEvents)
      .where(eq(billingEvents.eventId, `deposit-credit:${account.userId}`))
  }

  it('checkout and portal require a session', async () => {
    const checkout = await app.app.inject({ method: 'POST', url: '/api/v1/billing/checkout', payload: {} })
    expect(checkout.statusCode).toBe(401)
    const portal = await app.app.inject({ method: 'POST', url: '/api/v1/billing/portal' })
    expect(portal.statusCode).toBe(401)
  })

  it('checkout mints a Solo checkout at the default price group for a non-pilot', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: ada.sessionCookie },
      payload: {},
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ checkoutUrl: 'https://buy.example.com/checkout?_ptxn=stub' })

    const call = billingStub.checkoutCalls.at(-1)
    expect(call).toMatchObject({
      accountId: ada.userId,
      customerEmail: ada.email,
      priceGroup: 'solo',
      priceId: 'pri_solo',
      successUrl: 'http://localhost:3000/billing?checkout=returned', // the return shows "processing" only
    })
    expect(call?.discountIds).toBeUndefined()
    // No deposit row: the credit is a pilot-only mechanism.
    expect(await depositRow(ada)).toHaveLength(0)
  })

  it('the requested price group is honoured for a non-pilot', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: ada.sessionCookie },
      payload: { priceGroup: 'solo-pilot' },
    })
    expect(res.statusCode).toBe(200)
    expect(billingStub.checkoutCalls.at(-1)).toMatchObject({ priceGroup: 'solo-pilot', priceId: 'pri_pilot' })
  })

  it('a pilot is FORCED onto the pilot price group and the deposit credit applies exactly once', async () => {
    const pilot = await createVerifiedAccount(app, db, 'pilot-checkout@example.com')
    await makePilot(pilot)

    // First checkout: the body's priceGroup is IGNORED for pilots (they are
    // billed the group they saw — design decision 6) and the deposit
    // discount rides along.
    const first = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: pilot.sessionCookie },
      payload: { priceGroup: 'solo' },
    })
    expect(first.statusCode).toBe(200)
    expect(billingStub.checkoutCalls.at(-1)).toMatchObject({
      accountId: pilot.userId,
      priceGroup: 'solo-pilot',
      priceId: 'pri_pilot',
      discountIds: ['dsc_deposit'],
    })
    expect(await depositRow(pilot)).toHaveLength(1)

    // Second checkout: the credit cannot apply twice (spec) — the checkout
    // is re-created WITHOUT the discount, still at the pilot price group.
    const second = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: pilot.sessionCookie },
      payload: { priceGroup: 'solo' },
    })
    expect(second.statusCode).toBe(200)
    const secondCall = billingStub.checkoutCalls.at(-1)
    expect(secondCall).toMatchObject({ priceGroup: 'solo-pilot', priceId: 'pri_pilot' })
    expect(secondCall?.discountIds).toBeUndefined()
    expect(await depositRow(pilot)).toHaveLength(1) // still exactly one marker row
  })

  it('a failed checkout (provider outage) does NOT consume the deposit credit', async () => {
    const pilot = await createVerifiedAccount(app, db, 'pilot-outage@example.com')
    await makePilot(pilot)
    billingStub.failNextCheckoutWith = new BillingProviderError('Paddle API POST /transactions failed (HTTP 500)', {
      status: 500,
    })
    const down = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: pilot.sessionCookie },
      payload: {},
    })
    expect(down.statusCode).toBe(502)
    expect(down.json()).toMatchObject({ error: 'billing-provider-error' })
    // The claim rolled back with the failed checkout — the pilot's credit
    // survives for the retry.
    expect(await depositRow(pilot)).toHaveLength(0)

    const retry = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: pilot.sessionCookie },
      payload: {},
    })
    expect(retry.statusCode).toBe(200)
    expect(billingStub.checkoutCalls.at(-1)?.discountIds).toEqual(['dsc_deposit'])
    expect(await depositRow(pilot)).toHaveLength(1)
  })

  it('a pilot with a zero deposit checks out without any discount', async () => {
    const pilot = await createVerifiedAccount(app, db, 'pilot-nodeposit@example.com')
    await makePilot(pilot, 0)
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: pilot.sessionCookie },
      payload: {},
    })
    expect(res.statusCode).toBe(200)
    const call = billingStub.checkoutCalls.at(-1)
    expect(call).toMatchObject({ priceGroup: 'solo-pilot', priceId: 'pri_pilot' })
    expect(call?.discountIds).toBeUndefined()
    expect(await depositRow(pilot)).toHaveLength(0)
  })

  it('without a configured discount id a pilot still gets the pilot price (full price, honestly)', async () => {
    const unconfiguredStub = stubProvider()
    const unconfigured = await buildApp({
      envSource: buildTestEnv(db, {
        PADDLE_PRICE_ID_SOLO: 'pri_solo',
        PADDLE_PRICE_ID_SOLO_PILOT: 'pri_pilot',
        // PADDLE_DEPOSIT_DISCOUNT_ID deliberately unset
      }),
      authRateLimit: false,
      billingProvider: unconfiguredStub,
    })
    try {
      const pilot = await createVerifiedAccount(unconfigured as TestApp, db, 'pilot-nodisc@example.com')
      await makePilot(pilot)
      const res = await unconfigured.app.inject({
        method: 'POST',
        url: '/api/v1/billing/checkout',
        headers: { cookie: pilot.sessionCookie },
        payload: {},
      })
      expect(res.statusCode).toBe(200)
      const call = unconfiguredStub.checkoutCalls.at(-1)
      expect(call).toMatchObject({ priceGroup: 'solo-pilot', priceId: 'pri_pilot' })
      expect(call?.discountIds).toBeUndefined()
    } finally {
      await unconfigured.close()
    }
  })

  it('checkout answers 503 when no price is configured for the group', async () => {
    const unconfigured = await buildApp({
      envSource: buildTestEnv(db, { /* no price ids */ }),
      authRateLimit: false,
      billingProvider: stubProvider(),
    })
    try {
      const user = await createVerifiedAccount(unconfigured as TestApp, db, 'noprice@example.com')
      const res = await unconfigured.app.inject({
        method: 'POST',
        url: '/api/v1/billing/checkout',
        headers: { cookie: user.sessionCookie },
        payload: {},
      })
      expect(res.statusCode).toBe(503)
      expect(res.json()).toMatchObject({ error: 'billing-not-configured' })
    } finally {
      await unconfigured.close()
    }
  })

  it('an invalid body is a 400', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { cookie: ada.sessionCookie },
      payload: { priceGroup: 'team' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'validation-error' })
  })

  it('portal answers 409 with an honest message before the first checkout', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/portal',
      headers: { cookie: ada.sessionCookie },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({
      error: 'no-billing-profile',
      details: { message: 'no billing profile yet — start with checkout' },
    })
  })

  it('portal mints a fresh provider session for the stored customer', async () => {
    await db.db.insert(subscriptions).values({
      accountId: ada.userId,
      provider: 'paddle',
      providerCustomerId: 'ctm_ada',
      providerSubscriptionId: 'sub_ada',
      status: 'active',
    })
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/portal',
      headers: { cookie: ada.sessionCookie },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ portalUrl: 'https://portal.example.com/session' })
    expect(billingStub.portalCalls).toEqual(['ctm_ada'])
  })

  it('portal answers 409 while a subscriptions row exists but carries no customer id', async () => {
    const user = await createVerifiedAccount(app, db, 'nocustomer@example.com')
    await db.db.insert(subscriptions).values({
      accountId: user.userId,
      provider: 'paddle',
      providerCustomerId: null,
      providerSubscriptionId: 'sub_late',
      status: 'active',
    })
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/billing/portal',
      headers: { cookie: user.sessionCookie },
    })
    expect(res.statusCode).toBe(409)
  })
})
