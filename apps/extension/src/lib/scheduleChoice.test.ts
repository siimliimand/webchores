import { describe, expect, test } from 'vitest'
import { choiceOf, cronOf, scheduleWords, type ScheduleChoice } from './scheduleChoice'

const trigger = (cron: string) => ({ type: 'schedule' as const, cron, timezone: 'Europe/Tallinn' })

describe('schedule choice ↔ cron', () => {
  const cases: Array<[Exclude<ScheduleChoice, { every: 'never' }>, string, string]> = [
    [{ every: 'day', time: '08:05' }, '5 8 * * *', 'Runs by itself every day at 08:05'],
    [{ every: 'week', time: '18:30', weekday: 0 }, '30 18 * * 0', 'Runs by itself every Sunday at 18:30'],
    [{ every: 'month', time: '09:00', day: 1 }, '0 9 1 * *', 'Runs by itself every month on day 1, at 09:00'],
  ]
  test.each(cases)('%j', (choice, cron, words) => {
    expect(cronOf(choice)).toBe(cron)
    expect(choiceOf(trigger(cron))).toEqual(choice)
    expect(scheduleWords(trigger(cron))).toBe(words)
  })

  test('refuses what would not run, or not every month', () => {
    expect(cronOf({ every: 'day', time: '' })).toBeNull()
    expect(cronOf({ every: 'day', time: '24:00' })).toBeNull()
    expect(cronOf({ every: 'week', time: '09:00', weekday: 7 })).toBeNull()
    expect(cronOf({ every: 'month', time: '09:00', day: 31 })).toBeNull()
  })

  test('a hand-written cron the form cannot show is named, not misread', () => {
    for (const cron of ['*/15 * * * *', '0 8 1,15 * *', '0 8 * * 1-5', '0 8 31 * *', '0 8 1 1 *', '0 8 1 * 1']) {
      expect(choiceOf(trigger(cron)), cron).toBeNull()
      expect(scheduleWords(trigger(cron))).toBe('Runs by itself on its own schedule')
    }
    expect(choiceOf(undefined)).toEqual({ every: 'never' })
  })
})
