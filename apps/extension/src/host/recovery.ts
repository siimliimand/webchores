/**
 * The shared worker-restart recovery (tasks 4.8/5.2 wiring, extracted for
 * task 9.13/B3): the exact sequence every start path in background.ts runs
 * — schedule rebuild FIRST (alarms are wiped on install/update/browser
 * restart; the schedules store is the source of truth), then run recovery
 * (active run resumed/restarted from persisted state, queue re-drained).
 *
 * Extracted verbatim from the three inline listeners so the EXTENSION-
 * UPDATE path (runtime.onInstalled with reason 'update': alarms wiped,
 * storage kept) is unit-testable: a fresh FakeAlarms over the same storage
 * must come back with the schedules' alarms recreated AND queued/waiting
 * runs recovered. The background's listeners additionally run the in-page
 * registration, the delivery catch-up and the uninstall URL refresh —
 * chrome-only concerns that stay there.
 */

import type { Host } from './types'
import type { Scheduler } from './scheduler'

export interface WorkerRecoveryDeps {
  scheduler: Pick<Scheduler, 'rebuildSchedules'>
  host: Pick<Host, 'recoverRuns'>
}

export interface WorkerRecoveryOptions {
  /**
   * The interruption reason for run recovery (task 9.13/B2): the
   * browser-startup path passes `chrome-restart` (no tab survives a browser
   * restart); every other path keeps the `tab-gone` default.
   */
  interruptionReason?: 'tab-gone' | 'chrome-restart'
  /**
   * Called as soon as the schedule rebuild has settled (success or failure),
   * BEFORE run recovery. The device heartbeat hangs here: it reads the alarms
   * Chrome holds, and a contact made while the rebuild is still re-arming the
   * wiped alarms reports healthy schedules as missing (a false
   * `missing-schedule-alarm` alert on every update/restart). Fire-and-forget.
   */
  onSchedulesRebuilt?: () => void
}

export interface WorkerRecoveryResult {
  /** Workflows whose alarms were rebuilt from the schedules store. */
  rebuilt: number
  /** Active runs resumed or restarted. */
  resumed: number
}

/**
 * One full recovery pass. Recovery failures are logged and swallowed per
 * concern (rebuildSchedules already isolates per workflow) — a failed
 * rebuild must not stop run recovery, exactly like the inline wiring's
 * independent `void …catch` calls.
 */
export async function runWorkerRecovery(deps: WorkerRecoveryDeps, options: WorkerRecoveryOptions = {}): Promise<WorkerRecoveryResult> {
  let rebuilt = 0
  try {
    rebuilt = await deps.scheduler.rebuildSchedules()
  } catch (error) {
    console.error('[bwa] rebuildSchedules failed', error)
  }
  try {
    options.onSchedulesRebuilt?.()
  } catch (error) {
    console.error('[bwa] onSchedulesRebuilt failed', error)
  }
  let resumed = 0
  try {
    resumed = await deps.host.recoverRuns(
      options.interruptionReason !== undefined ? { interruptionReason: options.interruptionReason } : undefined,
    )
  } catch (error) {
    console.error('[bwa] recoverRuns failed', error)
  }
  return { rebuilt, resumed }
}
