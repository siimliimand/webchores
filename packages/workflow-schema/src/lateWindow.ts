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
 * Legacy static fallback for `lateWindowMs` when the trigger declares neither
 * field. Superseded as the CONTRACTUAL default by the next-occurrence window
 * in `occurrence.ts`; kept for callers without an occurrence in hand (today:
 * the extension's sign-in expiry arms use `lateWindowMs`) so their behaviour
 * does not change under them.
 */
export const defaultLateWindowDays = 2

/**
 * How long after its scheduled due time a run may still start, for a trigger
 * with an explicit window.
 *
 * If both fields were somehow present (validation rejects that combination),
 * `lateRunDays` wins. When NEITHER field is set this returns the legacy static
 * fallback (`defaultLateWindowDays`) — the contractual default (time until the
 * next occurrence, capped at `defaultLateWindowCapDays`) needs the occurrence
 * and is computed by `lateWindowEnd` in `occurrence.ts`.
 */
export function lateWindowMs(trigger: Pick<ScheduleTrigger, 'lateRunDays' | 'lateRunHours'>): number {
  if (trigger.lateRunDays !== undefined) return trigger.lateRunDays * MS_PER_DAY
  if (trigger.lateRunHours !== undefined) return trigger.lateRunHours * MS_PER_HOUR
  return defaultLateWindowDays * MS_PER_DAY
}
