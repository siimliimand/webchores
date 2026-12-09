/**
 * Placeholder masking — pure classification and naming (task 2.7, design
 * decisions 6 and 7).
 *
 * NOTHING here touches storage. The capture script sends RAW values (except
 * from password fields, which never reach this module — the capture omits
 * the value of a sensitive field entirely, so a password cannot leak into
 * this code path); the recording SESSION applies `maskValue` when a step is
 * written and persists the returned `mapping` entry in the device-only
 * mapping store (owned by the session, not here).
 *
 * Placeholder names (`v1`, `v2`, …) are stable per recording: pass the
 * names already used in the recording to `createPlaceholderNamer` and the
 * counter continues past them without collisions.
 */

import type { InputType } from '@bwa/workflow-schema'

/**
 * Mints placeholder names. Injectable seam for tests and for continuing an
 * existing recording's numbering.
 */
export interface PlaceholderNamer {
  next(): string
}

/**
 * Creates a namer that yields `v1`, `v2`, … without colliding with
 * `existing`. The counter starts PAST the highest `v<n>` already taken, so
 * a recording that already used `v3` continues at `v4`.
 */
export function createPlaceholderNamer(existing: readonly string[] = []): PlaceholderNamer {
  const taken = new Set(existing)
  let counter = 0
  for (const name of existing) {
    const match = /^v(\d+)$/.exec(name)
    if (match !== null) counter = Math.max(counter, Number(match[1]))
  }
  return {
    next(): string {
      let name = `v${counter + 1}`
      while (taken.has(name)) {
        counter += 1
        name = `v${counter + 1}`
      }
      counter += 1
      taken.add(name)
      return name
    },
  }
}

/** `YYYY-MM` — the fixture portal's filter values and the month input's format. */
const ISO_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
] as const

/** `March 2026`, `Mar 2026`, `march`, `2026 March` — the fixture's month labels. */
const MONTH_NAME_PATTERNS = [
  /^(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)(?:\s+\d{4})?$/,
  /^\d{4}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)$/,
]

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** Integers, decimals, and thousands-separated forms (`1,234.56`). */
const NUMBER_PATTERNS = [
  /^[+-]?\d+(?:\.\d+)?$/,
  /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/,
]

/**
 * Classifies a raw captured value into the schema's INPUT_TYPES. Deliberate
 * v1 coverage (design decision 6 "to start"): month (ISO `YYYY-MM` or
 * month-name forms), email, number — everything else is honest `text`.
 * `date` is NOT classified yet: a `YYYY-MM-DD` value lands in `text` until
 * pilot recordings demand the split (design.md open question).
 */
export function classifyValue(raw: string): InputType {
  const value = raw.trim()
  if (value === '') return 'text'
  if (ISO_MONTH_PATTERN.test(value)) return 'month'
  const lowered = value.toLowerCase()
  if (MONTH_NAME_PATTERNS.some((pattern) => pattern.test(lowered))) return 'month'
  if (EMAIL_PATTERN.test(value)) return 'email'
  if (NUMBER_PATTERNS.some((pattern) => pattern.test(value))) return 'number'
  return 'text'
}

/** What `maskValue` returns: the placeholder to write into the step plus the mapping entry to persist. */
export type MaskedValue =
  | {
      /** The `{{name}}` the step's value becomes. */
      placeholderName: string
      /** The declared input type for the recording. */
      type: InputType
      /** The entry the device-only mapping store persists under `placeholderName`. */
      mapping: { value: string; type: InputType }
    }
  /** Empty values have nothing to replay — nothing to mask, nothing to store. */
  | { dropped: true }

/**
 * Masks one raw captured value: classifies it, mints a stable placeholder
 * name and returns the mapping entry for the device-only store. Password
 * fields never reach this module (the capture omits sensitive values).
 */
export function maskValue(raw: string, namer: PlaceholderNamer): MaskedValue {
  const value = raw.trim()
  if (value === '') return { dropped: true }
  const type = classifyValue(value)
  const placeholderName = namer.next()
  return { placeholderName, type, mapping: { value, type } }
}
