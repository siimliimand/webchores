import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { scheduleTriggerSchema, type ScheduleTrigger } from '@bwa/workflow-schema'
import type { Db } from '../db/client.js'
import { expectedRuns, scheduleRegistrations, workflows } from '../db/schema.js'
import { httpError } from '../routes/helpers.js'
import type { SyncSchedulesBody } from '../routes/schemas.js'
import { writeAuditEntries, type WorkflowAuditEntry } from './audit.js'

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
 * - OWNERSHIP (design decision 8 of harden-run-correctness, task 5.1): a
 *   workflow's schedule has ONE owning device — the account's single live
 *   registration (partial unique index
 *   `schedule_registrations_workflow_live_unique`). When a payload schedule's
 *   workflow is live-registered by ANOTHER device, ownership moves: the old
 *   row is stamped `withdrawnAt` + `withdrawnReason: 'ownership-moved'` and
 *   its still-open expected runs are withdrawn, in the same transaction that
 *   revives the new device's row. The former owner learns about it in its
 *   next contact response (`withdrawnWorkflows` — see
 *   `listPendingWithdrawals`), disables its local schedule, and its next
 *   schedules sync no longer carries the workflow — which stamps
 *   `withdrawnReason: 'device'` and acknowledges the notice.
 * - STALE full-state syncs must not steal the schedule back: if the payload
 *   names a workflow whose withdrawal from THIS device is still
 *   unacknowledged (`withdrawnReason: 'ownership-moved'`) while another
 *   device owns it, that entry is DROPPED — no revival, no ownership move —
 *   and returned in the response's `withdrawnWorkflows`, so the device
 *   disables it in the same exchange. A deliberate move-back re-approval
 *   works afterwards: the acknowledging sync omits the workflow once, then a
 *   fresh registration moves ownership again. When NO device owns the
 *   schedule (e.g. the other owner was unpaired), a stale entry is allowed to
 *   re-register — there is no owner to steal from.
 * - Registrations absent from the payload (by workflowClientId) or explicitly
 *   listed in `withdrawn` are stamped `withdrawnAt` +
 *   `withdrawnReason: 'device'` — plus their still-open (`state='expected'`,
 *   not yet withdrawn) expected runs, so the missed-run detector never emails
 *   for a schedule the device no longer has. Received history keeps its rows
 *   (audit). The 'device' reason also ACKNOWLEDGES a pending
 *   'ownership-moved' notice for the same workflow.
 * - Trigger shapes are validated with the SHARED `scheduleTriggerSchema`
 *   before any write: the backend must interpret the trigger (occurrence
 *   expansion), so contract drift surfaces as a 400 — same philosophy as the
 *   strictObject ingest entries. The stored trigger stays the verbatim JSON
 *   from the device.
 * - Disabled/deleted workflows need no server-side rule: the device simply
 *   does not send them (they arrive as absent → withdrawn).
 *
 * Concurrency: the workflow-row upsert precedes the ownership check and takes
 * the row's transaction lock, so two devices registering the same workflow
 * serialize instead of racing the partial unique index.
 */

export interface ReplaceRegistrationsOptions {
  deviceId: string
  accountId: string
  schedules: SyncSchedulesBody['schedules']
  withdrawnClientIds: string[]
  now?: Date
}

export interface ReplaceRegistrationsResult {
  /** Registrations upserted (revived rows included; dropped stale entries excluded). */
  registered: number
  /** Registrations stamped withdrawn by this call. */
  withdrawn: number
  /**
   * The workflows withdrawn from THIS device by ownership moves, still
   * unacknowledged after this replace — the response's `withdrawnWorkflows`.
   * Normally the dropped stale entries (see above); empty once the device's
   * payload no longer carries the moved workflows.
   */
  withdrawnWorkflows: WithdrawnWorkflowRef[]
}

/**
 * One entry of the contact response's `withdrawnWorkflows` list (pinned wire
 * shape, harden-run-correctness task 5.1 — the extension's withdrawal
 * notice consumes this EXACTLY):
 *
 * ```json
 * { "withdrawnWorkflows": [
 *   { "clientId": "wf-1",            // device-local workflow id (store key)
 *     "name": "Daily statements",    // workflow name, for the side panel
 *     "withdrawnAt": "2026-12-09T12:00:00.000Z" // when ownership moved away
 *   }
 * ]}
 * ```
 *
 * Listed until the device's own schedules sync no longer carries the
 * workflow (acknowledgement), re-delivered on every contact in between
 * (HTTP responses can be lost). Ordered by clientId for determinism.
 */
export interface WithdrawnWorkflowRef {
  clientId: string
  name: string
  withdrawnAtIso: string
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

/**
 * The workflows withdrawn from a device by ownership moves that it has not
 * acknowledged yet — the `withdrawnWorkflows` of every contact response
 * (heartbeat + schedules). A registration stamped
 * `withdrawnReason: 'ownership-moved'` IS pending: the reason is cleared
 * exactly when the device's own payload drops the workflow ('device') or
 * re-registers it (revival).
 */
export async function listPendingWithdrawals(
  db: Db,
  opts: { deviceId: string },
): Promise<WithdrawnWorkflowRef[]> {
  const rows = await db
    .select({
      clientId: workflows.clientId,
      name: workflows.name,
      withdrawnAt: scheduleRegistrations.withdrawnAt,
    })
    .from(scheduleRegistrations)
    .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
    .where(
      and(
        eq(scheduleRegistrations.deviceId, opts.deviceId),
        eq(scheduleRegistrations.withdrawnReason, 'ownership-moved'),
      ),
    )
    .orderBy(asc(workflows.clientId))
  // withdrawnAt is never null when the reason is set (single write site);
  // coerce defensively so a shape drift degrades to a skipped entry, not a 500.
  return rows.flatMap((row) =>
    row.withdrawnAt === null
      ? []
      : [{ clientId: row.clientId, name: row.name, withdrawnAtIso: row.withdrawnAt.toISOString() }],
  )
}

export async function replaceDeviceRegistrations(
  db: Db,
  opts: ReplaceRegistrationsOptions,
): Promise<ReplaceRegistrationsResult> {
  const now = opts.now ?? new Date()
  const validated = validateSchedules(opts.schedules)
  const result: ReplaceRegistrationsResult = {
    registered: 0,
    withdrawn: 0,
    withdrawnWorkflows: [],
  }

  await db.transaction(async (tx) => {
    const payloadClientIds = new Set<string>()
    // Audit entries accumulated across the payload (task 1.1) and written in
    // THIS transaction before it commits.
    const auditEntries: WorkflowAuditEntry[] = []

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

      // Ownership check FIRST (the upsert above holds the workflow row's
      // lock, so concurrent registrations of this workflow serialize): at
      // most one live registration exists per workflow — the partial unique
      // index enforces what this move logic maintains.
      const [currentOwner] = await tx
        .select({ id: scheduleRegistrations.id, deviceId: scheduleRegistrations.deviceId })
        .from(scheduleRegistrations)
        .where(
          and(eq(scheduleRegistrations.workflowId, workflowId), isNull(scheduleRegistrations.withdrawnAt)),
        )
        .limit(1)
      const ownedElsewhere = currentOwner !== undefined && currentOwner.deviceId !== opts.deviceId

      if (ownedElsewhere) {
        // Stale-payload guard: a workflow this device still lists but was
        // moved away from (unacknowledged 'ownership-moved') must not steal
        // the schedule back. Drop the entry; the response lists it so the
        // device disables its local schedule in this exchange.
        const [unacknowledged] = await tx
          .select({ id: scheduleRegistrations.id })
          .from(scheduleRegistrations)
          .where(
            and(
              eq(scheduleRegistrations.deviceId, opts.deviceId),
              eq(scheduleRegistrations.workflowId, workflowId),
              eq(scheduleRegistrations.withdrawnReason, 'ownership-moved'),
            ),
          )
          .limit(1)
        if (unacknowledged) continue
      }

      if (ownedElsewhere) {
        // Ownership move: withdraw the old owner's registration + its
        // still-open expected runs (the detector must not email for
        // occurrences that moved), then revive this device's row below. A
        // late catch-up result from the old device still settles its
        // expected-run row (ingest matches without the withdrawn filter)
        // and is flagged duplicate-device — the accepted edge of decision 8.
        await tx
          .update(scheduleRegistrations)
          .set({ withdrawnAt: now, withdrawnReason: 'ownership-moved' })
          .where(eq(scheduleRegistrations.id, currentOwner!.id))
        await tx
          .update(expectedRuns)
          .set({ withdrawnAt: now })
          .where(
            and(
              eq(expectedRuns.scheduleRegistrationId, currentOwner!.id),
              eq(expectedRuns.state, 'expected'),
              isNull(expectedRuns.withdrawnAt),
            ),
          )
        // Audit (task 1.1): ONE schedule-moved entry naming BOTH devices —
        // the new owner is the actor, the former owner rides in `detail`
        // (device-sync spec "Schedule moves to a second device"). Not
        // written for entries dropped as stale (below) — those moved
        // nothing.
        auditEntries.push({
          accountId: opts.accountId,
          workflowId,
          event: 'schedule-moved',
          version: schedule.workflowVersion,
          actorKind: 'device',
          actorId: opts.deviceId,
          detail: { fromDeviceId: currentOwner!.deviceId, toDeviceId: opts.deviceId },
        })
      }

      const [registration] = await tx
        .insert(scheduleRegistrations)
        .values({
          deviceId: opts.deviceId,
          workflowId,
          trigger: schedule.trigger,
          workflowVersion: schedule.workflowVersion,
          withdrawnAt: null,
          withdrawnReason: null,
        })
        .onConflictDoUpdate({
          target: [scheduleRegistrations.deviceId, scheduleRegistrations.workflowId],
          set: {
            trigger: schedule.trigger,
            workflowVersion: schedule.workflowVersion,
            withdrawnAt: null,
            withdrawnReason: null,
          },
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

    // Full-state withdrawal + acknowledgement: every registration of THIS
    // DEVICE whose workflow is absent from the payload or explicitly listed
    // in `withdrawn` (explicit wins):
    // - a LIVE row is stamped `withdrawnAt` + `withdrawnReason: 'device'` —
    //   the device dropped the schedule itself, so no withdrawal notice is
    //   owed — plus its still-open expected runs (`state='expected'`, not yet
    //   withdrawn), so the missed-run detector never emails for a schedule
    //   the device no longer has. Received history keeps its rows (audit).
    // - a row already withdrawn with reason 'ownership-moved' is ACKNOWLEDGED
    //   (reason flips to 'device'; `withdrawnAt` keeps the original move
    //   instant): the payload proves the device no longer arms the workflow,
    //   so its contact responses stop listing it. Legacy withdrawn rows
    //   (reason null) stay untouched — no notice was ever pending on them.
    const allRows = await tx
      .select({
        id: scheduleRegistrations.id,
        clientId: workflows.clientId,
        withdrawnAt: scheduleRegistrations.withdrawnAt,
        withdrawnReason: scheduleRegistrations.withdrawnReason,
      })
      .from(scheduleRegistrations)
      .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
      .where(eq(scheduleRegistrations.deviceId, opts.deviceId))
    const affected = allRows.filter(
      (row) =>
        !payloadClientIds.has(row.clientId) || opts.withdrawnClientIds.includes(row.clientId),
    )
    const withdrawnIds = affected.filter((row) => row.withdrawnAt === null).map((row) => row.id)
    const acknowledgedIds = affected
      .filter((row) => row.withdrawnAt !== null && row.withdrawnReason === 'ownership-moved')
      .map((row) => row.id)

    if (withdrawnIds.length > 0) {
      await tx
        .update(scheduleRegistrations)
        .set({ withdrawnAt: now, withdrawnReason: 'device' })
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
    if (acknowledgedIds.length > 0) {
      await tx
        .update(scheduleRegistrations)
        .set({ withdrawnReason: 'device' })
        .where(inArray(scheduleRegistrations.id, acknowledgedIds))
    }

    // The audit entries join the same transaction (task 1.1).
    await writeAuditEntries(tx, auditEntries, now)
  })

  // Post-processing pending list: entries dropped as stale keep their
  // 'ownership-moved' stamp — exactly what the device must learn now.
  result.withdrawnWorkflows = await listPendingWithdrawals(db, { deviceId: opts.deviceId })
  return result
}
