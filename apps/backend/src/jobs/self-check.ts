import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import type { Db } from '../db/client.js'
import { devices, expectedRuns, scheduleRegistrations, user, workflows } from '../db/schema.js'
import { QUEUES } from '../boss.js'
import { missedRunDedupeKey } from './payloads.js'
import { runMissedRunDetection } from './detector.js'
import type { Alerts } from './alerts.js'

/**
 * The self-check (task 9.11): a scheduled job that runs the DETECTOR against
 * a synthetic expected run and asserts the full detection path works — the
 * run flips to 'missed-notice-sent' and the notice job is enqueued. If the
 * check fails, it alerts via the Alerts interface: "the monitor is broken"
 * is exactly the silent failure the baseline forbids, so a broken detector
 * must page someone instead of quietly never sending missed-run emails.
 *
 * Mechanics:
 * - The synthetic chain (user → device → workflow → registration → expected
 *   run) uses ids prefixed `selfcheck-` and an identity under the
 *   `selfcheck-` prefix, so it is unmistakable in any table.
 * - The synthetic expected run is created already past its window + grace.
 * - One detector pass is run SCOPED to that run only.
 * - The enqueued email job gets startAfter = now + 6h: no worker can pick it
 *   up during the check, so the assertion is race-free and the job can be
 *   deleted again in cleanup.
 * - Cleanup removes the email job and the synthetic user row; everything
 *   else cascades (all FKs are ON DELETE CASCADE down this chain).
 *
 * Tests drive the same exported function synchronously (same path as the
 * scheduled job — no separate code path that could rot).
 */

export interface SelfCheckDeps {
  db: Db
  boss: PgBoss
  alerts: Alerts
  log: (line: string) => void
}

export interface SelfCheckOptions {
  now?: Date
  graceMs?: number
}

export interface SelfCheckResult {
  ok: true
  expectedRunId: string
}

/** How far into the future the synthetic notice job is parked during the check. */
const PARK_HOURS = 6

export async function runSelfCheck(deps: SelfCheckDeps, options: SelfCheckOptions = {}): Promise<SelfCheckResult> {
  const now = options.now ?? new Date()
  const graceMs = options.graceMs ?? 15 * 60 * 1000
  const marker = randomUUID()
  const accountId = `selfcheck-${marker}`
  const expectedRunId = randomUUID()

  try {
    // --- synthetic chain, past its window + grace -------------------------
    await deps.db.insert(user).values({
      id: accountId,
      name: 'Detector self-check',
      email: `${accountId}@selfcheck.invalid`,
    })
    const deviceId = randomUUID()
    await deps.db.insert(devices).values({ id: deviceId, accountId, name: 'Self-check device', tokenHash: `selfcheck-${marker}` })
    const workflowId = randomUUID()
    await deps.db.insert(workflows).values({ id: workflowId, accountId, clientId: `selfcheck-${marker}`, name: 'Self-check workflow' })
    const registrationId = randomUUID()
    await deps.db.insert(scheduleRegistrations).values({
      id: registrationId,
      deviceId,
      workflowId,
      trigger: { kind: 'daily', at: '00:00', timezone: 'UTC' },
      workflowVersion: 1,
    })
    const dueTime = new Date(now.getTime() - 2 * graceMs)
    const lateWindowEnd = new Date(now.getTime() - 1.5 * graceMs)
    await deps.db.insert(expectedRuns).values({
      id: expectedRunId,
      scheduleRegistrationId: registrationId,
      workflowId,
      deviceId,
      dueTime,
      identity: `selfcheck-${marker}@${dueTime.toISOString()}`,
      lateWindowEnd,
      state: 'expected',
    })

    // --- one scoped detector pass, same code the cron runs ----------------
    const detection = await runMissedRunDetection(deps, {
      now,
      graceMs,
      scopeExpectedRunIds: [expectedRunId],
      parkNoticeMs: PARK_HOURS * 60 * 60 * 1000,
    })
    if (!detection.expectedRunIds.includes(expectedRunId)) {
      throw new Error('detector pass did not flip the synthetic expected run')
    }
    const [after] = await deps.db
      .select({ state: expectedRuns.state })
      .from(expectedRuns)
      .where(eq(expectedRuns.id, expectedRunId))
      .limit(1)
    if (after?.state !== 'missed-notice-sent') {
      throw new Error(`synthetic run state is ${after?.state ?? 'missing'} after detection, expected 'missed-notice-sent'`)
    }
    const enqueued = await deps.boss.findJobs(QUEUES.email, { data: { dedupeKey: missedRunDedupeKey(expectedRunId) }, limit: 10 })
    if (enqueued.length === 0) {
      throw new Error('missed-run email job was not enqueued for the synthetic run')
    }

    deps.log('[jobs:self-check] detector path OK (state flipped, notice enqueued)')
    return { ok: true, expectedRunId }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    await deps.alerts.alert({
      kind: 'self-check-failed',
      message: `Missed-run detector self-check FAILED: ${message} — missed-run emails may be silently broken`,
      details: { expectedRunId },
    })
    throw cause instanceof Error ? cause : new Error(message)
  } finally {
    // --- cleanup: park + delete the notice job, drop the synthetic chain --
    try {
      const jobs = await deps.boss.findJobs(QUEUES.email, { data: { dedupeKey: missedRunDedupeKey(expectedRunId) }, limit: 10 })
      for (const job of jobs) {
        await deps.boss.deleteJob(QUEUES.email, job.id)
      }
    } catch (cleanupCause) {
      await deps.alerts.alert({
        kind: 'self-check-failed',
        message: `self-check cleanup could not delete the parked notice job: ${cleanupCause instanceof Error ? cleanupCause.message : String(cleanupCause)}`,
        details: { expectedRunId },
      })
    }
    try {
      // The synthetic email job is parked startAfter +6h so no worker races
      // this deletion; the account row cascades device/workflow/registration/
      // expected run. The parked job, if deletion failed above, would fail
      // harmlessly in hours (account gone → no recipient) — visible in the
      // queue's dead letters, never silent.
      await deps.db.delete(user).where(eq(user.id, accountId))
    } catch (cleanupCause) {
      await deps.alerts.alert({
        kind: 'self-check-failed',
        message: `self-check cleanup could not delete the synthetic account: ${cleanupCause instanceof Error ? cleanupCause.message : String(cleanupCause)}`,
        details: { expectedRunId },
      })
    }
  }
}
