/**
 * The Billing page's pure decision helpers (add-billing task 3.1) — the
 * page itself is a thin renderer, same split as runsPage.ts. The pinned
 * billing error codes get pinned, honest sentences (plain language, no
 * invented plan data); anything else speaks for itself. Plain-Node
 * testable.
 */

import { ApiError } from './api'

/**
 * True when POST /billing/portal answered `409 no-billing-profile`: the
 * account has never checked out, so there is honestly nothing to manage —
 * the page points at the upgrade section instead of showing an error.
 */
export function isNoBillingProfile(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 409 && cause.code === 'no-billing-profile'
}

/** The provider's `{ details: { message } }`, when it is a usable string. */
function detailsMessage(cause: ApiError): string | null {
  const details = cause.details as { message?: unknown } | undefined
  return typeof details?.message === 'string' && details.message !== '' ? details.message : null
}

/**
 * Copy for a failed checkout start. 503 means the price is not configured
 * on our side (the launch switch); 502 is the provider failing and may be
 * retried. Neither can have charged anything — the hosted checkout never
 * opened.
 */
export function checkoutErrorMessage(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.code === 'billing-not-configured') {
      return 'Online checkout is not switched on yet on our side, so the plan cannot be bought right now. Nothing was charged — please try again later.'
    }
    if (cause.code === 'billing-provider-error') {
      const provider = detailsMessage(cause)
      return provider === null
        ? 'The payment provider could not start checkout. Nothing was charged — you can retry.'
        : `The payment provider could not start checkout (the provider said: ${provider}). Nothing was charged — you can retry.`
    }
    return cause.message
  }
  return cause instanceof Error ? cause.message : 'Checkout could not be started.'
}

/**
 * Copy for a failed portal open. The expected 409 (no billing profile yet)
 * is handled separately by the page and is not an error; 502 is the
 * provider failing and may be retried.
 */
export function portalErrorMessage(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.code === 'billing-provider-error') {
      const provider = detailsMessage(cause)
      return provider === null
        ? 'The payment provider could not open its portal — you can retry.'
        : `The payment provider could not open its portal (the provider said: ${provider}) — you can retry.`
    }
    return cause.message
  }
  return cause instanceof Error ? cause.message : 'The portal could not be opened.'
}
