/**
 * Time-formatting tests (reference `now` always injected, so plain Node):
 * relative time, the pairing countdown, durations, absolute formatting.
 */

import { describe, expect, test } from 'vitest'
import { countdownView, formatCountdown, formatDuration, formatInstant, parseInstantMs, relativeTime } from './time'

const NOW = Date.parse('2026-11-26T14:00:00Z')
const MINUTE = 60_000

describe('parseInstantMs', () => {
  test('valid ISO in, ms out; garbage is null not NaN', () => {
    expect(parseInstantMs('2026-11-26T14:00:00Z')).toBe(NOW)
    expect(parseInstantMs('not-a-date')).toBeNull()
  })
})

describe('relativeTime', () => {
  test('under 45 s is "just now", in both directions', () => {
    expect(relativeTime('2026-11-26T13:59:40Z', NOW)).toBe('just now')
    expect(relativeTime('2026-11-26T14:00:30Z', NOW)).toBe('just now')
  })

  test('minutes past and future', () => {
    expect(relativeTime('2026-11-26T13:57:00Z', NOW)).toBe('3 minutes ago')
    expect(relativeTime('2026-11-26T14:01:20Z', NOW)).toBe('in 1 minute')
    expect(relativeTime('2026-11-26T14:58:00Z', NOW)).toBe('in 58 minutes')
  })

  test('hours and days', () => {
    expect(relativeTime('2026-11-26T12:00:00Z', NOW)).toBe('2 hours ago')
    expect(relativeTime('2026-11-26T16:00:00Z', NOW)).toBe('in 2 hours')
    expect(relativeTime('2026-11-24T14:00:00Z', NOW)).toBe('2 days ago')
    expect(relativeTime('2026-11-28T14:00:00Z', NOW)).toBe('in 2 days')
  })

  test('single units are not pluralised', () => {
    expect(relativeTime('2026-11-26T13:00:00Z', NOW)).toBe('1 hour ago')
    expect(relativeTime('2026-11-25T14:00:00Z', NOW)).toBe('1 day ago')
  })

  test('unparseable input is echoed verbatim (honest, not "NaN ago")', () => {
    expect(relativeTime('nope', NOW)).toBe('nope')
  })
})

describe('formatCountdown', () => {
  test('minutes+seconds with padded seconds, seconds-only under a minute', () => {
    expect(formatCountdown(10 * MINUTE)).toBe('10m 00s')
    expect(formatCountdown(9 * MINUTE + 32 * 1000)).toBe('9m 32s')
    expect(formatCountdown(45_000)).toBe('45s')
    expect(formatCountdown(0)).toBe('0s')
    expect(formatCountdown(-5)).toBe('0s')
  })
})

describe('countdownView', () => {
  const expiresAt = '2026-11-26T14:09:30Z'

  test('live: not expired, countdown text', () => {
    expect(countdownView(expiresAt, NOW)).toEqual({ expired: false, text: '9m 30s' })
  })

  test('expired the moment the instant passes', () => {
    expect(countdownView(expiresAt, NOW + 10 * MINUTE)).toEqual({ expired: true, text: 'expired' })
  })

  test('unparseable expiry degrades to an honest unknown', () => {
    expect(countdownView('garbage', NOW)).toEqual({ expired: true, text: 'unknown expiry' })
  })
})

describe('formatDuration', () => {
  test('null when unfinished, backwards, or missing start', () => {
    expect(formatDuration(null, 100)).toBeNull()
    expect(formatDuration(100, null)).toBeNull()
    expect(formatDuration(200, 100)).toBeNull()
  })

  test('ms under a second, one decimal seconds under a minute, m+ss above', () => {
    expect(formatDuration(0, 450)).toBe('450 ms')
    expect(formatDuration(0, 1_200)).toBe('1.2 s')
    expect(formatDuration(0, 65_000)).toBe('1m 05s')
  })
})

describe('formatInstant', () => {
  test('null for null and unparseable', () => {
    expect(formatInstant(null)).toBeNull()
    expect(formatInstant(undefined)).toBeNull()
    expect(formatInstant('garbage')).toBeNull()
  })

  test('a valid instant formats non-empty (zone-dependent, so shape only)', () => {
    expect(formatInstant('2026-11-26T14:00:00Z')).toMatch(/2026/)
  })
})
