import { describe, expect, it } from 'vitest'
import { isClearPaymentName } from './paymentNames'

describe('isClearPaymentName', () => {
  it.each([
    'Pay', 'Payment', 'Checkout', 'Donate', 'Subscribe', 'Maksa',
    'Pay now', 'Pay bill', 'Place order', 'Confirm payment', 'Submit payment', 'Make payment', 'Make a payment', 'Send money',
    'Buy now', 'Confirm purchase', 'Complete purchase', 'Confirm order', 'Kinnita makse', 'Vormista ost',
  ])('matches the listed name "%s"', (name) => {
    expect(isClearPaymentName(name)).toBe(true)
    expect(isClearPaymentName(name.toUpperCase())).toBe(true)
  })

  it.each(['Pay €49', 'Pay 49 EUR', 'Pay $1,200.00', 'Pay (49 €)', 'Pay EUR 49', 'Pay: 49.00', 'Continue and pay €49', 'Maksa 49 €', 'Pay US$49', 'Pay A$49', 'Pay R$ 49', 'Pay kr 49', 'Pay 49 zł', 'Pay • €49', 'Pay | €49', 'Pay, €49', '€49 – Pay', 'Pay 1 250,00', 'Pay49 €', 'Donate €10', 'Checkout €49', 'Checkout 3', 'Checkout (2)'])('matches paying an amount: "%s"', (name) => {
    expect(isClearPaymentName(name)).toBe(true)
  })

  it.each(['→ Checkout', 'Pay\u00a0now', 'Pay\u200b now', '  Place \n order ', 'Pay now!', 'Yes, place order', 'Ｐａｙ now', 'Submit payment of €20'])('is not misled by signs and spaces: "%s"', (name) => {
    expect(isClearPaymentName(name)).toBe(true)
  })

  it.each([
    'Payment history', 'Payment specialist', 'Pay slips', 'Payslip', 'Payload', 'PayPal', 'Copayment', 'Payment due',
    'Subscribers', 'Unsubscribe', 'Checkout history', 'Order history', 'Place orders', 'Transfer list', 'Purchase ledger clerk',
    'Download PDF', 'Maksa uuring', 'Maksaamet', 'Maksekorraldused', 'Ostuajalugu', 'Repay', '',
    // Payroll names a period, not an amount; a question asks.
    'Holiday pay 2025', 'Download pay 06/2025', 'Sick pay 3 days', 'Pay 2024', 'Pay 06/2025', 'How do I make a payment?',
  ])('leaves "%s" alone', (name) => {
    expect(isClearPaymentName(name)).toBe(false)
  })

  it('takes a bare noun for a payment only on a button, and a bare name never on a choice', () => {
    expect(isClearPaymentName('Payment', 'plain')).toBe(false)
    expect(isClearPaymentName('Pay', 'plain')).toBe(true)
    expect(isClearPaymentName('Pay now', 'plain')).toBe(true)
    expect(isClearPaymentName('Pay', 'choice')).toBe(false)
    expect(isClearPaymentName('Place order', 'choice')).toBe(true)
  })
})
