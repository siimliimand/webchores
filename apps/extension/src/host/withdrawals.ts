/**
 * Device duty for schedule-ownership moves (task 5.2, design decision 8 of
 * harden-run-correctness): the backend lists workflows withdrawn from THIS
 * device in every contact response (`withdrawnWorkflows` — heartbeat and
 * schedules sync) until the device's next schedules sync no longer carries
 * the workflow (that is the ack). Disabling the local schedule is what
 * makes the next payload omit it, so this module is the ack mechanism.
 *
 * "Disabled" = fully UNSCHEDULED here: both alarms cleared, the schedule
 * entry and watermark removed, an `unscheduled` change-log entry appended,
 * and a side-panel notice recorded. The workflow itself stays on the device
 * (its record and history are untouched) — approving it again on this
 * device simply moves ownership back (the approval screen names the owner
 * before that).
 *
 * Re-delivery is idempotent: an entry with no local schedule left (already
 * withdrawn, or never scheduled here) is skipped, so a repeated list never
 * doubles notices or churns stores. Like every host module this file never
 * touches `chrome.*`: storage through the stores, alarms through AlarmsDep.
 */

import {
  addDeviceNotice,
  loadSchedules,
  recordScheduleChange,
  removeSchedule,
  removeScheduleWatermark,
} from '../lib/stores'
import type { WithdrawnWorkflowRef } from '../lib/backend'
import type { AlarmsDep } from './types'
import { workflowAlarmName } from './scheduler'
import { earlyCheckAlarmName } from './signIn'

export interface WithdrawalOptions {
  /** Injected clock — the notice moment. */
  now: Date
  alarms: AlarmsDep
  /**
   * Called when at least one schedule was disabled: the backend payload
   * changed (the workflow is omitted from the next full-state push — the
   * ack). Fire-and-forget by contract; the schedules sync owns its retries.
   */
  onSchedulesChanged?: () => void
}

/**
 * Disable the local schedule of every listed workflow and record one
 * side-panel notice per workflow. @returns the client ids actually
 * disabled (those that still had a local schedule).
 */
export async function applyWithdrawnWorkflows(refs: readonly WithdrawnWorkflowRef[], opts: WithdrawalOptions): Promise<string[]> {
  const disabled: string[] = []
  for (const ref of refs) {
    const entry = (await loadSchedules())[ref.clientId]
    if (entry === undefined) continue // nothing scheduled here: the next sync already acks
    await opts.alarms.clear(workflowAlarmName(ref.clientId))
    await opts.alarms.clear(earlyCheckAlarmName(ref.clientId))
    await removeSchedule(ref.clientId)
    await removeScheduleWatermark(ref.clientId)
    try {
      await recordScheduleChange(ref.clientId, entry.version, false, 'schedule withdrawn: ownership moved to another device')
    } catch (error) {
      // The audit entry needs the record; the schedule itself is already
      // disabled either way — never let the notice/ack fail on it.
      console.error('[bwa] withdrawn-schedule change-log entry failed', error)
    }
    await addDeviceNotice(
      {
        kind: 'withdrawn',
        workflowId: ref.clientId,
        workflowName: ref.name,
        text: `“${ref.name}” is now scheduled on another device — its schedule was disabled here.`,
      },
      opts.now,
    )
    disabled.push(ref.clientId)
  }
  if (disabled.length > 0) opts.onSchedulesChanged?.()
  return disabled
}
