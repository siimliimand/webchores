/**
 * The Billing page's pure helpers (add-billing): the honest failure copy for
 * the pinned billing error codes and the no-billing-profile test that points
 * users at checkout instead of the portal. Plain Node — the page itself is a
 * thin renderer.
 */

import { describe, expect, test } from 'vitest'
import { ApiError } from './api'
import { checkoutErrorMessage, isNoBillingProfile, portalErrorMessage } from './billingPage'

describe('isNoBillingProfile', () => {
  test('true only for the portal 409 no-billing-profile answer', () => {
    expect(isNoBillingProfile(new ApiError('no-billing-profile (HTTP 409)', 409, 'no-billing-profile'))).toBe(true)
    expect(isNoBillingProfile(new ApiError('other (HTTP 409)', 409, 'other-code'))).toBe(false)
    expect(isNoBillingProfile(new ApiError('no-billing-profile (HTTP 502)', 502, 'no-billing-profile'))).toBe(false)
    expect(isNoBillingProfile(new Error('plain'))).toBe(false)
    expect(isNoBillingProfile(null)).toBe(false)
  })
})

describe('checkoutErrorMessage', () => {
  test('503 billing-not-configured is honest about the switch and that nothing was charged', () => {
    const message = checkoutErrorMessage(new ApiError('billing-not-configured (HTTP 503)', 503, 'billing-not-configured'))
    expect(message).toContain('not switched on yet')
    expect(message).toContain('Nothing was charged')
  })

  test('502 billing-provider-error quotes the provider detail and stays retryable', () => {
    const withDetails = checkoutErrorMessage(
      new ApiError('billing-provider-error (HTTP 502)', 502, 'billing-provider-error', { message: 'sandbox unreachable' }),
    )
    expect(withDetails).toContain('sandbox unreachable')
    expect(withDetails).toContain('retry')
    const bare = checkoutErrorMessage(new ApiError('billing-provider-error (HTTP 502)', 502, 'billing-provider-error'))
    expect(bare).not.toContain('undefined')
    expect(bare).toContain('retry')
  })

  test('anything else speaks for itself; non-Errors get a plain fallback', () => {
    expect(checkoutErrorMessage(new ApiError('boom (HTTP 500)', 500, 'internal-error'))).toContain('boom')
    expect(checkoutErrorMessage(new Error('socket hung up'))).toBe('socket hung up')
    expect(checkoutErrorMessage('junk')).toBe('Checkout could not be started.')
  })
})

describe('portalErrorMessage', () => {
  test('502 billing-provider-error quotes the provider detail; others speak for themselves', () => {
    expect(
      portalErrorMessage(new ApiError('billing-provider-error (HTTP 502)', 502, 'billing-provider-error', { message: 'portal mint failed' })),
    ).toContain('portal mint failed')
    expect(portalErrorMessage(new ApiError('boom (HTTP 500)', 500, 'internal-error'))).toContain('boom')
    expect(portalErrorMessage(undefined)).toBe('The portal could not be opened.')
  })
})
