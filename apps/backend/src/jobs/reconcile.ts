import { and, asc, eq, isNull, lt } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { emailLog, expectedRuns, runs, workflows } from '../db/schema.js'
import { missedRunDedupeKey } from './payloads.js'
import type { Alerts } from './alerts.js'
import type { HorizonExtender } from './horizon.js'

/**
 * Reconciliation (task 9.7, device-sync spec "Expected runs are reconciled
 * against received results"): regularly compare expected runs past their late
 * window against received results AND sent missed-run notices, and surface
 * discrepancies, so a lost result, a broken schedule or a failed detector
 * becomes visible instead of silent.
 *
 * An expected run past its window (+ grace, the detector's own lag) is
 * ACCOUNTED FOR when either:
 * - a terminal result exists (state 'received' / 'received-after-notice' or a
 *   linked run row), or
 * - a missed-run notice was SENT (email_log row with the pinned dedupe key,
 *   status 'sent').
 *
 * Everything else is a discrepancy, alerted through the Alerts channel:
 * - state 'expected' long past the window → the detector never caught it
 *   ('detector-gap' — enqueue lost or detector broken);
 * - state 'missed-notice-sent' without a SENT email_log row → the notice
 *   never materialised ('notice-undelivered' — its delivery kept failing or
 *   the job vanished); a row with only 'failed' attempts counts as
 *   undelivered per the spec's "nor a SENT missed-run notice".
 * To stay out of the detector's way (sweep every ~10 min, retries with
 * backoff), a run is only flagged once it is STUCK_LAG_MS past the detector's
 * own horizon.
 */

export interface ReconcilerDeps {
  db: Db
  alerts: Alerts
  log: (line: string) => void
  /** The sync wave's horizon extender, when the seam module is present. */
  extendHorizon?: HorizonExtender | null
}

export interface ReconciliationOptions {
  now?: Date
  /** Same grace the detector uses (kept in sync by the caller). */
  graceMs?: number
}

export interface ReconciliationResult {
  checked: number
  /** Runs flagged with an alert (discrepancies). */
  flagged: number
  /** True when the horizon extender ran (seam present). */
  horizonExtended: boolean
}

/**
 * How long past (window + grace) a run must sit before reconciliation calls
 * it stuck: the detector sweeps every ~10 minutes and email retries take
 * minutes, so an hour is generous without being silent.
 */
export const STUCK_LAG_MS = 60 * 60 * 1000

export async function runReconciliation(deps: ReconcilerDeps, options: ReconciliationOptions = {}): Promise<ReconciliationResult> {
  const now = options.now ?? new Date()
  const graceMs = options.graceMs ?? 15 * 60 * 1000

  // 1. Horizon extension (sync-wave seam): expand registrations into
  //    expected_runs first so this sweep judges a complete schedule.
  let horizonExtended = false
  if (deps.extendHorizon) {
    try {
      await deps.extendHorizon({ db: deps.db, now })
      horizonExtended = true
    } catch (cause) {
      await deps.alerts.alert({
        kind: 'detector-gap',
        message: `horizon extension failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
  }

  // 2. Sweep: expected runs past window + grace + stuck-lag, not withdrawn.
  const cutoff = new Date(now.getTime() - graceMs - STUCK_LAG_MS)
  const candidates = await deps.db
    .select({
      id: expectedRuns.id,
      identity: expectedRuns.identity,
      state: expectedRuns.state,
      runId: expectedRuns.runId,
      workflowName: workflows.name,
      dueTime: expectedRuns.dueTime,
    })
    .from(expectedRuns)
    .innerJoin(workflows, eq(workflows.id, expectedRuns.workflowId))
    .where(and(isNull(expectedRuns.withdrawnAt), lt(expectedRuns.lateWindowEnd, cutoff)))
    .orderBy(asc(expectedRuns.dueTime))
    .limit(1000)

  let flagged = 0
  for (const row of candidates) {
    const accounted = await isAccountedFor(deps.db, row.id, row.state, row.runId)
    if (accounted) continue
    flagged += 1
    if (row.state === 'expected') {
      await deps.alerts.alert({
        kind: 'detector-gap',
        message: `Expected run of "${row.workflowName}" (due ${row.dueTime.toISOString()}) is past its window with neither a result nor a sent missed-run notice — the detector missed it or its enqueue was lost`,
        details: { expectedRunId: row.id, identity: row.identity, state: row.state },
      })
    } else if (row.state === 'missed-notice-sent') {
      await deps.alerts.alert({
        kind: 'notice-undelivered',
        message: `Missed-run notice for "${row.workflowName}" (due ${row.dueTime.toISOString()}) was marked sent but never delivered — check email_log for the failure`,
        details: { expectedRunId: row.id, identity: row.identity, state: row.state },
      })
    } else {
      // 'received'/'received-after-notice' are accounted for above; anything
      // else here is a state we do not recognise — surface it anyway.
      await deps.alerts.alert({
        kind: 'stuck-expected-run',
        message: `Expected run ${row.id} is in unknown state ${row.state} past its window`,
        details: { expectedRunId: row.id, identity: row.identity, state: row.state },
      })
    }
  }

  deps.log(`[jobs:reconcile] checked ${candidates.length} expected run(s) past their window, flagged ${flagged}`)
  return { checked: candidates.length, flagged, horizonExtended }
}

/**
 * The accounting rule, exported for tests:
 * - terminal result (received states or a linked run) → accounted;
 * - a SENT missed-run notice → accounted;
 * - notice state with only failed/missing email_log rows → NOT accounted.
 */
export async function isAccountedFor(db: Db, expectedRunId: string, state: string, runId: string | null): Promise<boolean> {
  if (state === 'received' || state === 'received-after-notice') return true
  if (runId) {
    // A linked run row counts as a received result even in a pre-receive state.
    const [run] = await db.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).limit(1)
    if (run) return true
  }
  const [notice] = await db
    .select({ status: emailLog.status })
    .from(emailLog)
    .where(eq(emailLog.dedupeKey, missedRunDedupeKey(expectedRunId)))
    .limit(1)
  return notice?.status === 'sent'
}
