import { and, eq, inArray, isNull } from 'drizzle-orm'
import { scheduleTriggerSchema, type ScheduleTrigger } from '@bwa/workflow-schema'
import type { Db } from '../db/client.js'
import { expectedRuns, scheduleRegistrations, workflows } from '../db/schema.js'
import { httpError } from '../routes/helpers.js'
import type { SyncSchedulesBody } from '../routes/schemas.js'

/**
 * Device schedule registration (task 9.5) — POST /api/v1/sync/schedules.
 *
 * The DEVICE is the source of truth: the payload is the device's COMPLETE
 * schedule state, so this is a full-state replace per device
 * (`replaceDeviceRegistrations`), followed by the horizon extension
 * (`extendExpectedRunHorizon`) that materializes new `expected_runs`.
 *
 * Semantics:
 * - Every payload schedule upserts the account's workflow row by (accountId,
 *   clientId — reviving a soft-deleted one: a workflow being scheduled is
 *   alive) and the device's registration row by (deviceId, workflowId) —
 *   trigger + workflowVersion updated, `withdrawnAt` cleared (re-registration
 *   revives the row), and its still-open expected runs that were withdrawn
 *   while the registration was absent are UN-withdrawn.
 * - Registrations absent from the payload (by workflowClientId) or explicitly
 *   listed in `withdrawn` are stamped `withdrawnAt` — plus their still-open
 *   (`state='expected'`, not yet withdrawn) expected runs, so the missed-run
 *   detector never emails for a schedule the device no longer has. Received
 *   history keeps its rows (audit).
 * - Trigger shapes are validated with the SHARED `scheduleTriggerSchema`
 *   before any write: the backend must interpret the trigger (occurrence
 *   expansion), so contract drift surfaces as a 400 — same philosophy as the
 *   strictObject ingest entries. The stored trigger stays the verbatim JSON
 *   from the device.
 * - Disabled/deleted workflows need no server-side rule: the device simply
 *   does not send them (they arrive as absent → withdrawn).
 */

export interface ReplaceRegistrationsOptions {
  deviceId: string
  accountId: string
  schedules: SyncSchedulesBody['schedules']
  withdrawnClientIds: string[]
  now?: Date
}

export interface ReplaceRegistrationsResult {
  /** Registrations upserted (revived rows included). */
  registered: number
  /** Registrations stamped withdrawn by this call. */
  withdrawn: number
}

export interface ValidatedSchedule {
  workflowClientId: string
  workflowName: string
  trigger: ScheduleTrigger
  workflowVersion: number
}

/**
 * Validates every payload trigger with the shared schema BEFORE touching the
 * database, so one bad trigger rejects the whole batch (full-state payloads
 * are all-or-nothing: the device re-syncs after fixing its data).
 */
export function validateSchedules(schedules: SyncSchedulesBody['schedules']): ValidatedSchedule[] {
  return schedules.map((schedule, index) => {
    const parsed = scheduleTriggerSchema.safeParse(schedule.trigger)
    if (!parsed.success) {
      throw httpError(400, 'validation-error', {
        issues: parsed.error.issues.map((issue) => ({
          path: `schedules.${index}.trigger.${issue.path.map(String).join('.')}`,
          message: issue.message,
        })),
      })
    }
    return { ...schedule, trigger: parsed.data }
  })
}

export async function replaceDeviceRegistrations(
  db: Db,
  opts: ReplaceRegistrationsOptions,
): Promise<ReplaceRegistrationsResult> {
  const now = opts.now ?? new Date()
  const validated = validateSchedules(opts.schedules)
  const result: ReplaceRegistrationsResult = { registered: 0, withdrawn: 0 }

  await db.transaction(async (tx) => {
    const payloadClientIds = new Set<string>()

    for (const schedule of validated) {
      payloadClientIds.add(schedule.workflowClientId)

      const [workflow] = await tx
        .insert(workflows)
        .values({
          accountId: opts.accountId,
          clientId: schedule.workflowClientId,
          name: schedule.workflowName,
          deletedAt: null,
        })
        .onConflictDoUpdate({
          target: [workflows.accountId, workflows.clientId],
          set: { name: schedule.workflowName, deletedAt: null },
        })
        .returning({ id: workflows.id })
      const workflowId = workflow!.id

      const [registration] = await tx
        .insert(scheduleRegistrations)
        .values({
          deviceId: opts.deviceId,
          workflowId,
          trigger: schedule.trigger,
          workflowVersion: schedule.workflowVersion,
          withdrawnAt: null,
        })
        .onConflictDoUpdate({
          target: [scheduleRegistrations.deviceId, scheduleRegistrations.workflowId],
          set: { trigger: schedule.trigger, workflowVersion: schedule.workflowVersion, withdrawnAt: null },
        })
        .returning({ id: scheduleRegistrations.id })
      const registrationId = registration!.id
      result.registered += 1

      // Revival: expected runs that were withdrawn while this registration
      // was absent are expected again (the schedule is back). Only rows still
      // in state 'expected' are revived — received/missed states keep their
      // history.
      await tx
        .update(expectedRuns)
        .set({ withdrawnAt: null })
        .where(
          and(
            eq(expectedRuns.scheduleRegistrationId, registrationId),
            eq(expectedRuns.state, 'expected'),
          ),
        )
    }

    // Full-state withdrawal: every live registration of THIS DEVICE whose
    // workflow is absent from the payload or explicitly listed in
    // `withdrawn` (explicit wins; both stamp `withdrawnAt` once).
    const liveRows = await tx
      .select({ id: scheduleRegistrations.id, clientId: workflows.clientId })
      .from(scheduleRegistrations)
      .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
      .where(
        and(
          eq(scheduleRegistrations.deviceId, opts.deviceId),
          isNull(scheduleRegistrations.withdrawnAt),
        ),
      )
    const withdrawnIds = liveRows
      .filter(
        (row) =>
          !payloadClientIds.has(row.clientId) || opts.withdrawnClientIds.includes(row.clientId),
      )
      .map((row) => row.id)

    if (withdrawnIds.length > 0) {
      await tx
        .update(scheduleRegistrations)
        .set({ withdrawnAt: now })
        .where(inArray(scheduleRegistrations.id, withdrawnIds))

      // Still-open expected runs of withdrawn registrations stop counting for
      // the detector (rows stay — history).
      await tx
        .update(expectedRuns)
        .set({ withdrawnAt: now })
        .where(
          and(
            inArray(expectedRuns.scheduleRegistrationId, withdrawnIds),
            eq(expectedRuns.state, 'expected'),
            isNull(expectedRuns.withdrawnAt),
          ),
        )
      result.withdrawn = withdrawnIds.length
    }
  })

  return result
}
