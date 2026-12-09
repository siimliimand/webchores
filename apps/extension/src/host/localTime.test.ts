/**
 * Timezone-local wall-clock helpers (task 6.5): placing 08:00 on the due DAY
 * of an occurrence, in the trigger's timezone — DST-safe in both directions.
 */

import { describe, expect, test } from 'vitest'
import { EARLY_CHECK_HOUR_LOCAL, earlyCheckInstantFor, localDateKeyInTz, wallClockInTzToInstant } from './localTime'

describe('localDateKeyInTz', () => {
  test('formats an instant as the calendar day the timezone is in', () => {
    // 2026-11-26T23:30Z is already 27 Nov in Berlin.
    expect(localDateKeyInTz(new Date('2026-11-26T23:30:00.000Z'), 'Europe/Berlin')).toBe('2026-11-27')
    expect(localDateKeyInTz(new Date('2026-11-26T23:30:00.000Z'), 'UTC')).toBe('2026-11-26')
    expect(localDateKeyInTz(new Date('2026-11-26T23:30:00.000Z'), 'America/Los_Angeles')).toBe('2026-11-26')
  })
})

describe('wallClockInTzToInstant', () => {
  test('builds the UTC instant of a wall-clock time (UTC)', () => {
    expect(wallClockInTzToInstant(2026, 4, 29, 8, 0, 'UTC').toISOString()).toBe('2026-04-29T08:00:00.000Z')
  })

  test('accounts for fixed offsets', () => {
    // Berlin is UTC+1 in winter: 08:00 local = 07:00Z.
    expect(wallClockInTzToInstant(2026, 1, 15, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-01-15T07:00:00.000Z')
    // Los Angeles is UTC-8 in winter: 08:00 local = 16:00Z.
    expect(wallClockInTzToInstant(2026, 1, 15, 8, 0, 'America/Los_Angeles').toISOString()).toBe('2026-01-15T16:00:00.000Z')
  })

  test('is DST-safe on both transition days (Europe/Berlin 2026)', () => {
    // Spring forward (29 March 2026): 08:00 exists and is UTC+2.
    expect(wallClockInTzToInstant(2026, 3, 29, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-03-29T06:00:00.000Z')
    // Fall back (25 October 2026): 08:00 exists and is UTC+1.
    expect(wallClockInTzToInstant(2026, 10, 25, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-10-25T07:00:00.000Z')
  })

  test('round-trips through localDateKeyInTz', () => {
    const instant = wallClockInTzToInstant(2026, 6, 10, 8, 0, 'Asia/Tokyo')
    expect(localDateKeyInTz(instant, 'Asia/Tokyo')).toBe('2026-06-10')
  })
})

describe('earlyCheckInstantFor', () => {
  test('places 06:00 of the due DAY in the trigger timezone (task 4.1)', () => {
    const dueTime = new Date('2026-04-30T08:00:00.000Z') // a UTC due instant
    expect(earlyCheckInstantFor({ timezone: 'UTC' }, dueTime).toISOString()).toBe('2026-04-30T06:00:00.000Z')
  })

  test('a non-UTC trigger: 06:00 Berlin on the day that day is, not the UTC day', () => {
    // The occurrence is due 07:30Z = 08:30 Berlin time, SAME Berlin day.
    const dueTime = new Date('2026-11-26T07:30:00.000Z')
    expect(earlyCheckInstantFor({ timezone: 'Europe/Berlin' }, dueTime).toISOString()).toBe('2026-11-26T05:00:00.000Z')
  })

  test('the hour constant is the documented 06:00 floor (soak-tunable)', () => {
    expect(EARLY_CHECK_HOUR_LOCAL).toBe(6)
  })
})
