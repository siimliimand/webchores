/**
 * Scheduled occurrence expansion — the one function everything schedules with
 * (design decision 7). Cron parsing, time zones and DST are delegated to
 * croner; this module owns the occurrence rules
 * (openspec/specs/run-scheduling):
 *
 * - A scheduled occurrence is identified by workflow id plus its scheduled due
 *   instant (`occurrenceIdentity`). The run queue, the backend's expected runs
 *   and the idempotency check all use that identity.
 * - Due instants are UTC `Date`s; croner does the wall-clock work for the
 *   trigger's time zone.
 * - A daylight-saving change yields exactly one occurrence per day: a due time
 *   that does not exist locally (spring-forward gap) runs at the instant the
 *   wall clock reaches the same position after the gap; a repeated local hour
 *   (fall-back) uses only the FIRST instant. Croner 9.1.0 natively complies
 *   with the gap rule (verified: `30 2 * * *` Europe/Berlin on 2026-03-29 →
 *   01:30Z, i.e. local 03:30 CEST) but violates the fall-back rule — it
 *   resolves an ambiguous wall-clock time to the SECOND instant (on
 *   2026-10-25 it yields 01:30Z = 02:30 CET, not 00:30Z = 02:30 CEST).
 *   `normalizeOccurrences` below corrects that to the first instant, so a
 *   future croner change cannot silently reintroduce the double run either.
 *
 * Pure functions only, no `chrome.*`: the extension builds alarms from these
 * instants, the backend derives expected runs from the same instants, so both
 * ends cannot drift.
 */
import { Cron } from 'croner'
import { MS_PER_DAY, MS_PER_HOUR, defaultLateWindowCapDays, lateWindowMs } from './lateWindow'
import type { ScheduleTrigger } from './schema'

// ---------------------------------------------------------------------------
// Occurrence
// ---------------------------------------------------------------------------

/** One scheduled run instant of a workflow. */
export interface Occurrence {
  workflowId: string
  /** Due instant, in UTC. Croner strips milliseconds, so this is always .000. */
  dueTime: Date
  /** The same instant as a UTC ISO string — the identity half alongside `workflowId`. */
  dueTimeIso: string
  /** Wall-clock due time in the trigger's time zone, `YYYY-MM-DDTHH:mm:ss`. */
  localDueIso: string
}

/**
 * Stable key for one scheduled occurrence, shared by the run queue, the
 * backend's expected runs and the idempotency check. Never run twice.
 */
export function occurrenceIdentity(workflowId: string, dueTimeIso: string): string {
  return `${workflowId}@${dueTimeIso}`
}

// ---------------------------------------------------------------------------
// Expansion
// ---------------------------------------------------------------------------

/** Wall-clock formatters, cached: one per time zone, built on first use. */
const wallClockFormatterCache = new Map<string, Intl.DateTimeFormat>()

function wallClockFormatter(timezone: string): Intl.DateTimeFormat {
  const existing = wallClockFormatterCache.get(timezone)
  if (existing) return existing
  const created = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  wallClockFormatterCache.set(timezone, created)
  return created
}

/** Wall-clock representation of an instant in `timezone`, as `YYYY-MM-DDTHH:mm:ss`. */
function localWallClockIso(date: Date, timezone: string): string {
  const parts = wallClockFormatter(timezone).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPart['type']): string => {
    const value = parts.find((part) => part.type === type)?.value
    if (value === undefined) throw new Error(`time zone format missing part: ${type}`)
    return value
  }
  const datePart = `${get('year')}-${get('month')}-${get('day')}`
  const timePart = `${get('hour')}:${get('minute')}:${get('second')}`
  return `${datePart}T${timePart}`
}

/**
 * Fall-back rule: when the wall-clock time of `due` occurred again one hour
 * earlier on the same local day (the local hour repeats), `due` is the second
 * of the two instants and the FIRST one wins. Croner 9.1.0 resolves an
 * ambiguous wall-clock time to the second instant, so this correction is what
 * makes "exactly one occurrence" mean the first one.
 */
function firstInstantOfWallClock(due: Date, timezone: string): Date {
  let first = due
  let firstWall = localWallClockIso(due, timezone)
  for (;;) {
    const earlier = new Date(first.getTime() - MS_PER_HOUR)
    const earlierWall = localWallClockIso(earlier, timezone)
    if (earlierWall !== firstWall) return first
    first = earlier
    firstWall = earlierWall
  }
}

/**
 * Enforce the DST occurrence rules regardless of croner's exact behaviour:
 * every instant is the first of its wall-clock time (fall-back rule), ascending
 * order, no duplicate instant, no duplicate wall-clock time. The spring-forward
 * gap needs no correction as long as croner emits a single candidate for the
 * skipped wall-clock time, which 9.1.0 does.
 */
function normalizeOccurrences(
  trigger: ScheduleTrigger,
  workflowId: string,
  instants: Date[],
): Occurrence[] {
  const sorted = instants
    .map((due) => firstInstantOfWallClock(due, trigger.timezone))
    .sort((a, b) => a.getTime() - b.getTime())
  const occurrences: Occurrence[] = []
  const seenInstants = new Set<string>()
  const seenLocal = new Set<string>()
  for (const due of sorted) {
    const dueTimeIso = due.toISOString()
    if (seenInstants.has(dueTimeIso)) continue
    const localDueIso = localWallClockIso(due, trigger.timezone)
    if (seenLocal.has(localDueIso)) continue
    seenInstants.add(dueTimeIso)
    seenLocal.add(localDueIso)
    occurrences.push({ workflowId, dueTime: due, dueTimeIso, localDueIso })
  }
  return occurrences
}

/**
 * All due instants of `trigger` with `from <= dueTime < to`, in the trigger's
 * time zone, oldest first. Invalid cron patterns throw (croner) — semantic
 * schedule validation happens here, exactly once, at occurrence time.
 */
export function computeOccurrences(
  trigger: ScheduleTrigger,
  workflowId: string,
  from: Date,
  to: Date,
): Occurrence[] {
  const cron = new Cron(trigger.cron, { timezone: trigger.timezone })
  // nextRun(prev) returns the first run strictly after prev, so stepping 1ms
  // back keeps the half-open range honest: a due instant exactly at `from` is
  // included (due instants have no milliseconds, so nothing else is caught).
  let cursor = new Date(from.getTime() - 1)
  const instants: Date[] = []
  for (;;) {
    const next = cron.nextRun(cursor)
    if (next === null) break
    if (next.getTime() >= to.getTime()) break
    if (next.getTime() <= cursor.getTime()) break // defensive: no progress
    instants.push(next)
    cursor = next
  }
  return normalizeOccurrences(trigger, workflowId, instants)
}

/**
 * The first due instant STRICTLY after `after` — the instant an alarm is
 * armed for. Implemented on the same expansion + normalization as
 * `computeOccurrences`, so the DST rules (one occurrence per day, fall-back
 * keeps the first instant) hold here too. In particular, when `after` IS the
 * fall-back day's first instant, croner's next candidate is that instant's
 * second twin, which normalization collapses back onto `after` — the loop
 * advances past it instead of returning a not-strictly-after occurrence.
 */
export function nextOccurrence(
  trigger: ScheduleTrigger,
  workflowId: string,
  after: Date,
): Occurrence | null {
  const cron = new Cron(trigger.cron, { timezone: trigger.timezone })
  let cursor = after
  for (;;) {
    // nextRun(prev) is strictly after prev — the same primitive
    // computeOccurrences steps with.
    const next = cron.nextRun(cursor)
    if (next === null) return null
    if (next.getTime() <= cursor.getTime()) return null // defensive: no progress
    const [occ] = normalizeOccurrences(trigger, workflowId, [next])
    if (occ !== undefined && occ.dueTime.getTime() > after.getTime()) return occ
    cursor = next
  }
}

// ---------------------------------------------------------------------------
// Late runs
// ---------------------------------------------------------------------------

/**
 * The DEFAULT late-run window (design decision 7 of add-offline-aware-scheduling):
 * the time until the NEXT occurrence, capped at `defaultLateWindowCapDays` — a
 * daily schedule gets a 1-day window, a weekly one up to 7 days, a monthly one
 * the cap. Supersedes the former flat 2-day default, so a machine off over a
 * weekend still catches a weekly job on Monday. Needs the occurrence (the gap
 * is measured from ITS due time), so it lives here, not in `lateWindowMs`.
 */
function defaultLateWindowMs(occ: Occurrence, trigger: ScheduleTrigger): number {
  const cap = defaultLateWindowCapDays * MS_PER_DAY
  const next = nextOccurrence(trigger, occ.workflowId, occ.dueTime)
  if (next === null) return cap // defensive: an unexpandable cron still gets the cap window
  return Math.min(next.dueTime.getTime() - occ.dueTime.getTime(), cap)
}

/**
 * When the late-run window of an occurrence closes: due time plus the window.
 * A trigger with an explicit `lateRunDays`/`lateRunHours` uses that window;
 * otherwise the default window applies (design decision 7 of
 * add-offline-aware-scheduling): due time plus the gap to the next occurrence,
 * capped at `defaultLateWindowCapDays` days.
 */
export function lateWindowEnd(occ: Occurrence, trigger: ScheduleTrigger): Date {
  if (trigger.lateRunDays !== undefined || trigger.lateRunHours !== undefined) {
    return new Date(occ.dueTime.getTime() + lateWindowMs(trigger))
  }
  return new Date(occ.dueTime.getTime() + defaultLateWindowMs(occ, trigger))
}

/**
 * Partition the occurrences of `trigger` that were missed — those due in the
 * half-open-after window `(after ?? epoch, now]` — into what still runs and
 * what never will ("missed occurrences are caught up one by one"):
 *
 * - `runnable`: window not yet closed (`lateWindowEnd >= now`), ordered oldest
 *   first, one run each.
 * - `expired`: window closed, recorded `expired-missed` so the backend can
 *   notify the user.
 *
 * Occurrences due after `now` are never included, and `after` (a watermark)
 * itself is excluded so an already-handled instant cannot be revisited.
 *
 * With `after = null` the window starts at the epoch per contract, which
 * enumerates the schedule's whole history as expired; callers that track state
 * pass the last-handled watermark instead.
 */
export function classifyMissed(
  trigger: ScheduleTrigger,
  workflowId: string,
  now: Date,
  after: Date | null,
): { runnable: Occurrence[]; expired: Occurrence[] } {
  const afterTime = (after ?? new Date(0)).getTime()
  const nowTime = now.getTime()
  // `computeOccurrences` is to-exclusive, so ask for one millisecond past
  // `now` (due instants have no milliseconds) and filter the inclusive bound
  // `after < dueTime <= now` explicitly.
  const missed = computeOccurrences(
    trigger,
    workflowId,
    new Date(afterTime),
    new Date(nowTime + 1),
  ).filter((occ) => {
    const due = occ.dueTime.getTime()
    return due > afterTime && due <= nowTime
  })
  const runnable: Occurrence[] = []
  const expired: Occurrence[] = []
  for (const occ of missed) {
    if (lateWindowEnd(occ, trigger).getTime() >= nowTime) runnable.push(occ)
    else expired.push(occ)
  }
  // Expansion is oldest first; keep that order in both partitions.
  return { runnable, expired }
}
