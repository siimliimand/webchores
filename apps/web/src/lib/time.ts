/**
 * Time formatting for the dashboard, run history, pairing countdown and step
 * log — every function takes its reference time (`nowMs`) or the raw values
 * as parameters, so vitest in plain Node pins every branch. No
 * Intl.RelativeTimeFormat (locale-dependent output would make the tests and
 * the UI text unpredictable); plain English, UTC-free relative wording.
 *
 * Absolute instants render in the user's local zone via Intl — that is the
 * honest reading for a human looking at "when did this run".
 */

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Parses an ISO instant; null (not NaN) when the value is unusable. */
export function parseInstantMs(iso: string): number | null {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

function plural(n: number, unit: string): string {
  return n === 1 ? `1 ${unit}` : `${n} ${unit}s`
}

/**
 * "3 minutes ago" / "in 2 hours" — nearest unit below an hour, days above
 * that. `just now` under 45 s. Unparseable input → the raw string (honest).
 */
export function relativeTime(iso: string, nowMs: number): string {
  const ms = parseInstantMs(iso)
  if (ms === null) return iso
  const diff = ms - nowMs
  const abs = Math.abs(diff)
  if (abs < 45 * SECOND) return 'just now'
  if (abs < HOUR) return diff < 0 ? `${plural(Math.round(abs / MINUTE), 'minute')} ago` : `in ${plural(Math.round(abs / MINUTE), 'minute')}`
  if (abs < DAY) return diff < 0 ? `${plural(Math.round(abs / HOUR), 'hour')} ago` : `in ${plural(Math.round(abs / HOUR), 'hour')}`
  return diff < 0 ? `${plural(Math.round(abs / DAY), 'day')} ago` : `in ${plural(Math.round(abs / DAY), 'day')}`
}

/** Pairing-code countdown: "9m 32s" / "45s". Negative clamps to "0s". */
export function formatCountdown(msLeft: number): string {
  if (msLeft <= 0) return '0s'
  const totalSeconds = Math.floor(msLeft / SECOND)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds}s`
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

export interface CountdownView {
  /** True once the instant is past — the code is dead, say so. */
  expired: boolean
  text: string
}

/** Countdown for an absolute expiry instant (`expiresAt`), ticked by `nowMs`. */
export function countdownView(expiresAtIso: string, nowMs: number): CountdownView {
  const ms = parseInstantMs(expiresAtIso)
  if (ms === null) return { expired: true, text: 'unknown expiry' }
  const left = ms - nowMs
  if (left <= 0) return { expired: true, text: 'expired' }
  return { expired: false, text: formatCountdown(left) }
}

/** Step/run duration: "450 ms" under a second, "1.2 s" under a minute, then "1m 05s". */
export function formatDuration(startedAtMs: number | null, finishedAtMs: number | null): string | null {
  if (startedAtMs === null || finishedAtMs === null || finishedAtMs < startedAtMs) return null
  const ms = finishedAtMs - startedAtMs
  if (ms < SECOND) return `${ms} ms`
  if (ms < MINUTE) return `${(ms / SECOND).toFixed(1)} s`
  const minutes = Math.floor(ms / MINUTE)
  const seconds = Math.round((ms % MINUTE) / SECOND)
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

/**
 * Absolute instant for tables — the user's local zone, e.g.
 * "26 Nov 2026, 14:05". Null/unparseable → null (the cell shows "—").
 */
export function formatInstant(iso: string | null | undefined): string | null {
  if (iso === null || iso === undefined) return null
  const ms = parseInstantMs(iso)
  if (ms === null) return null
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(ms)
}
