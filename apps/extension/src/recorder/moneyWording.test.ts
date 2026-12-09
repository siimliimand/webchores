/**
 * Money-wording detection tests (task 3.3, detection half): every list
 * entry matches as a whole phrase, case-insensitively; the false-positive
 * guard keeps `pay` away from `payload`/`paypal`/`payment`.
 */

import { describe, expect, test } from 'vitest'
import { MONEY_WORDS, matchesMoneyWording } from './moneyWording'

describe('matchesMoneyWording', () => {
  test('every list entry matches itself', () => {
    for (const word of MONEY_WORDS) {
      expect(matchesMoneyWording([word])).toBe(true)
    }
  })

  test('case-insensitive, whitespace-tolerant', () => {
    expect(matchesMoneyWording(['Pay Now'])).toBe(true)
    expect(matchesMoneyWording(['CONFIRM PAYMENT'])).toBe(true)
    expect(matchesMoneyWording(['Please  place   order today'])).toBe(true)
  })

  test('the false-positive guard: pay does not match payload, paypal or payment', () => {
    expect(matchesMoneyWording(['payload'])).toBe(false)
    expect(matchesMoneyWording(['paypal'])).toBe(false)
    expect(matchesMoneyWording(['Payment history'])).toBe(false)
    expect(matchesMoneyWording(['copayment'])).toBe(false)
  })

  test('other glued words do not match either', () => {
    expect(matchesMoneyWording(['transferred'])).toBe(false)
    expect(matchesMoneyWording(['checkouts-widget'])).toBe(false)
    expect(matchesMoneyWording(['purchasehistory'])).toBe(false)
  })

  test('non-alphanumeric boundaries count as word boundaries', () => {
    expect(matchesMoneyWording(['pre-pay now'])).toBe(true)
    expect(matchesMoneyWording(['Transfer?'])).toBe(true)
    expect(matchesMoneyWording(['(checkout)'])).toBe(true)
  })

  test('plain non-money text does not match', () => {
    expect(matchesMoneyWording(['Download'])).toBe(false)
    expect(matchesMoneyWording(['Search'])).toBe(false)
    expect(matchesMoneyWording(['Monthly statements'])).toBe(false)
    expect(matchesMoneyWording([])).toBe(false)
  })

  test('any text in the iterable can trigger', () => {
    expect(matchesMoneyWording(['Statements', 'Account summary', 'BUY NOW'])).toBe(true)
  })
})
