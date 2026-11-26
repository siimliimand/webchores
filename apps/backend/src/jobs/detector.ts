import { and, eq, isNull, lt, or } from 'drizzle-orm'
import { fromDrizzle } from 'pg-boss'
import type { PgBoss } from 'pg-boss'
import { sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { expectedRuns, workflows } from '../db/schema.js'
import { QUEUES } from '../boss.js'
import { EMAIL_SEND_OPTIONS, missedRunDedupeKey, type EmailJobPayload } from './payloads.js'
import type { Alerts } from './alerts.js'

/**
 * Missed-run detection (task 9.7, device-sync spec "Missed runs are detected
 * and reported"). A scheduled run whose late window ended more than GRACE
 * ago without a result counts as missed: the detector enqueues a missed-run
 * email job (pinned seam, dedupeKey `missed-run:<expectedRunId>`) and flips
 * the expected run to 'missed-notice-sent' — the flip and the enqueue happen
 * in ONE database transaction (pg-boss send through the drizzle adapter), so
 * neither can happen without the other.
 *
 * The detector ONLY touches state='expected' rows. States 'received' /
 * 'received-after-notice' belong to the ingest wave — a result arriving after
 * the notice is theirs to record, never ours to overwrite.
 */

export interface DetectorDeps {
  db: Db
  boss: PgBoss
  alerts: Alerts
  log: (line: string) => void
}

export interface DetectorOptions {
  /** Clock override for tests; defaults to now. */
  now?: Date
  /** Grace in milliseconds past late_window_end (env JOBS_MISSED_RUN_GRACE_MINUTES in the worker). */
  graceMs?: number
  /** Restrict the sweep to these expected run ids (the self-check scopes one synthetic run). */
  scopeExpectedRunIds?: string[]
  /**
   * Park the enqueued notice this many milliseconds into the future
   * (startAfter). The self-check uses this so no worker can consume the
   * synthetic notice while the check asserts on it.
   */
  parkNoticeMs?: number
}

export interface DetectionResult {
  /** Rows this pass flipped to 'missed-notice-sent' and enqueued a notice for. */
  detected: number
  expectedRunIds: string[]
}

/** Default grace: 15 minutes (env-tunable via JOBS_MISSED_RUN_GRACE_MINUTES). */
export const DEFAULT_GRACE_MS = 15 * 60 * 1000

/**
 * One detector pass. Rows already flipped (or received) are skipped by the
 * state filter; the per-row UPDATE re-checks state so two concurrent passes
 * cannot both enqueue for the same run.
 */
export async function runMissedRunDetection(deps: DetectorDeps, options: DetectorOptions = {}): Promise<DetectionResult> {
  const now = options.now ?? new Date()
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const cutoff = new Date(now.getTime() - graceMs)

  const conditions = [
    eq(expectedRuns.state, 'expected'),
    isNull(expectedRuns.withdrawnAt),
    lt(expectedRuns.lateWindowEnd, cutoff),
  ]
  if (options.scopeExpectedRunIds && options.scopeExpectedRunIds.length > 0) {
    conditions.push(or(...options.scopeExpectedRunIds.map((id) => eq(expectedRuns.id, id)))!)
  }

  const candidates = await deps.db
    .select({ id: expectedRuns.id })
    .from(expectedRuns)
    .where(and(...conditions))
    .limit(500)

  const flippedIds: string[] = []
  for (const candidate of candidates) {
    const expectedRunId = candidate.id
    try {
      // The email queue needs the account on the payload (pinned seam);
      // expected_runs reaches it via its workflow row. A row that vanished
      // mid-sweep (device unpaired) skips with a note instead of aborting.
      const [owner] = await deps.db
        .select({ accountId: workflows.accountId })
        .from(expectedRuns)
        .innerJoin(workflows, eq(workflows.id, expectedRuns.workflowId))
        .where(eq(expectedRuns.id, expectedRunId))
        .limit(1)
      if (!owner) {
        await deps.alerts.alert({
          kind: 'detector-gap',
          message: `expected run ${expectedRunId} vanished before its notice was enqueued`,
          details: { expectedRunId },
        })
        continue
      }
      const payload: EmailJobPayload = {
        kind: 'missed-run',
        accountId: owner.accountId,
        expectedRunId,
        dedupeKey: missedRunDedupeKey(expectedRunId),
      }

      await deps.db.transaction(async (tx) => {
        // Atomic claim: only a pass that sees state='expected' enqueues.
        const claimed = await tx
          .update(expectedRuns)
          .set({ state: 'missed-notice-sent' })
          .where(and(eq(expectedRuns.id, expectedRunId), eq(expectedRuns.state, 'expected'), isNull(expectedRuns.withdrawnAt)))
          .returning({ id: expectedRuns.id })
        if (claimed.length === 0) return // another pass (or ingest) got there first

        // Same transaction: job + state flip commit together or not at all.
        await deps.boss.send(QUEUES.email, payload, {
          ...EMAIL_SEND_OPTIONS,
          singletonKey: payload.dedupeKey,
          ...(options.parkNoticeMs !== undefined ? { startAfter: new Date(now.getTime() + options.parkNoticeMs) } : {}),
          db: fromDrizzle(tx, sql),
        })
        flippedIds.push(expectedRunId)
      })
    } catch (cause) {
      // The transaction rolled back: state is back to 'expected', no job was
      // committed. Surface loudly; the next sweep retries.
      await deps.alerts.alert({
        kind: 'detector-gap',
        message: `missed-run detection failed for expected run ${expectedRunId}: ${cause instanceof Error ? cause.message : String(cause)}`,
        details: { expectedRunId },
      })
    }
  }

  if (flippedIds.length > 0) {
    deps.log(`[jobs:detector] detected ${flippedIds.length} missed run(s)`)
  }
  return { detected: flippedIds.length, expectedRunIds: flippedIds }
}

