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
 *   status 'sent'), or
 * - the user erased their run history (state 'deleted-by-user',
 *   add-account-data-rights): the account's own request, never a discrepancy.
 *
 * Rows held as 'awaiting-device' (design decisions 2–3 of
 * add-offline-aware-scheduling) follow their own rule per the spec
 * ("Expected runs are reconciled against received results"):
 * - the device has made NO contact since the run began awaiting it
 *   (device_returned_at is null — the device-auth path stamps it on the
 *   first contact) → NOT a discrepancy — the computer is simply still off;
 * - the device DID return (device_returned_at set) but the state is still
 *   missing more than STUCK_LAG_MS after that FIRST return → discrepancy
 *   ('stuck-expected-run'): the device had more than an hour to deliver.
 *   (The old rule measured from devices.lastSeenAt — the server-recorded
 *   latest contact — which is inverted: a device back and heartbeating for
 *   hours without delivering was never flagged, while one that returned
 *   briefly and went off again was.)
 *   The stamp is set once per awaiting row, so a device that returns, goes
 *   off again and never delivers is still flagged — it had its chance.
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
  //    The awaiting-device rule below reads the row's device_returned_at —
  //    the first post-offline contact the device-auth path stamped.
  const cutoff = new Date(now.getTime() - graceMs - STUCK_LAG_MS)
  const candidates = await deps.db
    .select({
      id: expectedRuns.id,
      identity: expectedRuns.identity,
      state: expectedRuns.state,
      runId: expectedRuns.runId,
      workflowName: workflows.name,
      dueTime: expectedRuns.dueTime,
      deviceReturnedAt: expectedRuns.deviceReturnedAt,
    })
    .from(expectedRuns)
    .innerJoin(workflows, eq(workflows.id, expectedRuns.workflowId))
    .where(and(isNull(expectedRuns.withdrawnAt), lt(expectedRuns.lateWindowEnd, cutoff)))
    .orderBy(asc(expectedRuns.dueTime))
    .limit(1000)

  let flagged = 0
  for (const row of candidates) {
    // Awaiting rows follow the device-return rule (device-sync spec): the
    // device not having come back at all is normal life, not a discrepancy.
    if (row.state === 'awaiting-device') {
      // No return recorded → the device has not made contact since the run
      // began awaiting it. Stay quiet.
      if (row.deviceReturnedAt === null) continue
      // The device IS back — if it has been MORE than STUCK_LAG_MS since its
      // first return and the row still holds no state, the delivery is stuck.
      if (now.getTime() - row.deviceReturnedAt.getTime() <= STUCK_LAG_MS) continue
      flagged += 1
      await deps.alerts.alert({
        kind: 'stuck-expected-run',
        message: `Expected run of "${row.workflowName}" (due ${row.dueTime.toISOString()}) is held as awaiting-device but the device returned over an hour ago and no state arrived`,
        details: { expectedRunId: row.id, identity: row.identity, state: row.state },
      })
      continue
    }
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
      // 'received'/'received-after-notice'/'deleted-by-user' are accounted
      // for above (deleted-by-user in isAccountedFor — the user erased the
      // history, it can never be a discrepancy); anything else here is a
      // state we do not recognise — surface it anyway.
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
 * - 'deleted-by-user' (add-account-data-rights) → accounted: the user erased
 *   their run history; the linked run rows are gone by their own request and
 *   must never resurface as a discrepancy or alert;
 * - notice state with only failed/missing email_log rows → NOT accounted.
 */
export async function isAccountedFor(db: Db, expectedRunId: string, state: string, runId: string | null): Promise<boolean> {
  if (state === 'received' || state === 'received-after-notice' || state === 'deleted-by-user') return true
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
