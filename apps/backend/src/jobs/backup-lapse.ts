import { z } from 'zod'
import { and, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { billingEvents, subscriptions, user, workflowVersions, workflows } from '../db/schema.js'
import type { Mailer } from '../auth/mailer.js'
import { composeEmail } from '../email/compose.js'

/**
 * The lapsed-backup sweep (add-billing task 2.6, design decision 7; billing
 * spec "Backups outlive a lapsed plan for 90 days"): the daily cron behind
 * `subscriptions.backup_lapsed_at`. Three phases over the subscriptions rows:
 *
 * - STAMP: a 'canceled' row whose `current_period_end` has passed and whose
 *   `backup_lapsed_at` is still null is stamped with
 *   `backup_lapsed_at = current_period_end` and the LAPSE email goes out
 *   (period ended; backups kept 90 days, deleted after; resubscribe from the
 *   Billing page to keep them).
 * - WARN: a stamped row inside the last 7 days of its 90-day window
 *   ([lapse + 83d, lapse + 90d)) gets the DELETION-WARNING email ("deleted
 *   in 7 days"), once per lapse.
 * - DELETE: a stamped row more than 90 days past its lapse (still 'canceled')
 *   loses its stored backups (workflow_versions, then workflows — the device
 *   is the source of truth; only the server copies die) and has
 *   `backup_lapsed_at` cleared, which stops every phase for the row. The
 *   account row itself is untouched (the user keeps signing in, exporting,
 *   deleting on request).
 *
 * Email dedupe: these emails are sent DIRECTLY through the Mailer (like the
 * auth emails — the notice email queue/email worker is NOT involved), so no
 * email_log row is written for them (the worker is that table's one writer).
 * Dedupe therefore rides `billing_events` marker rows whose `event_id` is the
 * deterministic `backup-lapse:<subscriptionId>` /
 * `backup-deletion-warning:<subscriptionId>` — the column's UNIQUE constraint
 * makes the claim atomic (insert-on-conflict-do-nothing), exactly the
 * "dedupe for free" the migration's idempotency key was built for. The lapse
 * marker additionally defuses the STAMP phase for a row whose backups were
 * already swept and whose `backup_lapsed_at` was cleared.
 *
 * Ordering per row — STAMP claims the marker and stamps in one transaction,
 * then emails best-effort (a failed send is logged and counted; the stamp
 * stands so the 90-day DELETION deadline can never be pushed out by a mailer
 * outage — the spec requirement is the deletion, the email is the notice).
 * WARN claims the marker, then emails; a failed send DELETES the claim so
 * tomorrow's sweep retries inside the 7-day window. The billing spec
 * "Return within 90 days" scenario is honoured by gating WARN and DELETE on
 * `status = 'canceled'`: a customer who resubscribed keeps their backups for
 * as long as they are subscribed.
 */

/** Sweep payload for the lapsed-backup cron (self-contained — the integrator's register wiring parses it). */
export const backupLapseJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type BackupLapseJob = z.infer<typeof backupLapseJobSchema>

/** Spec default: stored backups outlive a lapsed plan by 90 days. */
export const DEFAULT_KEEP_DAYS = 90
/** Spec default: the deletion-warning email fires 7 days before deletion. */
export const DEFAULT_WARN_DAYS_BEFORE = 7

const DAY_MS = 24 * 60 * 60 * 1000

/** Deterministic billing_events marker ids (UNIQUE — the dedupe key). */
export const LAPSE_MARKER_PREFIX = 'backup-lapse:'
export const WARNING_MARKER_PREFIX = 'backup-deletion-warning:'

export interface BackupLapseDeps {
  db: Db
  /** Emails go DIRECTLY through this (auth-email lane; never the notice queue). */
  mailer: Mailer
  /** Web app origin — the Billing-page link both emails carry (env WEB_ORIGIN ?? BASE_URL). */
  webOrigin: string
  log: (line: string) => void
}

export interface BackupLapseOptions {
  now?: Date
  /** Backup-keeping window in days past the lapse (spec default 90). */
  keepDays?: number
  /** The deletion warning fires this many days before deletion (spec default 7). */
  warnDaysBefore?: number
}

export interface BackupLapseResult {
  /** Rows whose backup_lapsed_at was set to their period end (STAMP phase). */
  stamped: number
  lapseEmailsSent: number
  /** Lapse emails that failed to send (the stamp stands — see module doc). */
  lapseEmailFailures: number
  warningEmailsSent: number
  /** Warning emails that failed; their marker claim is released for a retry. */
  warningEmailFailures: number
  deletedWorkflowVersions: number
  deletedWorkflows: number
  /** Rows whose backup_lapsed_at was cleared after their backups were deleted. */
  cleared: number
}

interface MarkerValues {
  eventId: string
  accountId: string
  occurredAt: Date
  payload: Record<string, unknown>
}

/**
 * Claims a dedupe marker atomically: billing_events.event_id is UNIQUE, so
 * the insert-on-conflict-do-nothing resolves TRUE exactly once per id. The
 * payload is honest marker metadata — these rows are ours, not provider
 * payloads (the webhook feed stays the only source of subscription state,
 * design decision 5).
 */
async function claimMarker(db: Db, marker: MarkerValues): Promise<boolean> {
  const inserted = await db
    .insert(billingEvents)
    .values({
      eventId: marker.eventId,
      type: 'backup-lapse-email-marker',
      provider: 'internal',
      accountId: marker.accountId,
      occurredAt: marker.occurredAt,
      payload: marker.payload,
    })
    .onConflictDoNothing({ target: billingEvents.eventId })
    .returning({ id: billingEvents.id })
  return inserted.length > 0
}

export async function runBackupLapse(deps: BackupLapseDeps, options: BackupLapseOptions = {}): Promise<BackupLapseResult> {
  const now = options.now ?? new Date()
  const keepDays = options.keepDays ?? DEFAULT_KEEP_DAYS
  const warnDaysBefore = options.warnDaysBefore ?? DEFAULT_WARN_DAYS_BEFORE
  const result: BackupLapseResult = {
    stamped: 0,
    lapseEmailsSent: 0,
    lapseEmailFailures: 0,
    warningEmailsSent: 0,
    warningEmailFailures: 0,
    deletedWorkflowVersions: 0,
    deletedWorkflows: 0,
    cleared: 0,
  }

  // --- STAMP: period ended without renewal, never stamped -------------------
  // The NOT EXISTS excludes rows whose backups were already swept (their
  // backup_lapsed_at was cleared below, which re-opens this WHERE otherwise);
  // the event_id probe rides the UNIQUE index, so it is cheap per candidate.
  const stampRows = await deps.db
    .select({
      id: subscriptions.id,
      accountId: subscriptions.accountId,
      periodEnd: subscriptions.currentPeriodEnd,
      email: user.email,
    })
    .from(subscriptions)
    .innerJoin(user, eq(user.id, subscriptions.accountId))
    .where(
      and(
        eq(subscriptions.status, 'canceled'),
        // A period end is what starts the 90-day clock; a canceled row the
        // provider never reported a period for has nothing to lapse from.
        lt(subscriptions.currentPeriodEnd, now),
        isNull(subscriptions.backupLapsedAt),
        sql`not exists (select 1 from billing_events marker where marker.event_id = ${LAPSE_MARKER_PREFIX} || ${subscriptions.id}::text)`,
      ),
    )

  for (const row of stampRows) {
    const periodEnd = row.periodEnd
    if (!periodEnd) continue // unreachable given the WHERE; keeps the type honest
    // Marker claim + stamp in ONE transaction: stamped ⇒ marker claimed, so
    // the invariant the dedupe relies on can never be half-true.
    const stamped = await deps.db.transaction(async (tx): Promise<boolean> => {
      const claimed = await tx
        .insert(billingEvents)
        .values({
          eventId: `${LAPSE_MARKER_PREFIX}${row.id}`,
          type: 'backup-lapse-email-marker',
          provider: 'internal',
          accountId: row.accountId,
          occurredAt: now,
          payload: { marker: 'backup-lapsed', subscriptionId: row.id, periodEnd: periodEnd.toISOString() },
        })
        .onConflictDoNothing({ target: billingEvents.eventId })
        .returning({ id: billingEvents.id })
      if (claimed.length === 0) return false // already processed — skip quietly
      await tx
        .update(subscriptions)
        .set({ backupLapsedAt: periodEnd })
        .where(and(eq(subscriptions.id, row.id), isNull(subscriptions.backupLapsedAt)))
      return true
    })
    if (!stamped) continue
    result.stamped += 1
    try {
      const composed = composeEmail({ kind: 'backup-lapsed', webOrigin: deps.webOrigin, periodEndedAt: periodEnd })
      await deps.mailer.send({
        to: row.email,
        kind: composed.kind,
        subject: composed.subject,
        text: composed.text,
        html: composed.html,
        accountId: row.accountId,
      })
      result.lapseEmailsSent += 1
    } catch (cause) {
      // Best-effort (see module doc): the stamp stands so the 90-day deletion
      // deadline holds; the failure is loud, not silent.
      result.lapseEmailFailures += 1
      deps.log(
        `[jobs:backup-lapse] lapse email FAILED for subscription ${row.id} (${row.email}): ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  }

  // --- WARN: inside the last 7 days of the 90-day window --------------------
  // Gated on status 'canceled': a resubscribed customer's backups must
  // survive (billing spec "Return within 90 days" — restorable while they pay).
  const warnRows = await deps.db
    .select({
      id: subscriptions.id,
      accountId: subscriptions.accountId,
      backupLapsedAt: subscriptions.backupLapsedAt,
      periodEnd: subscriptions.currentPeriodEnd,
      email: user.email,
    })
    .from(subscriptions)
    .innerJoin(user, eq(user.id, subscriptions.accountId))
    .where(
      and(
        eq(subscriptions.status, 'canceled'),
        isNotNull(subscriptions.backupLapsedAt),
        // lapse + (keep - warn) days <= now — the window opens INCLUSIVE at 83d
        sql`${subscriptions.backupLapsedAt} + make_interval(days => ${keepDays - warnDaysBefore}) <= ${now}`,
        // now < lapse + keep days — at exactly 90d the window has closed
        sql`${now} < ${subscriptions.backupLapsedAt} + make_interval(days => ${keepDays})`,
      ),
    )

  for (const row of warnRows) {
    const lapsedAt = row.backupLapsedAt
    if (!lapsedAt) continue // unreachable given the WHERE
    const claimed = await claimMarker(deps.db, {
      eventId: `${WARNING_MARKER_PREFIX}${row.id}`,
      accountId: row.accountId,
      occurredAt: now,
      payload: { marker: 'backup-deletion-warning', subscriptionId: row.id, backupLapsedAt: lapsedAt.toISOString() },
    })
    if (!claimed) continue // this lapse was already warned — never twice
    try {
      const composed = composeEmail({
        kind: 'backup-deletion-warning',
        webOrigin: deps.webOrigin,
        periodEndedAt: row.periodEnd ?? lapsedAt,
        deletionAt: new Date(lapsedAt.getTime() + keepDays * DAY_MS),
      })
      await deps.mailer.send({
        to: row.email,
        kind: composed.kind,
        subject: composed.subject,
        text: composed.text,
        html: composed.html,
        accountId: row.accountId,
      })
      result.warningEmailsSent += 1
    } catch (cause) {
      // Release the claim: the 7-day window has ~6 more daily sweeps to
      // retry, and unlike STAMP no deadline-critical state was coupled.
      await deps.db.delete(billingEvents).where(eq(billingEvents.eventId, `${WARNING_MARKER_PREFIX}${row.id}`))
      result.warningEmailFailures += 1
      deps.log(
        `[jobs:backup-lapse] deletion-warning email FAILED for subscription ${row.id} (${row.email}): ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  }

  // --- DELETE: the 90-day window closed on a still-lapsed row ----------------
  const deleteRows = await deps.db
    .select({ id: subscriptions.id, accountId: subscriptions.accountId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.status, 'canceled'),
        isNotNull(subscriptions.backupLapsedAt),
        // Strictly past the window: at exactly 90 days the backups are kept
        // (same strict-boundary discipline as the retention sweep).
        sql`${subscriptions.backupLapsedAt} + make_interval(days => ${keepDays}) < ${now}`,
      ),
    )

  for (const row of deleteRows) {
    let deletedVersions = 0
    let deletedWorkflows = 0
    await deps.db.transaction(async (tx) => {
      // workflow_versions first, then workflows — same explicit-order
      // discipline as the account-deletion job. workflow_versions' FK to
      // workflows is ON DELETE CASCADE, so the order is for the honest
      // per-table counts, not FK correctness. Soft-deleted workflows are
      // backup rows like the rest: the account's stored copies ALL die.
      const workflowIds = (
        await tx.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, row.accountId))
      ).map((workflow) => workflow.id)
      if (workflowIds.length > 0) {
        deletedVersions = (
          await tx
            .delete(workflowVersions)
            .where(inArray(workflowVersions.workflowId, workflowIds))
            .returning({ id: workflowVersions.id })
        ).length
      }
      deletedWorkflows = (
        await tx.delete(workflows).where(eq(workflows.accountId, row.accountId)).returning({ id: workflows.id })
      ).length
      // Clear the marker column: with the lapse marker present, the STAMP
      // phase skips the row forever (NOT EXISTS), so no phase re-emails or
      // re-deletes for this lapse. The account row itself is untouched.
      await tx
        .update(subscriptions)
        .set({ backupLapsedAt: null })
        .where(and(eq(subscriptions.id, row.id), isNotNull(subscriptions.backupLapsedAt)))
    })
    result.deletedWorkflowVersions += deletedVersions
    result.deletedWorkflows += deletedWorkflows
    result.cleared += 1
    deps.log(
      `[jobs:backup-lapse] deleted ${deletedVersions} workflow version(s) / ${deletedWorkflows} workflow(s) of lapsed account ${row.accountId} (subscription ${row.id}, backups kept ${keepDays}d past their lapse)`,
    )
  }

  if (result.stamped > 0 || result.warningEmailsSent > 0 || result.cleared > 0) {
    deps.log(
      `[jobs:backup-lapse] stamped ${result.stamped} / warned ${result.warningEmailsSent} / swept ${result.cleared} lapsed backup store(s)`,
    )
  }
  return result
}
