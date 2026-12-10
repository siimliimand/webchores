/**
 * The chronic repair-failure counter (add-repair-flow task 3.4, design
 * decision 8): `WorkflowRecord.repairFailures` counts CONSECUTIVE failed
 * repairs —
 * (a) a run of a repair-provenance version failing page-changed at the SAME
 *     step the last accepted repair fixed (detected in the host's
 *     `finalizeWaiting`), or
 * (b) a repair session reaching its attempt limit with no valid proposal
 *     (detected in `repair/session.ts`).
 *
 * BOTH increments append a change-log entry ("both increments are logged").
 * At the second failure the schedule pauses through the existing pause path
 * (`pauseForRepairExhausted` — flag + alarms cleared + the record-again
 * notice) with `pausedReason: 'repair-exhausted'`, plus a change-log entry
 * naming the pause. A CLEAN run resets the counter to 0 (host/reporting.ts).
 *
 * Pure over the stores apart from the injected `pause` dep — the pause needs
 * `chrome.alarms` (the schedule's alarms are cleared), which the callers
 * inject (`pauseForRepairExhausted` bound to their alarms slice); unit tests
 * inject a recorder. Unpaired/unscheduled workflows simply have no schedule
 * entry and the pause is an honest no-op.
 */

import { appendChangeLog, incrementRepairFailures, loadRepairFailures, loadWorkflowRecord } from '../lib/stores'

/** Consecutive failed repairs before the schedule pauses (design decision 8: at 2). */
export const REPAIR_FAILURE_PAUSE_THRESHOLD = 2

export interface RecordRepairFailureOptions {
  /** The caller's clock (ISO timestamps and the change-log entry). */
  now: Date
  /** Names the failure in the increment's change-log entry. */
  detail: string
  /**
   * The chronic pause (task 3.4): `pauseForRepairExhausted` bound to the
   * caller's alarms slice. Called ONLY when the count reaches the
   * threshold; returns false when nothing was scheduled here (honest no-op).
   */
  pause: (workflowId: string) => Promise<boolean>
  /** The schedules-store mutation hook (the registration push must follow a pause). */
  onSchedulesChanged?: () => void
}

/**
 * Counts one failed repair: increments the workflow's counter, appends the
 * increment's change-log entry, and — at the threshold — pauses the
 * schedule with `pausedReason: 'repair-exhausted'` plus a change-log entry
 * naming the pause. Returns the new count.
 */
export async function recordRepairFailure(workflowId: string, opts: RecordRepairFailureOptions): Promise<number> {
  const before = await loadRepairFailures(workflowId)
  const count = await incrementRepairFailures(workflowId)
  const record = await loadWorkflowRecord(workflowId)
  const name = record?.name ?? workflowId
  await appendChangeLog(workflowId, {
    at: opts.now.toISOString(),
    kind: 'repair',
    detail: `${name}: repair failed (${count} in a row, was ${before}) — ${opts.detail}`,
  })
  if (count < REPAIR_FAILURE_PAUSE_THRESHOLD) return count
  const paused = await opts.pause(workflowId)
  await appendChangeLog(workflowId, {
    at: opts.now.toISOString(),
    kind: 'repair',
    detail: paused
      ? `${name}: repairs failed ${count} times in a row — the schedule is paused (repair-exhausted). Record the job again instead of repairing it.`
      : `${name}: repairs failed ${count} times in a row — no schedule exists here to pause.`,
  })
  if (paused) opts.onSchedulesChanged?.()
  return count
}
