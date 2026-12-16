/**
 * The shared number reader (task 2.2 of add-condition-paths-tabs-and-google-files,
 * design decision 2). The builder and the interpreter use this one function, so
 * what the builder showed is what a run compares.
 *
 * It finds the single number in a text such as "1 299,00 €", ignoring spaces
 * (also the non-breaking kinds), the thousands sign, currency and units. A text
 * with no number, or with several ("10–20 €", "12.03.2024"), is not readable.
 * Pure: no DOM, no timers.
 */

export type DecimalSign = '.' | ','

export type NumberReading =
  | { ok: true; value: number }
  | { ok: false; reason: 'none' | 'several' | 'unclear' }

/** Spaces that may separate thousands: normal, non-breaking, narrow non-breaking, thin. */
const SPACE_CLASS = '[ \\u00a0\\u202f\\u2009]'
const SPACE_THOUSANDS = new RegExp(`(?<=\\d)${SPACE_CLASS}(?=\\d{3}(?!\\d))`, 'g')
const NUMBER_TOKEN = /\d+(?:[.,']\d+)*/g

/** Reads the one number in `text`, with `decimal` as the page's decimal sign (default "."). */
export function readNumber(text: string, decimal: DecimalSign = '.'): NumberReading {
  const joined = text.replace(SPACE_THOUSANDS, '')
  const matches = [...joined.matchAll(NUMBER_TOKEN)]
  if (matches.length === 0) return { ok: false, reason: 'none' }
  if (matches.length > 1) return { ok: false, reason: 'several' }
  const match = matches[0]!
  const token = match[0]
  const index = match.index ?? 0

  const thousands = decimal === '.' ? ',' : '.'
  let integerPart = token
  let fraction = ''
  const decimalAt = token.lastIndexOf(decimal)
  if (decimalAt !== -1) {
    integerPart = token.slice(0, decimalAt)
    fraction = token.slice(decimalAt + 1)
    // The decimal sign is used once, and never inside the part before it.
    if (integerPart.includes(decimal) || fraction.includes(thousands) || fraction.includes("'")) {
      return { ok: false, reason: 'unclear' }
    }
  }
  const groups = integerPart.split(new RegExp(`[${thousands === '.' ? '\\.' : ','}']`))
  if (groups.length > 1) {
    const first = groups[0]!
    if (first.length < 1 || first.length > 3 || groups.slice(1).some((group) => group.length !== 3)) {
      return { ok: false, reason: 'unclear' }
    }
  }
  const value = Number(`${groups.join('')}${fraction === '' ? '' : `.${fraction}`}`)
  if (!Number.isFinite(value)) return { ok: false, reason: 'unclear' }

  const before = joined.slice(0, index)
  const minus = /(?:^|[^\p{L}\p{N}])[-−]$/u.test(before)
  return { ok: true, value: minus ? -value : value }
}

/**
 * True when the text holds one number whose reading depends on the decimal sign:
 * a single "," or "." followed by exactly three digits ("1,299", "1.299"). The
 * builder asks the user once in that case (design decision 2).
 */
export function decimalIsUnclear(text: string): boolean {
  const joined = text.replace(SPACE_THOUSANDS, '')
  const matches = [...joined.matchAll(NUMBER_TOKEN)]
  if (matches.length !== 1) return false
  return /^\d{1,3}[.,]\d{3}$/.test(matches[0]![0])
}
