/**
 * Run-recovery hook: on service-worker start, find interrupted runs (Chrome
 * restart, killed worker, vanished tab), check and resume or stop them
 * (design.md decision 7, watchdog/interruption rules).
 *
 * Stub for task 4.1; the runner host (task group 5) replaces the body with
 * the real recovery and keeps this signature.
 */

import { NotImplementedError } from '../lib/errors'

/**
 * Recover interrupted runs.
 * @returns the number of runs resumed.
 */
export async function recoverRuns(): Promise<number> {
  throw new NotImplementedError('recoverRuns — interrupted-run recovery (task group 5)')
}
