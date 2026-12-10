import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  BillingProviderError,
  type BillingProvider,
  type CheckoutUrlInput,
  type NormalizedEvent,
  type NormalizedSubscription,
  type NormalizedTransaction,
} from './provider.js'
import type { BillingPriceGroup, SubscriptionStatus } from './types.js'

/**
 * Paddle Billing (https://developer.paddle.com — REST v1) implementation of
 * BillingProvider, on plain fetch: no SDK dependency. Paddle is the
 * merchant of record (design decision 1) — it sells to the customer,
 * issues invoices and holds card data; we store ids and verified webhook
 * payloads only.
 */

const DEFAULT_API_BASE = 'https://api.paddle.com'

/** Webhook replay guard: a signature older/newer than this is rejected. */
const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000

export interface PaddleProviderConfig {
  /** API key — Bearer token (PADDLE_API_KEY). */
  apiKey: string
  /** Webhook destination secret, `pdl_ntfset_…` (PADDLE_WEBHOOK_SECRET), verbatim as the HMAC key. */
  webhookSecret: string
  /** Sandbox testing (task 5.2): pass 'https://sandbox-api.paddle.com'. */
  apiBaseUrl?: string
  /** Injectable fetch for tests; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch
}

/**
 * Paddle subscription status → our SubscriptionStatus. Paddle Billing uses
 * the same five values (active, trialing, past_due, canceled, paused); a
 * value outside the list is a typed error, never a silently-mapped string.
 */
const STATUS_BY_PADDLE_STATUS: Record<string, SubscriptionStatus> = {
  active: 'active',
  trialing: 'trialing',
  past_due: 'past_due',
  canceled: 'canceled',
  paused: 'paused',
}

const PRICE_GROUPS: BillingPriceGroup[] = ['solo', 'solo-pilot']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readDate(value: unknown): Date | null {
  const raw = readString(value)
  if (raw === null) return null
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? null : date
}

/** Parse `ts=<unix>;h1=<hex>` (h1 may repeat during secret rotation — any match verifies). */
function parseSignatureHeader(header: string): { ts: string; hashes: string[] } | null {
  let ts: string | undefined
  const hashes: string[] = []
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (name === 'ts' && value !== '') ts = value
    else if (name === 'h1' && value !== '') hashes.push(value)
  }
  if (ts === undefined || hashes.length === 0) return null
  return { ts, hashes }
}

/** The checkout passthrough we set at transaction creation (string values only — provider constraint). */
function readPassthrough(data: Record<string, unknown> | null): {
  accountId: string | null
  priceGroup: BillingPriceGroup | null
} {
  const customData = data !== null && isRecord(data.custom_data) ? data.custom_data : null
  const accountId = customData === null ? null : readString(customData.account_id)
  const rawGroup = customData === null ? null : readString(customData.price_group)
  const priceGroup = rawGroup !== null && (PRICE_GROUPS as string[]).includes(rawGroup)
    ? (rawGroup as BillingPriceGroup)
    : null
  return { accountId, priceGroup }
}

export function createPaddleProvider(config: PaddleProviderConfig): BillingProvider {
  const apiBase = (config.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/$/, '')

  /** Raw request — never throws; network failures surface at the caller as typed errors. */
  async function raw(method: 'POST', path: string, body: unknown): Promise<Response> {
    const fetchImpl = config.fetchImpl ?? globalThis.fetch
    try {
      return await fetchImpl(`${apiBase}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (cause) {
      throw new BillingProviderError(`Paddle API ${method} ${path} request failed`, { cause })
    }
  }

  /** POST and unwrap Paddle's `{ data: … }` envelope; non-2xx → typed error. */
  async function request(method: 'POST', path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await raw(method, path, body)
    let payload: unknown = null
    try {
      payload = await response.json()
    } catch {
      // Non-JSON error bodies still produce a typed error below.
    }
    if (!response.ok) {
      const errors = isRecord(payload) && Array.isArray(payload.errors) ? payload.errors : []
      const first = errors.find((entry) => isRecord(entry) && typeof entry.code === 'string')
      throw new BillingProviderError(`Paddle API ${method} ${path} failed (HTTP ${response.status})`, {
        status: response.status,
        providerCode: first === undefined ? undefined : (first as { code: string }).code,
      })
    }
    const data = isRecord(payload) ? payload.data : undefined
    if (!isRecord(data)) {
      throw new BillingProviderError(`Paddle API ${method} ${path} response carries no data object`)
    }
    return data
  }

  function parseSubscription(data: Record<string, unknown> | null, occurredAt: Date): NormalizedSubscription {
    const providerSubscriptionId = data === null ? null : readString(data.id)
    if (providerSubscriptionId === null) {
      throw new BillingProviderError('Paddle subscription event carries no data.id')
    }
    const paddleStatus = data === null ? null : readString(data.status)
    const status = paddleStatus === null ? undefined : STATUS_BY_PADDLE_STATUS[paddleStatus]
    if (status === undefined) {
      throw new BillingProviderError(`Paddle subscription ${providerSubscriptionId} has unknown status ${String(paddleStatus)}`)
    }
    const period = data !== null && isRecord(data.current_billing_period) ? data.current_billing_period : null
    // Paddle stamps the cancel time; a scheduled cancel-at-period-end (no
    // canceled_at yet) falls back to the scheduled change's effective date.
    const scheduledChange =
      data !== null && isRecord(data.scheduled_change) && data.scheduled_change.action === 'cancel'
        ? data.scheduled_change
        : null
    const canceledAt =
      readDate(data === null ? null : data.canceled_at) ??
      (scheduledChange === null ? null : readDate(scheduledChange.effective_at))
    return {
      providerSubscriptionId,
      status,
      currentPeriodEnd: period === null ? null : readDate(period.ends_at),
      // Paddle does not stamp past_due entry time on the entity; the
      // webhook route derives past_since from the event time.
      pastSince: status === 'past_due' ? occurredAt : null,
      canceledAt,
      priceGroup: readPassthrough(data).priceGroup,
    }
  }

  function parseTransaction(data: Record<string, unknown> | null): NormalizedTransaction {
    const providerTransactionId = data === null ? null : readString(data.id)
    if (providerTransactionId === null) {
      throw new BillingProviderError('Paddle transaction event carries no data.id')
    }
    return {
      providerTransactionId,
      providerCustomerId: readString(data === null ? null : data.customer_id),
      providerSubscriptionId: readString(data === null ? null : data.subscription_id),
      // invoice_number is the invoice identifier on automatically-collected transactions.
      invoiceId: readString(data === null ? null : data.invoice_number),
      billedAt: readDate(data === null ? null : data.billed_at) ?? readDate(data === null ? null : data.created_at),
    }
  }

  return {
    async checkoutUrl(input: CheckoutUrlInput): Promise<string> {
      // Paddle Billing has no "make me a checkout link" endpoint: a
      // transaction IS the checkout — its response carries checkout.url
      // (the default payment link with the transaction id appended). The
      // success URL overrides the approved domain the link points at; the
      // landing path is the default payment link configured in Paddle.
      const passthrough: Record<string, string> = { account_id: input.accountId, price_group: input.priceGroup }
      const body: Record<string, unknown> = {
        items: [{ price_id: input.priceId, quantity: 1 }],
        customer: input.customerId ?? { email: input.customerEmail },
        custom_data: passthrough,
        checkout: { url: input.successUrl },
      }
      if (input.discountIds !== undefined && input.discountIds.length > 0) {
        body.discount_ids = input.discountIds
      }
      const data = await request('POST', '/transactions', body)
      const checkout = isRecord(data.checkout) ? data.checkout : null
      const url = checkout === null ? null : readString(checkout.url)
      if (url === null) {
        throw new BillingProviderError('Paddle transaction response carries no checkout.url')
      }
      return url
    },

    async portalUrl(customerId: string): Promise<string> {
      const data = await request('POST', `/customers/${encodeURIComponent(customerId)}/portal-sessions`, undefined)
      const urls = isRecord(data.urls) ? data.urls : null
      const general = urls === null ? null : isRecord(urls.general) ? urls.general : null
      const url = general === null ? null : readString(general.overview)
      if (url === null) {
        throw new BillingProviderError('Paddle portal session response carries no urls.general.overview')
      }
      return url
    },

    async cancelNow(subscriptionId: string): Promise<void> {
      // 'immediately' (not the default next_billing_period): the only
      // caller is account deletion (design decision 8) — the account is
      // going away, so stop the subscription now. Idempotent by design:
      const response = await raw(
        'POST',
        `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
        { effective_from: 'immediately' },
      )
      if (response.ok) return
      let payload: unknown = null
      try {
        payload = await response.json()
      } catch {
        // fall through to the error cases
      }
      // Unknown at the provider = nothing left to cancel.
      if (response.status === 404) return
      // Already canceled = the idempotent repeat (Paddle answers 422 with a
      // cancellation-specific error; match on the code or the message).
      if (response.status === 422) {
        const errors = isRecord(payload) && Array.isArray(payload.errors) ? payload.errors : []
        const alreadyCanceled = errors.some((entry) => {
          if (!isRecord(entry)) return false
          const code = readString(entry.code)
          const message = readString(entry.message)
          return (code !== null && code.toLowerCase().includes('cancel')) ||
            (message !== null && message.toLowerCase().includes('cancel'))
        })
        if (alreadyCanceled) return
      }
      const errors = isRecord(payload) && Array.isArray(payload.errors) ? payload.errors : []
      const first = errors.find((entry) => isRecord(entry) && typeof entry.code === 'string')
      throw new BillingProviderError(
        `Paddle cancel failed for ${subscriptionId} (HTTP ${response.status})`,
        {
          status: response.status,
          providerCode: first === undefined ? undefined : (first as { code: string }).code,
        },
      )
    },

    verifyWebhook(rawBody: string, headers: Record<string, string>): boolean {
      // Paddle-Signature: `ts=<unix>;h1=<hex>` — HMAC-SHA256 over
      // `${ts}:${rawBody}`, keyed with the destination secret verbatim. The
      // RAW body is signed: a re-serialized parse would fail verification.
      const header = headers['paddle-signature'] ?? headers['Paddle-Signature'] ?? ''
      const parsed = parseSignatureHeader(header)
      if (parsed === null) return false
      const sentAtMs = Number(parsed.ts) * 1000
      if (!Number.isFinite(sentAtMs) || Math.abs(Date.now() - sentAtMs) > SIGNATURE_TOLERANCE_MS) {
        return false // replay guard: outside the tolerance window either way
      }
      const expected = createHmac('sha256', config.webhookSecret)
        .update(`${parsed.ts}:${rawBody}`, 'utf8')
        .digest('hex')
      const expectedBuf = Buffer.from(expected, 'utf8')
      return parsed.hashes.some((hash) => {
        const hashBuf = Buffer.from(hash, 'utf8')
        return hashBuf.length === expectedBuf.length && timingSafeEqual(hashBuf, expectedBuf)
      })
    },

    parseEvent(event: unknown): NormalizedEvent {
      const envelope = isRecord(event) ? event : null
      if (envelope === null) {
        throw new BillingProviderError('Paddle webhook body is not an object')
      }
      const id = readString(envelope.event_id)
      const type = readString(envelope.event_type)
      const occurredAt = readDate(envelope.occurred_at)
      if (id === null || type === null || occurredAt === null) {
        throw new BillingProviderError('Paddle webhook is missing event_id / event_type / occurred_at')
      }
      const data = isRecord(envelope.data) ? envelope.data : null
      const passthrough = readPassthrough(data)
      return {
        id,
        type,
        occurredAt,
        accountId: passthrough.accountId,
        subscription: type.startsWith('subscription.') ? parseSubscription(data, occurredAt) : null,
        transaction: type.startsWith('transaction.') ? parseTransaction(data) : null,
      }
    },
  }
}
