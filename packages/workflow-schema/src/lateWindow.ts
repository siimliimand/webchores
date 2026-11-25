import type { ScheduleTrigger } from './schema'

/**
 * Late-run window helpers. Cron semantic validation itself (croner, DST,
 * timezones) lives in `occurrence.ts` (task 2.4); this module only owns the
 * window length.
 */

export const MS_PER_HOUR = 3_600_000
export const MS_PER_DAY = 24 * MS_PER_HOUR

/** Window used when a scheduled trigger declares neither `lateRunDays` nor `lateRunHours`. */
export const defaultLateWindowDays = 2

/**
 * How long after its scheduled due time a run may still start.
 *
 * If both fields were somehow present (validation rejects that combination),
 * `lateRunDays` wins.
 */
export function lateWindowMs(trigger: Pick<ScheduleTrigger, 'lateRunDays' | 'lateRunHours'>): number {
  if (trigger.lateRunDays !== undefined) return trigger.lateRunDays * MS_PER_DAY
  if (trigger.lateRunHours !== undefined) return trigger.lateRunHours * MS_PER_HOUR
  return defaultLateWindowDays * MS_PER_DAY
}
