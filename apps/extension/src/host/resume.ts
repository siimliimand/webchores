/**
 * Run recovery after a service-worker or browser restart (task 4.8).
 *
 * The active run is persisted at every step boundary; recovery decides how
 * to continue it:
 *
 * - tab alive AND its window still exists → `resume`: the machine continues
 *   from the saved step (re-running a read-only step is safe) and the
 *   watchdog is re-armed by the normal running path;
 * - tab gone → `interrupted` with a REASON HINT (task 9.13/B2): browser
 *   startup recovers with `chrome-restart`, every other path keeps
 *   `tab-gone` — report fidelity only, the machine's restart budget is
 *   reason-agnostic. Either way the machine restarts from step 1 with
 *   `restartCount++` — the restart budget of two is the MACHINE's rule; a
 *   third interruption ends `failed-and-notified`
 *   (RESTART_BUDGET_EXHAUSTED). The host re-opens the automation window and
 *   drives the restarted pass with `resume`.
 * - a kill-switch hold interrupts nothing: the active run is stopped
 *   (`stop-request`), queued runs stay held.
 *
 * Waiting runs stay waiting (they keep their tab and resume via
 * `resumeWaiting` when their signal arrives); queued runs remain queued and
 * the queue is re-drained (`startup`). Badge recomputes at the end.
 */

import { isTerminal, isWaiting, type RunState } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import type { MaybeStartReason } from './types'

/** The slice of the host recovery needs (runner.ts provides it). */
export interface RecoverHost {
  isHeld(): Promise<boolean>
  loadActiveRun(): Promise<RunState | null>
  /** Latest known doc for the run's workflow (cached from start, else from the store). */
  loadRunDoc(workflowId: string): Promise<WorkflowDocument | undefined>
  /** A waiting status found in the active slot (crash between writes): park it. */
  parkWaiting(state: RunState): Promise<void>
  clearActiveRun(): Promise<void>
  tabAlive(runId: string): Promise<boolean>
  advanceActive(event: import('@bwa/interpreter').MachineEvent): Promise<void>
  maybeStartNext(reason: MaybeStartReason): Promise<void>
  recomputeBadge(): Promise<void>
}

/** Why an interrupted recovery restarts the run (report fidelity, B2). */
export type RecoveryInterruptionReason = 'tab-gone' | 'chrome-restart'

export interface RecoverRunsOptions {
  /**
   * The interruption reason the recovery should report when the run's tab
   * is gone: `chrome-restart` on the browser-startup path (the whole
   * browser restarted — no tab could have survived), `tab-gone` everywhere
   * else (worker death while the browser lived on). The machine's budget is
   * reason-agnostic; this only lands in the failure report.
   */
  interruptionReason?: RecoveryInterruptionReason
}

/** @returns the number of active runs resumed or restarted (0 or 1). */
export async function recoverRunsFlow(host: RecoverHost, options: RecoverRunsOptions = {}): Promise<number> {
  const interruptionReason = options.interruptionReason ?? 'tab-gone'
  let resumed = 0
  const active = await host.loadActiveRun()

  if (active !== null) {
    if (isWaiting(active.status)) {
      // A crash between "park waiting" and "clear active slot": finish the park.
      await host.parkWaiting(active)
    } else if (!isTerminal(active.status)) {
      if (await host.isHeld()) {
        await host.advanceActive({ type: 'stop-request' })
      } else if (await host.tabAlive(active.runId)) {
        // Continue from the saved step; the running path re-arms the watchdog.
        await host.advanceActive({ type: 'resume' })
        resumed = 1
      } else {
        // Restart from step 1 (machine-enforced budget of two), reporting
        // the threaded reason (chrome-restart on the startup path).
        await host.advanceActive({ type: 'interrupted', reason: interruptionReason })
        resumed = 1
      }
    } else {
      // Terminal state left in the active slot (crash mid-finalize): clean up.
      await host.clearActiveRun()
    }
  }

  // Queued runs remain queued; drain the queue now that the worker is back.
  await host.maybeStartNext('startup')
  await host.recomputeBadge()
  return resumed
}
