/**
 * The four bundled `transform` functions (task 3.6, done early with the
 * transform executor in task 3.2's scope).
 *
 * The schema fixes the vocabulary (`format_date`, `parse_number`, `regex`,
 * `table_lookup`) but not the argument shapes; these are the documented v1
 * shapes. Arguments arrive as plain strings — the machine interpolates
 * `{{placeholders}}` in string args with the run's inputs and variables
 * before calling `runTransform`, and coerces number/boolean args to strings.
 *
 * All functions are pure and calendar-only: no time zones, no DST — occurrence
 * and cron math lives in `@bwa/workflow-schema` (task 2.4), and time-relative
 * inputs resolve against the occurrence's due time before the run starts.
 *
 * A failing transform must fail its step (the run stops with a report), so
 * every failure is a named, message-carrying result — never a thrown error.
 */

import type { TransformFn } from '@bwa/workflow-schema'

export type TransformResult = { ok: true; value: string } | { ok: false; message: string }

const DATE_PARSE_FORMATS = ['ISO', 'YYYY-MM-DD', 'YYYY-MM', 'DD.MM.YYYY', 'MM/DD/YYYY'] as const
type DateParseFormat = (typeof DATE_PARSE_FORMATS)[number]

interface CalendarDate {
  year: number
  month: number // 1-based
  day: number
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

function parseDate(value: string, from: DateParseFormat): CalendarDate | null {
  switch (from) {
    case 'ISO': {
      const parsed = new Date(value)
      if (Number.isNaN(parsed.getTime())) return null
      return { year: parsed.getUTCFullYear(), month: parsed.getUTCMonth() + 1, day: parsed.getUTCDate() }
    }
    case 'YYYY-MM-DD': {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
      if (match === null) return null
      return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
    }
    case 'YYYY-MM': {
      const match = /^(\d{4})-(\d{2})$/.exec(value)
      if (match === null) return null
      return { year: Number(match[1]), month: Number(match[2]), day: 1 }
    }
    case 'DD.MM.YYYY': {
      const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value)
      if (match === null) return null
      return { year: Number(match[3]), month: Number(match[2]), day: Number(match[1]) }
    }
    case 'MM/DD/YYYY': {
      const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
      if (match === null) return null
      return { year: Number(match[3]), month: Number(match[1]), day: Number(match[2]) }
    }
  }
}

function formatDate(date: CalendarDate, to: string): string {
  return to
    .replace(/YYYY/g, pad(date.year, 4))
    .replace(/YY/g, pad(date.year % 100, 2))
    .replace(/MM/g, pad(date.month))
    .replace(/DD/g, pad(date.day))
}

/**
 * `format_date` — parse a date string and re-format it.
 * Args: `value` (required), `from` (input format, default `ISO`; one of
 * `ISO`, `YYYY-MM-DD`, `YYYY-MM`, `DD.MM.YYYY`, `MM/DD/YYYY`), `to`
 * (output pattern, default `YYYY-MM-DD`; tokens `YYYY`, `YY`, `MM`, `DD`).
 */
function format_date(args: Record<string, string>): TransformResult {
  const value = args['value']
  if (value === undefined || value === '') return { ok: false, message: 'arg "value" is required' }
  const from = args['from'] ?? 'ISO'
  if (!(DATE_PARSE_FORMATS as readonly string[]).includes(from)) {
    return { ok: false, message: `unknown "from" format "${from}"; supported: ${DATE_PARSE_FORMATS.join(', ')}` }
  }
  const date = parseDate(value, from as DateParseFormat)
  if (date === null) {
    return { ok: false, message: `cannot parse "${value}" as ${from}` }
  }
  if (date.month < 1 || date.month > 12 || date.day < 1 || date.day > 31) {
    return { ok: false, message: `"${value}" is not a real calendar date (${from})` }
  }
  return { ok: true, value: formatDate(date, args['to'] ?? 'YYYY-MM-DD') }
}

/**
 * `parse_number` — normalise a formatted number to a plain decimal string.
 * Args: `value` (required), `decimal` (`.` default, or `,`), `thousands`
 * (default: the other separator). Whitespace is ignored; digits are kept
 * verbatim apart from separator normalisation (no float round-trip, so no
 * precision surprises). Useful before comparisons or table lookups on
 * amounts from a page.
 */
function parse_number(args: Record<string, string>): TransformResult {
  const value = args['value']
  if (value === undefined || value === '') return { ok: false, message: 'arg "value" is required' }
  const decimal = args['decimal'] ?? '.'
  if (decimal !== '.' && decimal !== ',') {
    return { ok: false, message: `"decimal" must be "." or "," (got "${decimal}")` }
  }
  const thousands = args['thousands'] ?? (decimal === '.' ? ',' : '.')
  if (thousands === decimal) {
    return { ok: false, message: `"thousands" (${thousands}) must differ from "decimal" (${decimal})` }
  }
  const normalised = value
    .replace(/\s/g, '')
    .split(thousands)
    .join('')
    .split(decimal)
    .join('.')
  if (!/^-?\d+(\.\d+)?$/.test(normalised)) {
    return { ok: false, message: `cannot parse "${value}" as a number (decimal "${decimal}", thousands "${thousands}")` }
  }
  return { ok: true, value: normalised }
}

/**
 * `regex` — extract from a value with a regular expression.
 * Args: `value`, `pattern` (required; standard JavaScript regex syntax),
 * optional `group` (a capture-group name or 1-based number as a string).
 * The full match is used when no group is given. No match, an invalid
 * pattern or an unknown group fails the step.
 */
function regex(args: Record<string, string>): TransformResult {
  const value = args['value']
  const pattern = args['pattern']
  if (value === undefined) return { ok: false, message: 'arg "value" is required' }
  if (pattern === undefined || pattern === '') return { ok: false, message: 'arg "pattern" is required' }
  let re: RegExp
  try {
    re = new RegExp(pattern)
  } catch {
    return { ok: false, message: `invalid pattern "${pattern}"` }
  }
  const match = re.exec(value)
  if (match === null) return { ok: false, message: `pattern "${pattern}" does not match "${value}"` }
  const group = args['group']
  if (group === undefined || group === '') return { ok: true, value: match[0] ?? '' }
  const asNumber = Number(group)
  if (Number.isInteger(asNumber) && asNumber >= 1) {
    const captured = match[asNumber]
    if (captured === undefined) return { ok: false, message: `pattern "${pattern}" has no capture group ${group}` }
    return { ok: true, value: captured }
  }
  const groups = match.groups
  if (groups === undefined || !(group in groups)) {
    return { ok: false, message: `pattern "${pattern}" has no named group "${group}"` }
  }
  const named = groups[group]
  if (named === undefined) return { ok: false, message: `named group "${group}" did not participate in the match` }
  return { ok: true, value: named }
}

/**
 * `table_lookup` — map a key through a small inline table.
 * Args: `table` (required; a JSON object literal whose values are strings,
 * numbers or booleans — may itself come from an interpolated variable),
 * `key` (required), optional `fallback` (used when the key is absent).
 * Unknown key without a fallback fails the step.
 */
function table_lookup(args: Record<string, string>): TransformResult {
  const raw = args['table']
  const key = args['key']
  if (raw === undefined || raw === '') return { ok: false, message: 'arg "table" is required' }
  if (key === undefined) return { ok: false, message: 'arg "key" is required' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, message: '"table" is not valid JSON' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: '"table" must be a JSON object' }
  }
  const table = parsed as Record<string, unknown>
  if (key in table) {
    return { ok: true, value: String(table[key]) }
  }
  if (args['fallback'] !== undefined) return { ok: true, value: args['fallback'] as string }
  return { ok: false, message: `key "${key}" is not in the table and no "fallback" is declared` }
}

const FUNCTIONS: Record<TransformFn, (args: Record<string, string>) => TransformResult> = {
  format_date,
  parse_number,
  regex,
  table_lookup,
}

/** Runs one bundled transform; the message names the problem for the failure report. */
export function runTransform(fn: TransformFn, args: Record<string, string>): TransformResult {
  const fnImpl = FUNCTIONS[fn]
  if (fnImpl === undefined) return { ok: false, message: `unknown transform function "${fn}"` }
  return fnImpl(args)
}
