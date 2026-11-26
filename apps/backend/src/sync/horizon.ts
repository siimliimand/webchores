import { and, eq, isNull, max } from 'drizzle-orm'
import {
  MS_PER_DAY,
  lateWindowEnd,
  nextOccurrence,
  occurrenceIdentity,
  scheduleTriggerSchema,
  type ScheduleTrigger,
} from '@bwa/workflow-schema'
import type { Db } from '../db/client.js'
import { expectedRuns, scheduleRegistrations, workflows } from '../db/schema.js'

/**
 * Expected-run horizon extension (task 9.5). Turns live schedule
 * registrations into concrete `expected_runs` rows — the rows the missed-run
 * detector (9.7) sweeps — using the SHARED occurrence code
 * (`@bwa/workflow-schema`), so the backend's expected instants are exactly
 * the instants the device arms alarms for (decision 7). Due instants are
 * computed in the trigger's own time zone, including the DST rules encoded in
 * `computeOccurrences`/`nextOccurrence`.
 *
 * Horizon rules (documented for the jobs wave, which calls this on a sweep):
 *
 * - Window: `[from, now + horizonDays)` per registration, where
 *   `from = max(now, the registration's highest materialized due time)` — a
 *   per-registration watermark derived from the data itself, so repeated calls
 *   only APPEND instants that are not on disk yet.
 * - Bound: expansion stops at whichever comes first, the horizon end or
 *   `maxOccurrencesPerRegistration` occurrences (a `* * * * *` cron would
 *   otherwise expand 10 080 rows for a 7-day horizon).
 * - Idempotent: rows insert with `ON CONFLICT (device_id, identity) DO
 *   NOTHING`; identities are `occurrenceIdentity(workflowClientId, dueIso)`,
 *   the same key ingest matches against. Calling this twice (schedules sync
 *   then the hourly reconciliation sweep) never duplicates or rewrites rows.
 * - State: every inserted row starts `state='expected'` with
 *   `lateWindowEnd = lateWindowEnd(occurrence, trigger)`. Revival of rows that
 *   were withdrawn while a registration was absent is NOT done here —
 *   `replaceDeviceRegistrations` (re-registration) owns that.
 * - Scope: only live registrations (`withdrawnAt IS NULL`). Invalid stored
 *   triggers (should not happen — registration validates the shape) are
 *   skipped and counted, never thrown.
 */
export const DEFAULT_HORIZON_DAYS = 7
export const DEFAULT_MAX_OCCURRENCES_PER_REGISTRATION = 1000

export interface ExtendExpectedRunHorizonOptions {
  db: Db
  /** Expand only this device's registrations; omit for all live registrations. */
  deviceId?: string
  /** "Now" for the window; defaults to the current time. */
  now?: Date
  /** Expand until now + horizonDays (see DEFAULT_HORIZON_DAYS). */
  horizonDays?: number
  /** Per-registration occurrence cap (see DEFAULT_MAX_OCCURRENCES_PER_REGISTRATION). */
  maxOccurrencesPerRegistration?: number
}

export interface ExtendExpectedRunHorizonResult {
  /** Live registrations examined. */
  scanned: number
  /** New expected_runs rows inserted. */
  inserted: number
  /** Registrations whose stored trigger no longer parses (skipped). */
  skippedInvalidTrigger: number
}

interface LiveRegistration {
  id: string
  deviceId: string
  workflowId: string
  clientId: string
  trigger: unknown
}

export async function extendExpectedRunHorizon(
  opts: ExtendExpectedRunHorizonOptions,
): Promise<ExtendExpectedRunHorizonResult> {
  const now = opts.now ?? new Date()
  const horizonDays = opts.horizonDays ?? DEFAULT_HORIZON_DAYS
  const cap = opts.maxOccurrencesPerRegistration ?? DEFAULT_MAX_OCCURRENCES_PER_REGISTRATION
  const to = new Date(now.getTime() + horizonDays * MS_PER_DAY)

  const registrations: LiveRegistration[] = await opts.db
    .select({
      id: scheduleRegistrations.id,
      deviceId: scheduleRegistrations.deviceId,
      workflowId: scheduleRegistrations.workflowId,
      clientId: workflows.clientId,
      trigger: scheduleRegistrations.trigger,
    })
    .from(scheduleRegistrations)
    .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
    .where(
      opts.deviceId
        ? and(
            eq(scheduleRegistrations.deviceId, opts.deviceId),
            isNull(scheduleRegistrations.withdrawnAt),
          )
        : isNull(scheduleRegistrations.withdrawnAt),
    )

  const result: ExtendExpectedRunHorizonResult = {
    scanned: registrations.length,
    inserted: 0,
    skippedInvalidTrigger: 0,
  }

  for (const registration of registrations) {
    const parsed = scheduleTriggerSchema.safeParse(registration.trigger)
    if (!parsed.success) {
      result.skippedInvalidTrigger += 1
      continue
    }
    const trigger: ScheduleTrigger = parsed.data

    // Watermark: the highest due time this registration already materialized.
    // max() comes back through raw SQL — coerce defensively (Date | string).
    const [watermark] = await opts.db
      .select({ maxDue: max(expectedRuns.dueTime) })
      .from(expectedRuns)
      .where(eq(expectedRuns.scheduleRegistrationId, registration.id))
    const rawMaxDue = watermark?.maxDue
    const watermarkDue = rawMaxDue == null ? null : new Date(rawMaxDue)
    const from =
      watermarkDue && watermarkDue.getTime() > now.getTime() ? watermarkDue : now

    // nextOccurrence is strictly-after; one millisecond back keeps a due
    // instant exactly at `from` (e.g. the watermark itself) inside the window.
    let cursor = new Date(from.getTime() - 1)
    const rows: Array<typeof expectedRuns.$inferInsert> = []
    for (;;) {
      if (rows.length >= cap) break
      const occ = nextOccurrence(trigger, registration.clientId, cursor)
      if (!occ || occ.dueTime.getTime() >= to.getTime()) break
      cursor = occ.dueTime
      rows.push({
        scheduleRegistrationId: registration.id,
        workflowId: registration.workflowId,
        deviceId: registration.deviceId,
        dueTime: occ.dueTime,
        identity: occurrenceIdentity(registration.clientId, occ.dueTimeIso),
        lateWindowEnd: lateWindowEnd(occ, trigger),
        state: 'expected',
      })
    }
    if (rows.length === 0) continue

    const inserted = await opts.db
      .insert(expectedRuns)
      .values(rows)
      .onConflictDoNothing({ target: [expectedRuns.deviceId, expectedRuns.identity] })
      .returning({ id: expectedRuns.id })
    result.inserted += inserted.length
  }

  return result
}
