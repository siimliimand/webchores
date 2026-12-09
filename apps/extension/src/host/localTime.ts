/**
 * Timezone-local wall-clock helpers for the early check (tasks 6.5 and
 * 4.1 of harden-run-correctness).
 *
 * The early check fires at 06:00 in the TRIGGER's timezone on a due day of
 * the workflow (or at the first service-worker start at or after 06:00 —
 * see scheduler.ts). `@bwa/workflow-schema` owns occurrence math (croner)
 * but exports no "wall-clock instant builder", and the extension does not
 * depend on croner directly — so the conversion lives here on the standard
 * `Intl` API, which is DST-safe in both directions for wall times that
 * exist (06:00 always exists; spring-forward skips only small hours).
 *
 * SOAK-TUNABLE: `EARLY_CHECK_HOUR_LOCAL = 6` is the spec's "at or after
 * 06:00 in the workflow timezone" floor (decision 10 of
 * harden-run-correctness).
 */

/** The local hour the morning session check fires at (soak-tunable). */
export const EARLY_CHECK_HOUR_LOCAL = 6

/**
 * The calendar day of `date` in `timeZone` as 'YYYY-MM-DD'
 * (`Intl` formatting — the instant → local-date direction is exact).
 */
export function localDateKeyInTz(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

/** The timezone's offset in ms at `date` (east positive, as `getTimezoneOffset` negated). */
function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date)
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? '0')
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
  return asUtc - date.getTime()
}

/**
 * The UTC instant of the wall-clock time `y-m-d hh:mm` in `timeZone`.
 * Two correction rounds absorb the DST offset at the target instant; for a
 * wall time a DST transition skips the result lands on the nearest existing
 * instant (08:00 is never skipped).
 */
export function wallClockInTzToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  let ts = wall
  for (let round = 0; round < 2; round++) {
    ts = wall - tzOffsetMs(new Date(ts), timeZone)
  }
  return new Date(ts)
}

/**
 * The early-check instant for an occurrence: `EARLY_CHECK_HOUR_LOCAL`:00 in
 * the trigger's timezone on the occurrence's due DAY (computed from
 * `nextOccurrence(...).dueTime` — the occurrence module owns which day is
 * due; this only places the morning hour on it).
 */
export function earlyCheckInstantFor(trigger: { timezone: string }, dueTime: Date, hour: number = EARLY_CHECK_HOUR_LOCAL): Date {
  const dayKey = localDateKeyInTz(dueTime, trigger.timezone)
  const [year, month, day] = dayKey.split('-').map(Number)
  return wallClockInTzToInstant(year ?? 1970, month ?? 1, day ?? 1, hour, 0, trigger.timezone)
}
