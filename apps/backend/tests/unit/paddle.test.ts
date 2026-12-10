import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createPaddleProvider } from '../../src/billing/paddle.js'
import { BillingProviderError } from '../../src/billing/provider.js'

/**
 * Paddle provider unit tests (add-billing task 2.2) — fully offline.
 * Signature fixtures are computed for real with node:crypto; the API calls
 * (checkout / portal / cancel) run against an injected fetch and pin the
 * exact request/response shapes the routes build on.
 */

const SECRET = 'pdl_ntfset_test_secret'
const provider = createPaddleProvider({ apiKey: 'pdl_api_key', webhookSecret: SECRET })

/** Compute a REAL Paddle-Signature value: ts=<unix>;h1=<hmac-sha256(ts:body)> hex. */
function signatureFor(tsSeconds: number, rawBody: string, secret: string = SECRET): string {
  const digest = createHmac('sha256', secret).update(`${tsSeconds}:${rawBody}`, 'utf8').digest('hex')
  return `ts=${tsSeconds};h1=${digest}`
}

function tsNow(offsetSeconds = 0): number {
  return Math.floor(Date.now() / 1000) + offsetSeconds
}

const SUBSCRIPTION_UPDATED = JSON.stringify({
  event_id: 'ntf_01h',
  event_type: 'subscription.updated',
  occurred_at: '2026-06-15T12:00:00Z',
  data: {
    id: 'sub_01h',
    status: 'active',
    customer_id: 'ctm_01h',
    custom_data: { account_id: 'acc-1', price_group: 'solo' },
    current_billing_period: { starts_at: '2026-06-01T00:00:00Z', ends_at: '2026-07-01T00:00:00Z' },
    canceled_at: null,
  },
})

describe('paddle.verifyWebhook', () => {
  it('accepts a valid signature over the raw body', () => {
    const headers = { 'paddle-signature': signatureFor(tsNow(), SUBSCRIPTION_UPDATED) }
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, headers)).toBe(true)
  })

  it('accepts any h1 during secret rotation (two h1 values, one valid)', () => {
    const rotated = signatureFor(tsNow(), SUBSCRIPTION_UPDATED, 'pdl_ntfset_old_secret')
    const header = `${rotated};h1=${signatureFor(tsNow(), SUBSCRIPTION_UPDATED).split('h1=')[1]}`
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': header })).toBe(true)
  })

  it('rejects a forged signature (signed a different body)', () => {
    const header = signatureFor(tsNow(), '{"tampered":true}')
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': header })).toBe(false)
  })

  it('rejects a signature made with the wrong secret', () => {
    const header = signatureFor(tsNow(), SUBSCRIPTION_UPDATED, 'pdl_ntfset_wrong')
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': header })).toBe(false)
  })

  it('rejects a tampered body even with an intact header', () => {
    const header = signatureFor(tsNow(), SUBSCRIPTION_UPDATED)
    expect(provider.verifyWebhook(`${SUBSCRIPTION_UPDATED} `, { 'paddle-signature': header })).toBe(false)
  })

  it('rejects a stale ts beyond the 5-minute replay tolerance (valid hmac, old ts)', () => {
    const header = signatureFor(tsNow(-6 * 60), SUBSCRIPTION_UPDATED)
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': header })).toBe(false)
  })

  it('rejects a ts in the future beyond the tolerance', () => {
    const header = signatureFor(tsNow(6 * 60), SUBSCRIPTION_UPDATED)
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': header })).toBe(false)
  })

  it('rejects malformed headers: no ts, no h1, or garbage', () => {
    const fresh = tsNow()
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': `h1=${'a'.repeat(64)}` })).toBe(false)
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': `ts=${fresh}` })).toBe(false)
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, { 'paddle-signature': 'garbage' })).toBe(false)
    expect(provider.verifyWebhook(SUBSCRIPTION_UPDATED, {})).toBe(false)
  })
})

describe('paddle.parseEvent — subscription events', () => {
  it('maps subscription.updated onto the normalized shape', () => {
    const event = provider.parseEvent(JSON.parse(SUBSCRIPTION_UPDATED))
    expect(event.id).toBe('ntf_01h')
    expect(event.type).toBe('subscription.updated')
    expect(event.occurredAt).toEqual(new Date('2026-06-15T12:00:00Z'))
    expect(event.accountId).toBe('acc-1')
    expect(event.transaction).toBeNull()
    expect(event.subscription).toEqual({
      providerSubscriptionId: 'sub_01h',
      status: 'active',
      currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
      pastSince: null,
      canceledAt: null,
      priceGroup: 'solo',
    })
  })

  it('maps the Paddle status vocabulary 1:1 (active, trialing, past_due, canceled, paused)', () => {
    for (const paddleStatus of ['active', 'trialing', 'past_due', 'canceled', 'paused'] as const) {
      const event = provider.parseEvent({
        event_id: 'ntf_x',
        event_type: 'subscription.updated',
        occurred_at: '2026-06-15T12:00:00Z',
        data: { id: 'sub_x', status: paddleStatus },
      })
      expect(event.subscription?.status).toBe(paddleStatus)
    }
  })

  it('subscription.past_due derives past_since from the event time (provider has no stamp)', () => {
    const event = provider.parseEvent({
      event_id: 'ntf_pd',
      event_type: 'subscription.past_due',
      occurred_at: '2026-06-15T12:00:00Z',
      data: { id: 'sub_pd', status: 'past_due', current_billing_period: { ends_at: '2026-06-10T00:00:00Z' } },
    })
    expect(event.subscription?.status).toBe('past_due')
    expect(event.subscription?.pastSince).toEqual(new Date('2026-06-15T12:00:00Z'))
  })

  it('subscription.canceled reads canceled_at', () => {
    const event = provider.parseEvent({
      event_id: 'ntf_c',
      event_type: 'subscription.canceled',
      occurred_at: '2026-06-15T12:00:00Z',
      data: { id: 'sub_c', status: 'canceled', canceled_at: '2026-06-10T08:00:00Z' },
    })
    expect(event.subscription?.status).toBe('canceled')
    expect(event.subscription?.canceledAt).toEqual(new Date('2026-06-10T08:00:00Z'))
  })

  it('a scheduled cancel-at-period-end (no canceled_at yet) falls back to the scheduled change', () => {
    const event = provider.parseEvent({
      event_id: 'ntf_sc',
      event_type: 'subscription.updated',
      occurred_at: '2026-06-15T12:00:00Z',
      data: {
        id: 'sub_sc',
        status: 'active',
        scheduled_change: { action: 'cancel', effective_at: '2026-07-01T00:00:00Z' },
      },
    })
    expect(event.subscription?.status).toBe('active')
    expect(event.subscription?.canceledAt).toEqual(new Date('2026-07-01T00:00:00Z'))
  })

  it('an unknown Paddle status is a typed error, never a silently-mapped string', () => {
    expect(() =>
      provider.parseEvent({
        event_id: 'ntf_bad',
        event_type: 'subscription.updated',
        occurred_at: '2026-06-15T12:00:00Z',
        data: { id: 'sub_bad', status: 'weird_status' },
      }),
    ).toThrow(BillingProviderError)
  })
})

describe('paddle.parseEvent — transaction events and passthrough', () => {
  it('maps transaction.paid onto the transaction slice (invoice id for the pilot payment note)', () => {
    const event = provider.parseEvent({
      event_id: 'ntf_pay',
      event_type: 'transaction.paid',
      occurred_at: '2026-06-15T12:00:00Z',
      data: {
        id: 'txn_01h',
        customer_id: 'ctm_01h',
        subscription_id: 'sub_01h',
        invoice_number: 'inv_01h',
        billed_at: '2026-06-15T11:59:00Z',
      },
    })
    expect(event.accountId).toBeNull()
    expect(event.subscription).toBeNull()
    expect(event.transaction).toEqual({
      providerTransactionId: 'txn_01h',
      providerCustomerId: 'ctm_01h',
      providerSubscriptionId: 'sub_01h',
      invoiceId: 'inv_01h',
      billedAt: new Date('2026-06-15T11:59:00Z'),
    })
  })

  it('transaction.completed maps the same way', () => {
    const event = provider.parseEvent({
      event_id: 'ntf_done',
      event_type: 'transaction.completed',
      occurred_at: '2026-06-15T12:00:00Z',
      data: { id: 'txn_02h', invoice_number: 'inv_02h' },
    })
    expect(event.transaction?.providerTransactionId).toBe('txn_02h')
    expect(event.transaction?.invoiceId).toBe('inv_02h')
    expect(event.transaction?.providerSubscriptionId).toBeNull()
  })

  it('unknown event types pass through with null slices (still stored, still idempotent)', () => {
    const event = provider.parseEvent({
      event_id: 'ntf_other',
      event_type: 'customer.updated',
      occurred_at: '2026-06-15T12:00:00Z',
      data: { id: 'ctm_01h', custom_data: { account_id: 'acc-7' } },
    })
    expect(event.id).toBe('ntf_other')
    expect(event.type).toBe('customer.updated')
    expect(event.accountId).toBe('acc-7')
    expect(event.subscription).toBeNull()
    expect(event.transaction).toBeNull()
  })

  it('a malformed envelope is a typed error', () => {
    expect(() => provider.parseEvent({ event_type: 'subscription.updated' })).toThrow(BillingProviderError)
    expect(() => provider.parseEvent('not-an-object')).toThrow(BillingProviderError)
    expect(() =>
      provider.parseEvent({ event_id: 'ntf_x', event_type: 'subscription.updated', occurred_at: 'nope' }),
    ).toThrow(BillingProviderError)
  })

  it('an unrecognized custom_data price group parses to null (route derives it from the price ids)', () => {
    const event = provider.parseEvent({
      event_id: 'ntf_pg',
      event_type: 'subscription.updated',
      occurred_at: '2026-06-15T12:00:00Z',
      data: { id: 'sub_pg', status: 'active', custom_data: { account_id: 'acc-1', price_group: '??' } },
    })
    expect(event.subscription?.priceGroup).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// API calls against an injected fetch: pin the request/response shapes.
// ---------------------------------------------------------------------------
type RecordedRequest = { url: string; init: RequestInit }

function fetchResponding(status: number, body: unknown): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    requests.push({ url: String(input), init: init ?? {} })
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { fetchImpl, requests }
}

describe('paddle.checkoutUrl / portalUrl / cancelNow', () => {
  it('checkoutUrl POSTs a transaction and returns its checkout.url', async () => {
    const { fetchImpl, requests } = fetchResponding(201, {
      data: { id: 'txn_new', status: 'ready', checkout: { url: 'https://buy.paddle.com/checkout?_ptxn=txn_new' } },
    })
    const payer = createPaddleProvider({
      apiKey: 'pdl_api_key',
      webhookSecret: SECRET,
      fetchImpl,
    })
    const url = await payer.checkoutUrl({
      customerEmail: 'pilot@example.com',
      accountId: 'acc-1',
      priceGroup: 'solo-pilot',
      priceId: 'pri_pilot',
      successUrl: 'https://app.example.com/billing',
      discountIds: ['dsc_deposit'],
    })
    expect(url).toBe('https://buy.paddle.com/checkout?_ptxn=txn_new')
    expect(requests[0]?.url).toBe('https://api.paddle.com/transactions')
    const body = JSON.parse(String(requests[0]?.init.body)) as Record<string, unknown>
    expect(body.items).toEqual([{ price_id: 'pri_pilot', quantity: 1 }])
    expect(body.customer).toEqual({ email: 'pilot@example.com' })
    expect(body.custom_data).toEqual({ account_id: 'acc-1', price_group: 'solo-pilot' })
    expect(body.checkout).toEqual({ url: 'https://app.example.com/billing' })
    expect(body.discount_ids).toEqual(['dsc_deposit'])
  })

  it('checkoutUrl with an existing customerId passes the id instead of the email', async () => {
    const { fetchImpl, requests } = fetchResponding(201, {
      data: { id: 'txn_new', checkout: { url: 'https://buy.paddle.com/x' } },
    })
    const payer = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl })
    await payer.checkoutUrl({
      customerId: 'ctm_01h',
      customerEmail: 'unused@example.com',
      accountId: 'acc-1',
      priceGroup: 'solo',
      priceId: 'pri_solo',
      successUrl: 'https://app.example.com/billing',
    })
    const body = JSON.parse(String(requests[0]?.init.body)) as Record<string, unknown>
    expect(body.customer).toBe('ctm_01h')
  })

  it('a transaction response without checkout.url is a typed error', async () => {
    const { fetchImpl } = fetchResponding(201, { data: { id: 'txn_draft', status: 'draft' } })
    const payer = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl })
    await expect(
      payer.checkoutUrl({
        customerEmail: 'x@example.com',
        accountId: 'acc-1',
        priceGroup: 'solo',
        priceId: 'pri',
        successUrl: 'https://app.example.com/billing',
      }),
    ).rejects.toThrow(BillingProviderError)
  })

  it('portalUrl mints a portal session and returns urls.general.overview', async () => {
    const { fetchImpl, requests } = fetchResponding(201, {
      data: { id: 'cpls_01h', urls: { general: { overview: 'https://customer-portal.paddle.com/cpl_x?token=t' } } },
    })
    const payer = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl })
    const url = await payer.portalUrl('ctm_01h')
    expect(url).toBe('https://customer-portal.paddle.com/cpl_x?token=t')
    expect(requests[0]?.url).toBe('https://api.paddle.com/customers/ctm_01h/portal-sessions')
  })

  it('cancelNow cancels immediately and treats a 422 already-canceled as success (idempotent)', async () => {
    const okFetch = fetchResponding(200, { data: { id: 'sub_1', status: 'canceled' } })
    const payer = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl: okFetch.fetchImpl })
    await expect(payer.cancelNow('sub_1')).resolves.toBeUndefined()
    expect(okFetch.requests[0]?.url).toBe('https://api.paddle.com/subscriptions/sub_1/cancel')
    expect(JSON.parse(String(okFetch.requests[0]?.init.body))).toEqual({ effective_from: 'immediately' })

    const repeat = fetchResponding(422, { errors: [{ code: 'already_canceled', message: 'Subscription has already been canceled' }] })
    const repeater = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl: repeat.fetchImpl })
    await expect(repeater.cancelNow('sub_1')).resolves.toBeUndefined()
  })

  it('cancelNow treats an unknown subscription (404) as success and other failures as typed errors', async () => {
    const gone = fetchResponding(404, { errors: [{ code: 'not_found', message: 'Not found' }] })
    const payer = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl: gone.fetchImpl })
    await expect(payer.cancelNow('sub_gone')).resolves.toBeUndefined()

    const outage = fetchResponding(500, { errors: [{ code: 'internal_error', message: 'Oops' }] })
    const failing = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl: outage.fetchImpl })
    await expect(failing.cancelNow('sub_1')).rejects.toThrow(BillingProviderError)
  })

  it('a network failure is a typed error, never a raw fetch rejection', async () => {
    const fetchImpl = (async (): Promise<Response> => {
      throw new Error('ECONNREFUSED')
    }) as typeof fetch
    const payer = createPaddleProvider({ apiKey: 'k', webhookSecret: SECRET, fetchImpl })
    await expect(payer.portalUrl('ctm_01h')).rejects.toThrow(BillingProviderError)
  })
})
