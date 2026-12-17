/**
 * The wide list of money words (add-ai-judged-steps design decision 5): a
 * recorded step whose OWN name holds one gets the effect question, also when
 * no sent data was seen, so the user decides. What may never be answered
 * read-only is the much shorter list of clear payment buttons in
 * `lib/paymentNames.ts`.
 *
 * Matching is case-insensitive, on WHOLE phrases: `pay` does not match
 * `payload`, `paypal` or `copayment`, but `pre-pay` and `Wire funds` match.
 * The list is wide on purpose: one question too many costs a tap.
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
