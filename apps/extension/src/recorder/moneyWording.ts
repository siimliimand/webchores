/**
 * Money-moving wording detection (task 3.3, detection half — design decision 5).
 *
 * An action whose target or page wording indicates paying, transferring,
 * ordering or confirming a purchase MUST stay a `write` step: the effect
 * question must not offer the read-only answer for it. This module is the
 * extendable word list + the pure matcher; the session agent applies it to
 * the captured step's nearby text / accessible name / button label.
 *
 * Matching is deliberately conservative and legible: case-insensitive
 * WHOLE-PHRASE matches on non-alphanumeric word boundaries, so `pay` does
 * not match `payload`, `paypal` or `copayment`, but `Pay now`, `pre-pay`,
 * `Submit payment` and `Wire funds` behave as the boundary rules imply.
 *
 * The list is deliberately WIDE (fix task 3.2, design decision 4 of
 * fix-offline-and-recorder-review): a false lock is loud and fixable by
 * re-recording, a missed one is silent — so a page that only shows a
 * "Payment history" link locking too is accepted, not a bug.
 */

export const MONEY_WORDS = [
  'pay',
  'transfer',
  'place order',
  'confirm payment',
  'checkout',
  'purchase',
  'buy now',
  'subscribe',
  // The widened phrasings (fix task 3.2): `payment` alone covers "Submit
  // payment", "Make a payment" and "Payment details" as whole words; the
  // multi-word phrases stay literal ("send money" needs both words).
  'payment',
  'send money',
  'wire',
  'pay bill',
  'donate',
] as const

/** True when any text contains any money word/phrase as whole words. */
export function matchesMoneyWording(texts: Iterable<string>): boolean {
  for (const text of texts) {
    if (typeof text !== 'string') continue
    const normalized = text.toLowerCase().replace(/\s+/g, ' ')
    for (const word of MONEY_WORDS) {
      if (containsPhrase(normalized, word)) return true
    }
  }
  return false
}

/** Escapes regex metacharacters so phrases like `buy now` stay literal. */
function escapeForRegex(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whole-phrase containment: the phrase must not be glued to an
 * alphanumeric character on either side (non-alphanumerics count as
 * boundaries, so `pre-pay` matches `pay`).
 */
function containsPhrase(normalizedText: string, phrase: string): boolean {
  const pattern = escapeForRegex(phrase)
  const boundary = new RegExp(`(^|[^a-z0-9])${pattern}([^a-z0-9]|$)`)
  return boundary.test(normalizedText)
}
