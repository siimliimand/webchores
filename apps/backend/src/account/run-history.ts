import { and, eq, inArray, lte } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { deletionLog, devices, expectedRuns, runs, stepLogs } from '../db/schema.js'

/**
 * Run-history deletion (add-account-data-rights task 1.4): the engine behind
 * POST /api/v1/account/delete-runs. One transaction that
 *
 * - deletes the account's `step_logs` FIRST, then its `runs` rows (history
 *   gone, skeleton gone);
 * - flips the account's PAST expected runs (`dueTime <= now`) to
 *   'deleted-by-user' — the pinned rule: the detector only touches
 *   state='expected' and reconciliation accounts that state, so neither ever
 *   alerts on an erased history; FUTURE occurrences stay 'expected' so
 *   monitoring continues for the schedules the user kept;
 * - writes the honest `deletion_log` row (kind 'runs', requestedVia 'self' —
 *   the route is user-only; counts jsonb).
 *
 * The scheduled workflows/devices themselves are untouched: deleting history
 * is not deleting the account.
 */

export interface RunHistoryDeletionOptions {
  /** Clock override for tests; defaults to now. */
  now?: Date
  /** Who asked (deletion_log.requested_via); the route is always 'self'. */
  requestedVia?: 'self' | 'operator'
}

export interface RunHistoryDeletionResult {
  deletedRuns: number
  deletedStepLogs: number
  /** Past expected runs flipped to 'deleted-by-user'. */
  expectedRunsMarked: number
}

export async function deleteAccountRunHistory(
  db: Db,
  accountId: string,
  options: RunHistoryDeletionOptions = {},
): Promise<RunHistoryDeletionResult> {
  const now = options.now ?? new Date()
  const requestedVia = options.requestedVia ?? 'self'

  return db.transaction(async (tx) => {
    // The account's runs hang off its devices (every ingest entry arrives on a
    // device of the account and stores a workflow of the same account, so the
    // device edge covers every row).
    const deviceIds = tx.select({ id: devices.id }).from(devices).where(eq(devices.accountId, accountId))
    const runIds = tx.select({ id: runs.id }).from(runs).where(inArray(runs.deviceId, deviceIds))

    // Step logs first (explicit FK order — testable table by table even
    // though every FK here cascades anyway).
    const deletedLogs = await tx
      .delete(stepLogs)
      .where(inArray(stepLogs.runId, runIds))
      .returning({ id: stepLogs.id })
    const deletedRuns = await tx
      .delete(runs)
      .where(inArray(runs.deviceId, deviceIds))
      .returning({ id: runs.id })

    // Pinned rule: PAST occurrences are marked (whatever state they were in —
    // a 'received' row whose run row just vanished must never re-emerge as a
    // reconciliation discrepancy), FUTURE ones stay 'expected'.
    const marked = await tx
      .update(expectedRuns)
      .set({ state: 'deleted-by-user' })
      .where(and(inArray(expectedRuns.deviceId, deviceIds), lte(expectedRuns.dueTime, now)))
      .returning({ id: expectedRuns.id })

    await tx.insert(deletionLog).values({
      kind: 'runs',
      counts: {
        runs: deletedRuns.length,
        stepLogs: deletedLogs.length,
        expectedRunsMarked: marked.length,
      },
      requestedVia,
    })

    return {
      deletedRuns: deletedRuns.length,
      deletedStepLogs: deletedLogs.length,
      expectedRunsMarked: marked.length,
    }
  })
}
