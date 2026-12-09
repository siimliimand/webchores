import { describe, expect, test } from 'vitest'
import {
  classifyMissed,
  computeOccurrences,
  lateWindowEnd,
  nextOccurrence,
  occurrenceIdentity,
  type Occurrence,
} from './occurrence'
import type { ScheduleTrigger } from './schema'

/** All instants in this file are fixed Dates — no fake timers involved. */

const daily = (overrides: Partial<ScheduleTrigger> = {}): ScheduleTrigger => ({
  type: 'schedule',
  cron: '0 8 * * *',
  timezone: 'UTC',
  ...overrides,
})

const occurrence = (workflowId: string, dueTimeIso: string, localDueIso: string): Occurrence => ({
  workflowId,
  dueTime: new Date(dueTimeIso),
  dueTimeIso,
  localDueIso,
})

describe('computeOccurrences', () => {
  test('expands an hourly cron across a range, count and monotonic', () => {
    const occs = computeOccurrences(
      daily({ cron: '0 * * * *' }),
      'wf_hourly',
      new Date('2026-01-01T00:00:00Z'),
      new Date('2026-01-01T06:00:00Z'),
    )
    expect(occs.map((o) => o.dueTimeIso)).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T01:00:00.000Z',
      '2026-01-01T02:00:00.000Z',
      '2026-01-01T03:00:00.000Z',
      '2026-01-01T04:00:00.000Z',
      '2026-01-01T05:00:00.000Z',
    ])
    for (let i = 1; i < occs.length; i++) {
      expect(occs[i]?.dueTime.getTime()).toBeGreaterThan(occs[i - 1]?.dueTime.getTime() ?? 0)
    }
  })

  test('range is from-inclusive and to-exclusive', () => {
    // from not aligned with the cron: first due instant is 01:00, last is 05:00
    const occs = computeOccurrences(
      daily({ cron: '0 * * * *' }),
      'wf_hourly',
      new Date('2026-01-01T00:30:00Z'),
      new Date('2026-01-01T06:00:00Z'),
    )
    expect(occs).toHaveLength(5)
    expect(occs[0]?.dueTimeIso).toBe('2026-01-01T01:00:00.000Z')
    // from exactly on a due instant: that instant IS included
    const aligned = computeOccurrences(
      daily({ cron: '0 * * * *' }),
      'wf_hourly',
      new Date('2026-01-01T01:00:00Z'),
      new Date('2026-01-01T02:00:00Z'),
    )
    expect(aligned.map((o) => o.dueTimeIso)).toEqual(['2026-01-01T01:00:00.000Z'])
  })

  test('daily 08:00 Europe/Berlin shifts its UTC instant at the DST boundary', () => {
    const occs = computeOccurrences(
      daily({ timezone: 'Europe/Berlin' }),
      'wf_berlin',
      new Date('2026-03-27T00:00:00Z'),
      new Date('2026-03-31T00:00:00Z'),
    )
    // 08:00 local is 07:00Z in winter (CET, UTC+1) and 06:00Z in summer (CEST, UTC+2)
    expect(occs.map((o) => o.dueTimeIso)).toEqual([
      '2026-03-27T07:00:00.000Z',
      '2026-03-28T07:00:00.000Z',
      '2026-03-29T06:00:00.000Z',
      '2026-03-30T06:00:00.000Z',
    ])
    // wall-clock due time stays 08:00 local every day
    expect(occs.map((o) => o.localDueIso)).toEqual([
      '2026-03-27T08:00:00',
      '2026-03-28T08:00:00',
      '2026-03-29T08:00:00',
      '2026-03-30T08:00:00',
    ])
  })

  test('spring-forward gap (Berlin 2026-03-29): exactly one occurrence, after the gap', () => {
    const occs = computeOccurrences(
      daily({ cron: '30 2 * * *', timezone: 'Europe/Berlin' }),
      'wf_dst',
      new Date('2026-03-28T12:00:00Z'),
      new Date('2026-03-29T12:00:00Z'),
    )
    // 02:30 local does not exist that day; one occurrence, the wall clock's
    // 30-minute position after the 1h gap -> 03:30 CEST = 01:30Z
    expect(occs).toHaveLength(1)
    expect(occs[0]?.dueTimeIso).toBe('2026-03-29T01:30:00.000Z')
    expect(occs[0]?.localDueIso).toBe('2026-03-29T03:30:00')
  })

  test('fall-back repeat (Berlin 2026-10-25): exactly one occurrence, the first instant', () => {
    const occs = computeOccurrences(
      daily({ cron: '30 2 * * *', timezone: 'Europe/Berlin' }),
      'wf_dst',
      new Date('2026-10-24T12:00:00Z'),
      new Date('2026-10-25T12:00:00Z'),
    )
    // 02:30 local happens twice that day (02:30 CEST = 00:30Z, then
    // 02:30 CET = 01:30Z); only the FIRST instant is kept. Croner natively
    // yields the second (01:30Z); the normalization corrects it.
    expect(occs).toHaveLength(1)
    expect(occs[0]?.dueTime.getTime()).toBe(Date.parse('2026-10-25T00:30:00Z'))
    expect(occs[0]?.localDueIso).toBe('2026-10-25T02:30:00')
  })
})

describe('occurrenceIdentity', () => {
  test('same workflow and due instant give the same identity', () => {
    expect(occurrenceIdentity('wf_a', '2026-03-01T07:00:00.000Z')).toBe(
      occurrenceIdentity('wf_a', '2026-03-01T07:00:00.000Z'),
    )
  })

  test('different due times or workflows give different identities', () => {
    const same = '2026-03-01T07:00:00.000Z'
    expect(occurrenceIdentity('wf_a', same)).not.toBe(
      occurrenceIdentity('wf_a', '2026-03-02T07:00:00.000Z'),
    )
    expect(occurrenceIdentity('wf_a', same)).not.toBe(occurrenceIdentity('wf_b', same))
  })

  test('expansion yields distinct identities for the same workflow', () => {
    const occs = computeOccurrences(
      daily({ cron: '0 * * * *' }),
      'wf_ids',
      new Date('2026-01-01T00:00:00Z'),
      new Date('2026-01-01T03:00:00Z'),
    )
    const identities = occs.map((o) => occurrenceIdentity(o.workflowId, o.dueTimeIso))
    expect(new Set(identities).size).toBe(identities.length)
    expect(identities[0]).toBe('wf_ids@2026-01-01T00:00:00.000Z')
  })
})

describe('nextOccurrence', () => {
  test('hourly: the first instant strictly after `after`', () => {
    const trigger = daily({ cron: '0 * * * *' })
    expect(nextOccurrence(trigger, 'wf_next', new Date('2026-01-01T00:30:00Z'))?.dueTimeIso).toBe(
      '2026-01-01T01:00:00.000Z',
    )
    // from == due is excluded: after exactly 01:00 the next is 02:00
    expect(nextOccurrence(trigger, 'wf_next', new Date('2026-01-01T01:00:00Z'))?.dueTimeIso).toBe(
      '2026-01-01T02:00:00.000Z',
    )
  })

  test('daily 08:00 Europe/Berlin shifts its UTC instant across the DST boundary', () => {
    const trigger = daily({ timezone: 'Europe/Berlin' })
    // before the spring-forward weekend: next is 27th, 07:00Z (CET)
    expect(nextOccurrence(trigger, 'wf_berlin', new Date('2026-03-26T12:00:00Z'))?.dueTimeIso).toBe(
      '2026-03-27T07:00:00.000Z',
    )
    // after the 29th's 06:00Z due: next is the 30th, 06:00Z (CEST)
    expect(nextOccurrence(trigger, 'wf_berlin', new Date('2026-03-29T06:00:00Z'))?.dueTimeIso).toBe(
      '2026-03-30T06:00:00.000Z',
    )
  })

  test('spring-forward gap: the one post-gap occurrence is returned', () => {
    const trigger = daily({ cron: '30 2 * * *', timezone: 'Europe/Berlin' })
    // 2026-03-29 has no local 02:30; the day's occurrence is 03:30 CEST = 01:30Z
    expect(nextOccurrence(trigger, 'wf_dst', new Date('2026-03-28T12:00:00Z'))?.dueTimeIso).toBe(
      '2026-03-29T01:30:00.000Z',
    )
  })

  test('fall-back repeat: never returns the second twin of an instant equal to `after`', () => {
    const trigger = daily({ cron: '30 2 * * *', timezone: 'Europe/Berlin' })
    // 2026-10-25 02:30 local happens twice (00:30Z first, 01:30Z second).
    // `after` is the FIRST instant; croner's next candidate is the 01:30Z
    // twin, which normalization collapses back onto `after` — the next
    // occurrence must be the FOLLOWING day's 02:30 CET (= 01:30Z), not a
    // duplicate of `after`.
    expect(nextOccurrence(trigger, 'wf_dst', new Date('2026-10-25T00:30:00Z'))?.dueTimeIso).toBe(
      '2026-10-26T01:30:00.000Z',
    )
    // from before the day: the occurrence is the first instant, once
    expect(nextOccurrence(trigger, 'wf_dst', new Date('2026-10-24T12:00:00Z'))?.dueTimeIso).toBe(
      '2026-10-25T00:30:00.000Z',
    )
  })

  test('agrees with computeOccurrences for a whole expansion', () => {
    const trigger = daily({ cron: '0 */3 * * *' })
    const from = new Date('2026-06-01T05:17:00Z')
    const occs = computeOccurrences(trigger, 'wf_agree', from, new Date('2026-06-02T00:00:00Z'))
    let cursor = from
    for (const occ of occs) {
      expect(nextOccurrence(trigger, 'wf_agree', cursor)).toEqual(occ)
      cursor = occ.dueTime
    }
    // past the last one the next day starts the schedule anew
    expect(nextOccurrence(trigger, 'wf_agree', cursor)?.dueTimeIso).toBe('2026-06-02T00:00:00.000Z')
  })
})

describe('classifyMissed', () => {
  // Three missed dailies at 08:00Z (May 1-3); `now` is before May 4 is due.
  const now = new Date('2026-05-04T07:30:00Z')
  // Watermark: the workflow's schedule has been handled up to April 30 noon.
  const after = new Date('2026-04-30T12:00:00Z')
  const may1 = '2026-05-01T08:00:00.000Z'
  const may2 = '2026-05-02T08:00:00.000Z'
  const may3 = '2026-05-03T08:00:00.000Z'
  const may4 = '2026-05-04T08:00:00.000Z' // not yet due at `now`

  test('late window 2 days: oldest expired, two runnable oldest first', () => {
    const { runnable, expired } = classifyMissed(daily({ lateRunDays: 2 }), 'wf_missed', now, after)
    expect(expired.map((o) => o.dueTimeIso)).toEqual([may1])
    expect(runnable.map((o) => o.dueTimeIso)).toEqual([may2, may3])
    // an occurrence due after `now` is never included
    expect(runnable.map((o) => o.dueTimeIso)).not.toContain(may4)
    expect(expired.map((o) => o.dueTimeIso)).not.toContain(may4)
  })

  test('late window 5 days: all runnable, oldest first', () => {
    const { runnable, expired } = classifyMissed(daily({ lateRunDays: 5 }), 'wf_missed', now, after)
    expect(expired).toEqual([])
    expect(runnable.map((o) => o.dueTimeIso)).toEqual([may1, may2, may3])
  })

  test('default window (1 day for a daily schedule): oldest two expired, newest runnable', () => {
    // No lateRunDays/lateRunHours: the default window ends at the next day's
    // due time (design decision 7). May 1 and May 2 windows closed before
    // `now`; May 3's closes at May 4 08:00, still ahead of it.
    const { runnable, expired } = classifyMissed(daily(), 'wf_missed', now, after)
    expect(expired.map((o) => o.dueTimeIso)).toEqual([may1, may2])
    expect(runnable.map((o) => o.dueTimeIso)).toEqual([may3])
  })

  test('the `after` watermark itself is excluded even when it is a due instant', () => {
    const { runnable, expired } = classifyMissed(
      daily({ lateRunDays: 5 }),
      'wf_missed',
      now,
      new Date(may2),
    )
    expect(expired).toEqual([])
    expect(runnable.map((o) => o.dueTimeIso)).toEqual([may3])
  })

  test('after=null starts at the epoch: history is expired, only recent ones runnable', () => {
    const { runnable, expired } = classifyMissed(daily({ lateRunDays: 2 }), 'wf_missed', now, null)
    expect(runnable.map((o) => o.dueTimeIso)).toEqual([may2, may3])
    expect(expired.at(-1)?.dueTimeIso).toBe(may1)
    expect(expired[0]?.dueTimeIso).toBe('1970-01-01T08:00:00.000Z')
  }, 20_000)

  test('an occurrence due exactly at `now` is included; one expiring at `now` still runs', () => {
    const { runnable, expired } = classifyMissed(
      daily({ lateRunDays: 2 }),
      'wf_missed',
      new Date('2026-05-03T08:00:00Z'),
      after,
    )
    // May 1's window ends exactly at `now` (May 3 08:00 + 2 days) -> runnable
    expect(expired).toEqual([])
    expect(runnable.map((o) => o.dueTimeIso)).toEqual([may1, may2, may3])
  })
})

describe('lateWindowEnd', () => {
  test('due 30 April plus 5 days crosses the month boundary to 5 May', () => {
    const occ = occurrence('wf_late', '2026-04-30T08:00:00.000Z', '2026-04-30T10:00:00')
    expect(lateWindowEnd(occ, daily({ lateRunDays: 5 }))).toEqual(new Date('2026-05-05T08:00:00Z'))
  })

  test('hour-based windows are added the same way', () => {
    const occ = occurrence('wf_late', '2026-04-30T08:00:00.000Z', '2026-04-30T10:00:00')
    expect(lateWindowEnd(occ, daily({ lateRunHours: 6 }))).toEqual(new Date('2026-04-30T14:00:00Z'))
  })
})

describe('default late-run window (design decision 7, add-offline-aware-scheduling)', () => {
  // No lateRunDays/lateRunHours anywhere in this block: the window is the time
  // until the next occurrence, capped at 7 days.

  test('a daily schedule gets a 1-day window', () => {
    const occ = occurrence('wf_default', '2026-05-01T08:00:00.000Z', '2026-05-01T08:00:00')
    expect(lateWindowEnd(occ, daily())).toEqual(new Date('2026-05-02T08:00:00Z'))
  })

  test('a weekly schedule due Friday gets exactly 7 days (next Friday 18:00)', () => {
    const weekly = daily({ cron: '0 18 * * 5' })
    const occ = occurrence('wf_default', '2026-05-01T18:00:00.000Z', '2026-05-01T18:00:00')
    // 7 days sits ON the cap: the whole weekend plus Monday morning is covered.
    expect(lateWindowEnd(occ, weekly)).toEqual(new Date('2026-05-08T18:00:00Z'))
  })

  test('a monthly schedule is capped at 7 days', () => {
    const monthly = daily({ cron: '0 18 1 * *' })
    const occ = occurrence('wf_default', '2026-05-01T18:00:00.000Z', '2026-05-01T18:00:00')
    // The next occurrence is a month away; the cap shortens the window to 7 days.
    expect(lateWindowEnd(occ, monthly)).toEqual(new Date('2026-05-08T18:00:00Z'))
  })

  test('a cron-weekday schedule due Friday gets 3 days (gap to Monday)', () => {
    const weekdays = daily({ cron: '0 18 * * 1-5' })
    const occ = occurrence('wf_default', '2026-05-01T18:00:00.000Z', '2026-05-01T18:00:00')
    expect(lateWindowEnd(occ, weekdays)).toEqual(new Date('2026-05-04T18:00:00Z'))
  })

  test('explicit lateRunDays still win over a longer-or-shorter default', () => {
    const occ = occurrence('wf_default', '2026-05-01T08:00:00.000Z', '2026-05-01T08:00:00')
    // The daily default would be 1 day; the declaration says 2.
    expect(lateWindowEnd(occ, daily({ lateRunDays: 2 }))).toEqual(new Date('2026-05-03T08:00:00Z'))
    expect(lateWindowEnd(occ, daily({ lateRunHours: 6 }))).toEqual(new Date('2026-05-01T14:00:00Z'))
  })

  test('spring-forward (Berlin 2026-03-29): the window ends at due + the real 23h gap', () => {
    const berlin = daily({ timezone: 'Europe/Berlin' })
    // Saturday is due 07:00Z (CET), Sunday's wall-clock 08:00 is 06:00Z (CEST):
    // the gap across the boundary is 23 hours, not a calendar day.
    const saturday = occurrence('wf_dst', '2026-03-28T07:00:00.000Z', '2026-03-28T08:00:00')
    expect(lateWindowEnd(saturday, berlin)).toEqual(new Date('2026-03-29T06:00:00Z'))
    const sunday = occurrence('wf_dst', '2026-03-29T06:00:00.000Z', '2026-03-29T08:00:00')
    expect(lateWindowEnd(sunday, berlin)).toEqual(new Date('2026-03-30T06:00:00Z'))
  })

  test('fall-back (Berlin 2026-10-25): the window ends at due + the real 25h gap', () => {
    const berlin = daily({ timezone: 'Europe/Berlin' })
    // Saturday is due 06:00Z (CEST), Sunday's wall-clock 08:00 is 07:00Z (CET):
    // due + 24h would close the window an hour BEFORE the next occurrence.
    const saturday = occurrence('wf_dst', '2026-10-24T06:00:00.000Z', '2026-10-24T08:00:00')
    expect(lateWindowEnd(saturday, berlin)).toEqual(new Date('2026-10-25T07:00:00Z'))
    const sunday = occurrence('wf_dst', '2026-10-25T07:00:00.000Z', '2026-10-25T08:00:00')
    expect(lateWindowEnd(sunday, berlin)).toEqual(new Date('2026-10-26T07:00:00Z'))
  })
})
