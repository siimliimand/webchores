import { and, eq, isNull } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { scheduleRegistrations, workflows } from '../db/schema.js'
import type { Alerts } from '../jobs/alerts.js'
import type { HeartbeatBody } from '../routes/schemas.js'

/**
 * Scheduler health on contact (device-sync spec "Devices make regular
 * contact", design decision 1 of add-offline-aware-scheduling): every regular
 * contact lists, per registered schedule, the next due instant the device
 * holds an armed alarm for. Comparing that list with the backend's own live
 * registrations surfaces two discrepancies AT ONCE — never after a late
 * window:
 *
 * - 'missing-schedule-alarm': a REGISTERED schedule is absent from the list —
 *   the device keeps contact but lost the alarm (broken scheduler on a
 *   running Chrome);
 * - 'unexpected-schedule': the list names a clientId with NO active
 *   registration on this device — the backend did not expect that schedule.
 *
 * Exception (design decision 8 of harden-run-correctness): a schedule
 * withdrawn from this device by an OWNERSHIP MOVE
 * (`withdrawnReason: 'ownership-moved'`) is EXPECTED to still be listed
 * until the device processes the withdrawal notice delivered in this same
 * response — not a discrepancy, so no alert fires for it. After the device
 * acknowledges (disables locally), a still-listed clientId alerts as before.
 *
 * Comparison key: `workflowClientId` — the device-local id the extension
 * sends in both the registrations payload (syncSchedulesBodySchema) and the
 * heartbeat. Alert granularity mirrors reconciliation: one alert per
 * schedule, through the SAME Alerts channel (webhook when configured, stderr
 * LogAlerts otherwise).
 */

export interface SchedulerHealthInput {
  deviceId: string
  nextDue: HeartbeatBody['nextDue']
}

export interface SchedulerHealthResult {
  /** Registered clientIds missing from the heartbeat's list. */
  missing: string[]
  /** Listed clientIds with no active registration on this device. */
  unexpected: string[]
}

export async function checkSchedulerHealth(
  db: Db,
  alerts: Alerts,
  input: SchedulerHealthInput,
): Promise<SchedulerHealthResult> {
  const live = await db
    .select({ clientId: workflows.clientId, name: workflows.name })
    .from(scheduleRegistrations)
    .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
    .where(and(eq(scheduleRegistrations.deviceId, input.deviceId), isNull(scheduleRegistrations.withdrawnAt)))

  // Schedules whose withdrawal (ownership moved away) this device has not
  // acknowledged yet: its contact listing them is the normal transitional
  // state, not a lost alarm or a rogue schedule.
  const pendingWithdrawalRows = await db
    .select({ clientId: workflows.clientId })
    .from(scheduleRegistrations)
    .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
    .where(
      and(
        eq(scheduleRegistrations.deviceId, input.deviceId),
        eq(scheduleRegistrations.withdrawnReason, 'ownership-moved'),
      ),
    )
  const pendingWithdrawals = new Set(pendingWithdrawalRows.map((row) => row.clientId))

  const registered = new Map(live.map((row) => [row.clientId, row.name]))
  const reported = new Set(input.nextDue.map((entry) => entry.workflowClientId))

  const missing: string[] = []
  for (const [clientId, name] of registered) {
    if (reported.has(clientId)) continue
    missing.push(clientId)
    await alerts.alert({
      kind: 'missing-schedule-alarm',
      message: `Device contact no longer lists a next due time for registered schedule "${name}" (client ${clientId}) — its alarm may be lost while Chrome runs`,
      details: { deviceId: input.deviceId, workflowClientId: clientId },
    })
  }

  const unexpected: string[] = []
  const seenUnexpected = new Set<string>()
  for (const entry of input.nextDue) {
    if (registered.has(entry.workflowClientId) || seenUnexpected.has(entry.workflowClientId)) continue
    if (pendingWithdrawals.has(entry.workflowClientId)) continue
    seenUnexpected.add(entry.workflowClientId)
    unexpected.push(entry.workflowClientId)
    await alerts.alert({
      kind: 'unexpected-schedule',
      message: `Device contact lists a next due time for client ${entry.workflowClientId} but no schedule is registered for it on this device`,
      details: { deviceId: input.deviceId, workflowClientId: entry.workflowClientId },
    })
  }

  return { missing, unexpected }
}
