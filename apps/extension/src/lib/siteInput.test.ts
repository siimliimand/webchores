import { expect, test } from 'vitest'
import { siteFromInput } from './siteInput'

test('siteFromInput takes a hostname or a pasted address, and nothing else', () => {
  expect(siteFromInput(' Stripe.com ')).toBe('stripe.com')
  expect(siteFromInput('https://invoice.stripe.com/i/1?x#hash')).toBe('invoice.stripe.com')
  expect(siteFromInput('stripe.com/i')).toBe('stripe.com')
  for (const bad of ['', 'stripe', '/invoices', 'not a site', 'javascript:alert(1)']) expect(siteFromInput(bad)).toBeNull()
})
