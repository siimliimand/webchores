/**
 * The schedule as a person picks it (decision 034): never / every day /
 * week / month at a time, and the cron trigger it stands for. Pure.
 */

import type { ScheduleTrigger } from '@bwa/workflow-schema'

export type ScheduleChoice =
  | { every: 'never' }
  | { every: 'day'; time: string }
  /** 0 = Sunday, as in cron. */
  | { every: 'week'; time: string; weekday: number }
  /** 1–28: later days do not exist in every month, and would be skipped. */
  | { every: 'month'; time: string; day: number }

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const
export const LAST_MONTH_DAY = 28

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/

/** The choice as cron, or null when a part is missing or out of range. */
export function cronOf(choice: Exclude<ScheduleChoice, { every: 'never' }>): string | null {
  const time = TIME_PATTERN.exec(choice.time)
  if (time === null) return null
  const at = `${Number(time[2])} ${Number(time[1])}`
  if (choice.every === 'day') return `${at} * * *`
  if (choice.every === 'week') {
    return Number.isInteger(choice.weekday) && choice.weekday >= 0 && choice.weekday <= 6 ? `${at} * * ${choice.weekday}` : null
  }
  return Number.isInteger(choice.day) && choice.day >= 1 && choice.day <= LAST_MONTH_DAY ? `${at} ${choice.day} * *` : null
}

/** The choice a trigger stands for; null for a cron this form cannot show. */
export function choiceOf(trigger: ScheduleTrigger | undefined): ScheduleChoice | null {
  if (trigger === undefined) return { every: 'never' }
  const match = /^(\d{1,2}) (\d{1,2}) (\*|\d{1,2}) \* (\*|[0-6])$/.exec(trigger.cron.trim().replace(/\s+/g, ' '))
  if (match === null) return null
  const [, minute = '', hour = '', day = '', weekday = ''] = match
  const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
  if (!TIME_PATTERN.test(time)) return null
  if (day === '*' && weekday === '*') return { every: 'day', time }
  if (day === '*') return { every: 'week', time, weekday: Number(weekday) }
  if (weekday !== '*' || Number(day) < 1 || Number(day) > LAST_MONTH_DAY) return null
  return { every: 'month', time, day: Number(day) }
}

/** "Runs by itself every month on day 1, at 09:00". */
export function scheduleWords(trigger: ScheduleTrigger): string {
  const choice = choiceOf(trigger)
  if (choice === null || choice.every === 'never') return 'Runs by itself on its own schedule'
  if (choice.every === 'day') return `Runs by itself every day at ${choice.time}`
  if (choice.every === 'week') return `Runs by itself every ${WEEKDAYS[choice.weekday] ?? 'week'} at ${choice.time}`
  return `Runs by itself every month on day ${choice.day}, at ${choice.time}`
}
