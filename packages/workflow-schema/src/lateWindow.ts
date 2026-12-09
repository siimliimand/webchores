import type { ScheduleTrigger } from './schema'

/**
 * Late-run window helpers. Cron semantic validation itself (croner, DST,
 * timezones) lives in `occurrence.ts` (task 2.4); this module owns the window
 * length for DECLARED windows. The DEFAULT window — the time until the next
 * occurrence, capped at `defaultLateWindowCapDays` — is per-occurrence (it
 * needs the occurrence's due time and the schedule's next instant), so it is
 * computed in `occurrence.ts` (`lateWindowEnd`; design decision 7 of
 * add-offline-aware-scheduling).
 */

export const MS_PER_HOUR = 3_600_000
export const MS_PER_DAY = 24 * MS_PER_HOUR

/**
 * Upper bound of the DEFAULT late-run window (design decision 7 of
 * add-offline-aware-scheduling): without an explicit `lateRunDays`/`lateRunHours`
 * the window is the time until the next occurrence, at most this many days —
 * a monthly schedule therefore never waits more than a week.
 */
export const defaultLateWindowCapDays = 7

/**
 * How long after its scheduled due time a run may still start, for a trigger
 * with an explicit window.
 *
 * If both fields were somehow present (validation rejects that combination),
 * `lateRunDays` wins. When NEITHER field is set this returns 0: there is no
 * declared window, and a caller without an occurrence in hand must not
 * invent one. The CONTRACTUAL default — the gap to the next occurrence,
 * capped at `defaultLateWindowCapDays` — needs the occurrence and is
 * computed by `lateWindowEnd` in `occurrence.ts`. (The former flat 2-day
 * static fallback let an occurrence-less sign-in wait expire behind the
 * user's back; the run-observability spec requires such a run to wait until
 * the user responds or stops it, so the fallback is gone rather than
 * retyped.)
 */
export function lateWindowMs(trigger: Pick<ScheduleTrigger, 'lateRunDays' | 'lateRunHours'>): number {
  if (trigger.lateRunDays !== undefined) return trigger.lateRunDays * MS_PER_DAY
  if (trigger.lateRunHours !== undefined) return trigger.lateRunHours * MS_PER_HOUR
  return 0
}
