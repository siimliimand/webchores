import { and, eq, isNull } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { scheduleRegistrations, workflows } from '../db/schema.js'
import type { Alerts } from '../jobs/alerts.js'
import type { HeartbeatBody } from '../routes/schemas.js'

/**
 * Scheduler health on contact (device-sync spec "Devices make regular
 * contact", design decision 1 of add-offline-aware-scheduling; the explicit
 * `missing` report per fix-offline-and-recorder-review design decision 1):
 * every regular contact lists, per locally approved schedule, the alarm the
 * device ACTUALLY holds (`nextDueTime` = the pending alarm's `scheduledTime`)
 * and NAMES the schedules it found no alarm for (`missing`). Comparing that
 * against the backend's own live registrations surfaces three discrepancies
 * AT ONCE — never after a late window:
 *
 * - 'missing-schedule-alarm' (device-reported): the device itself says a
 *   schedule's alarm is gone — the most direct lost-alarm signal. One alert
 *   per reported entry, with a message saying the device re-arms it from
 *   storage right after this contact (so a single alert per report is the
 *   steady state of a device healing itself — still loud on every beat
 * *before* the heal, which is the point);
 * - 'missing-schedule-alarm' (absent from the list): a REGISTERED schedule
 *   appears in neither `nextDue` nor `missing` — the device keeps contact
 *   but silently dropped the schedule (broken payload/scheduler). A schedule
 *   the device reports in `missing` is accounted for and must NOT
 *   double-alert here;
 * - 'unexpected-schedule': the list names a clientId with NO active
 *   registration on this device — the backend did not expect that schedule
 *   (logic unchanged by the `missing` field).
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
  /** The clientIds the DEVICE reported holding no alarm for (schema-defaulted to empty). */
  missing: HeartbeatBody['missing']
}

export interface SchedulerHealthResult {
  /** Registered clientIds reported missing by the device itself. */
  reportedMissing: string[]
  /** Registered clientIds absent from BOTH the next-due list and the device's missing report. */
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
  // Dedup the device's own report (a malformed client could repeat an id;
  // the alert fires once per schedule either way).
  const reportedMissingIds = [...new Set(input.missing)]

  // 1. The device's explicit report — the most direct lost-alarm signal.
  //    Alerted even when the id matches no registration (an unregistered
  //    name in `missing` is odd, but silencing a device that says "I hold no
  //    alarm" would be the exact silent failure this channel exists to
  //    prevent); `unexpected-schedule` stays scoped to `nextDue` as before.
  const reportedMissing: string[] = []
  for (const clientId of reportedMissingIds) {
    reportedMissing.push(clientId)
    const name = registered.get(clientId)
    await alerts.alert({
      kind: 'missing-schedule-alarm',
      message:
        `Device contact reports schedule ${name !== undefined ? `"${name}" ` : ''}(client ${clientId}) with NO armed alarm` +
        ' — the device itself reported it missing and re-arms it from storage after this contact',
      details: { deviceId: input.deviceId, workflowClientId: clientId, source: 'device-reported' },
    })
  }

  // 2. Registered schedules absent from BOTH lists: a silent drop (the
  //    device neither holds the alarm nor knows it lost it). Device-reported
  //    entries are accounted for by the alert above — never double-alerted.
  const missing: string[] = []
  for (const [clientId, name] of registered) {
    if (reported.has(clientId) || reportedMissingIds.includes(clientId)) continue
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

  return { reportedMissing, missing, unexpected }
}
