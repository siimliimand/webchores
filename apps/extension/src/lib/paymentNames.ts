/**
 * The fixed list of clear payment buttons (add-ai-judged-steps, design
 * decision 2). A button whose OWN name is one of these is never pressed, not
 * while building, not in a run, and a recorded click on it stays locked,
 * whatever the AI or the user says. Everything less clear is judged by the AI
 * (building) or asked about (recordings).
 *
 * Plain text in, plain answer out: the recorder, the builder and the content
 * scripts all import it.
 */

/** Names that mean paying only when they are the whole name ("Payment history" is not a payment button). */
const WHOLE_VERBS: ReadonlySet<string> = new Set(['pay', 'donate', 'subscribe', 'maksa'])
/** These also name a page, a tab or a column, so they count only on something that is a button. */
const WHOLE_NOUNS: ReadonlySet<string> = new Set(['payment', 'checkout'])

/** Phrases that mean paying wherever they stand in the name. */
const PHRASES = [
  'pay now',
  'pay bill',
  'place order',
  'confirm payment',
  'submit payment',
  'make payment',
  'make a payment',
  'send money',
  'buy now',
  'confirm purchase',
  'complete purchase',
  'confirm order',
  'kinnita makse',
  'vormista ost',
] as const

const CURRENCY_CODES = 'eur|euro|euros|usd|gbp|sek|nok|dkk|pln|chf|czk|huf|ron|bgn|cad|aud|nzd|jpy|cny|inr|brl|kr|zł|rs|dollars?|pounds?'
/** "€", "US$", "R$", "EUR", "kr". */
const CURRENCY = `(?:(?:us|au|ca|nz|hk|sg|[acrs])?\\p{Sc}|(?:${CURRENCY_CODES})(?![\\p{L}\\p{N}]))`
/** "49", "49.00", "1,200.00", "1 250,00". */
const NUMBER = String.raw`(?:\d{1,3}(?:[\s.,'’]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?!\d)`
const SIGNS = '[^\\p{L}\\p{N}]*?'

/** "Pay €49", "Pay US$49", "Continue and pay | 49 EUR": the verb, then a currency or an amount in one. */
const PAY_CURRENCY = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:pay|maksa)(?![\\p{L}\\p{N}])${SIGNS}(?:${CURRENCY}|${NUMBER}\\s*${CURRENCY})`, 'u')
/** "Pay: 49.00" without a currency; "Pay 2024" and "Pay 06/2025" are periods, not amounts. */
const PAY_NUMBER = new RegExp(`^[^\\p{L}\\p{N}]*(?:pay|maksa)(?![\\p{L}\\p{N}])${SIGNS}(?!(?:19|20)\\d\\d(?!\\d))${NUMBER}(?!\\s*[/–-]\\s*\\d)`, 'u')
/** An amount with its currency, to read what is left: "€49 – Pay", "Donate €10", "Checkout 49 EUR". */
const AMOUNT = new RegExp(`${CURRENCY}\\s*${NUMBER}|${NUMBER}\\s*${CURRENCY}`, 'gu')
/** A small count behind the name, as on a basket: "Checkout 3". */
const BADGE = /^(.*\p{L})\s*\(?\d{1,2}\)?$/u
/** "How do I make a payment?" asks; it does not pay. */
const QUESTION = /^(?:how|what|when|where|why|who|which|kuidas|mis|millal|kus|miks)\s.*\?$/u

/** One spelling for look-alikes: case, full-width letters, hard spaces and characters that take no room. */
function normalize(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/[\p{Cf}]/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/** What carries the name: a button, something else that can be pressed, or a choice (a tab, a radio button). */
export type NameCarrier = 'button' | 'plain' | 'choice'

/** True when the element's own name is a clear payment phrase. Never pass text from near the element. */
export function isClearPaymentName(name: string, carrier: NameCarrier = 'button'): boolean {
  const text = normalize(name)
  if (text === '' || QUESTION.test(text)) return false
  if (PAY_CURRENCY.test(text) || PAY_NUMBER.test(text)) return true
  // Words only: "→ Checkout", "Pay now!" and "Place-order" read like the bare phrase.
  const wordsOf = (value: string): string => value.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const words = wordsOf(text)
  if (PHRASES.some((phrase) => ` ${words} `.includes(` ${phrase} `))) return true
  if (carrier === 'choice') return false
  const rest = wordsOf(text.replace(AMOUNT, ' '))
  return [words, rest, words.replace(BADGE, '$1')].some((bare) => WHOLE_VERBS.has(bare) || (carrier === 'button' && WHOLE_NOUNS.has(bare)))
}
