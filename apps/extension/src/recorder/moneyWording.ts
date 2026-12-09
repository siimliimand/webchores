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
 * not match `payload` or `paypal`, but `Pay now`, `pre-pay` and `PAYMENT`
 * (via no word — `payment` is not in the list; add it when soak evidence
 * demands) behave as the boundary rules imply.
 */

export const MONEY_WORDS = ['pay', 'transfer', 'place order', 'confirm payment', 'checkout', 'purchase', 'buy now', 'subscribe'] as const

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
