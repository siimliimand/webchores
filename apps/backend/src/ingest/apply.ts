import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import { occurrenceIdentity } from '@bwa/workflow-schema'
import { QUEUES } from '../boss.js'
import type { AuthenticatedDevice } from '../pairing.js'
import type { Db } from '../db/client.js'
import { expectedRuns, runChangeLines, runWaits, runs, scheduleRegistrations, stepLogs, workflows, workflowVersions, type RunStatus } from '../db/schema.js'
import { enqueueEmailJob, runNoticeDedupeKey, type EmailJobPayload } from '../jobs/payloads.js'
import { attachmentPollDelayMs, hasAttachOutput } from '../email/attachments.js'
import type { IngestBody, RunResultEntry, SignInEmailEntry } from '../routes/schemas.js'

/**
 * Run-result ingest (task 9.6) — the POST /api/v1/ingest handler's engine.
 *
 * Idempotency model (NO processed-entry table — the schema is frozen; every
 * effect is naturally idempotent, so re-delivery of the same entry — or the
 * whole batch — is safe):
 *
 * - `runs` upserts by (deviceId, clientRunId), last write wins: a waiting
 *   entry ('sign-in-requested', 'ask-human') followed by the terminal entry
 *   for the same clientRunId updates the row in place. A 'skipped-superseded'
 *   entry carries `supersededBy` (the occurrence that replaced it), stored
 *   verbatim on the row.
 * - `step_logs` are replaced wholesale per run (delete + insert by seq), so a
 *   re-delivered entry cannot duplicate or append logs. A download step's
 *   `captureMethod` (add-soak-evidence-report task 1.1) rides the entry and
 *   is stored on the row.
 * - The wait history (add-soak-evidence-report, design decision 1): a
 *   waiting entry opens a `run_waits` row unless the run's row for that kind
 *   already exists (re-delivery is a no-op) or the run was already terminal
 *   (stale, out-of-order delivery); any other status closes the open rows.
 *   The runs row itself keeps the last-write-wins meaning above.
 * - Expected-run matching (pinned seam 1): an entry with a scheduledDueTime
 *   matches `expected_runs` by (deviceId, occurrenceIdentity(workflowClientId,
 *   dueIso)) — the SAME identity function the device schedules with. 'expected'
 *   → 'received'; 'missed-notice-sent' → 'received-after-notice' (a late real
 *   outcome still lands after a missed-run notice went out); 'awaiting-device'
 *   → 'received' (design decision 3 of add-offline-aware-scheduling: the
 *   device settles the rows it was holding, silently — no notice was ever sent
 *   for an awaiting run, and a late arrival emails nothing). The transitions
 *   are conditional updates: once out of a matchable state, re-delivery is a
 *   no-op. On-demand entries (null due time) store directly without matching.
 * - Email jobs (pinned seam 2) enqueue through the jobs wave's
 *   `enqueueEmailJob` into the `email` queue; `dedupeKey` identity is theirs
 *   to enforce downstream, the `runs.noticeSentAt` marker is the durable
 *   "notice already sent" guard THIS side checks before enqueueing.
 *
 * Everything per entry runs in ONE transaction; email enqueues happen AFTER
 * the transaction commits (pg-boss is a separate connection — a rolled-back
 * entry must never leave a phantom job). A failed enqueue is logged, not
 * fatal: the entry is stored, and a later re-delivery re-tries the enqueue
 * while `noticeSentAt` is still null.
 */

/** Run states that wait for a human — the run is not over, no notice yet. */
const WAITING_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(['sign-in-requested', 'ask-human'])

/**
 * The Watch change-lines hold ceiling (add-watch-workflows design decision
 * 7, the run-attachments pattern): `expires_at` = ingest + 72 h, swept by
 * the change-lines cleanup job for rows whose notice never went out; rows
 * whose notice DID go out are deleted at send time by the email worker
 * (send-then-delete), so 72 h is a ceiling, never a target.
 */
const CHANGE_LINES_TTL_MS = 72 * 60 * 60 * 1000

export function isTerminalRunStatus(status: RunStatus): boolean {
  return !WAITING_RUN_STATUSES.has(status)
}

export interface IngestDeps {
  db: Db
  /** Started pg-boss (JOBS_ENABLED) or null — without it entries still store, only emails skip. */
  boss: PgBoss | null
}

export interface ApplyIngestOptions {
  now?: Date
  /** Structured sink for non-fatal ingest notes (enqueue failures, dedupe hits). */
  log?: (line: string) => void
}

export interface ApplyIngestResult {
  /** Number of entries applied (one transaction each). */
  accepted: number
}

/** The queue-level dedupe guard: skip when an identical job is still queued. */
async function enqueueIngestEmailJob(
  boss: PgBoss,
  payload: EmailJobPayload,
  log: (line: string) => void,
  options: { startAfter?: Date } = {},
): Promise<void> {
  const pending = await boss.findJobs(QUEUES.email, { key: payload.dedupeKey, queued: true })
  if (pending.length > 0) return // identical job already waiting — worker-side dedupeKey check covers the rest
  const jobId = await enqueueEmailJob(boss, payload, options)
  if (jobId === null) {
    log(`[ingest] email job deduped by pg-boss (already queued/active): ${payload.dedupeKey}`)
  }
}

/** Applies a batch, one transaction per entry, then enqueues resulting email jobs. */
export async function applyIngestEntries(
  deps: IngestDeps,
  device: AuthenticatedDevice,
  body: IngestBody,
  options: ApplyIngestOptions = {},
): Promise<ApplyIngestResult> {
  const log = options.log ?? (() => {}) // routes pass request.log; silent default keeps tests quiet
  const now = options.now ?? new Date()
  const postCommitJobs: EmailJobPayload[] = []
  // add-email-file-attachments: dedupeKeys whose notice must wait for the file
  // upload (first attempt +15 s). A Set keyed by dedupeKey keeps the
  // postCommitJobs shape untouched for every other producer.
  const delayedNoticeKeys = new Set<string>()

  for (const entry of body.entries) {
    if (entry.kind === 'sign-in-email') {
      postCommitJobs.push(...signInEmailJobs(device, entry))
      continue
    }
    await applyRunResultEntry(deps, device, entry, { now, postCommitJobs, delayedNoticeKeys })
  }

  for (const payload of postCommitJobs) {
    if (!deps.boss) continue // jobs disabled (dev/test): entry effects are stored, emails are not enqueued
    try {
      const startAfter = delayedNoticeKeys.has(payload.dedupeKey)
        ? // Seam 2 (add-email-file-attachments): the result lands first, the
          // attachment upload follows within seconds — give it the +15 s head
          // start instead of firing the notice immediately.
          new Date(now.getTime() + attachmentPollDelayMs(0))
        : undefined
      await enqueueIngestEmailJob(deps.boss, payload, log, startAfter ? { startAfter } : {})
    } catch (cause) {
      log(`[ingest] email enqueue failed for ${payload.dedupeKey}: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  return { accepted: body.entries.length }
}

/** Seam 2: sign-in-email entries → 'sign-in' (reason 'run') / 'grouped-sign-in' ('early-check'). */
function signInEmailJobs(device: AuthenticatedDevice, entry: SignInEmailEntry): EmailJobPayload[] {
  // A sign-in request with no sites cannot produce a meaningful email (the
  // email worker would reject the payload); store-side there is nothing to
  // write for sign-in entries, so this is a pure no-op.
  if (entry.payload.sites.length === 0) return []
  return [
    {
      kind: entry.payload.reason === 'run' ? 'sign-in' : 'grouped-sign-in',
      accountId: device.accountId,
      sites: entry.payload.sites,
      ...(entry.payload.extId !== undefined ? { extId: entry.payload.extId } : {}),
      dedupeKey: `signin-email:${entry.id}`,
    },
  ]
}

/** Applies one run-result entry inside its own transaction. */
async function applyRunResultEntry(
  deps: IngestDeps,
  device: AuthenticatedDevice,
  entry: RunResultEntry,
  ctx: { now: Date; postCommitJobs: EmailJobPayload[]; delayedNoticeKeys: Set<string> },
): Promise<void> {
  await deps.db.transaction(async (tx) => {
    // The workflow row backs the FK; (accountId, clientId) is the identity.
    const [workflow] = await tx
      .insert(workflows)
      .values({ accountId: device.accountId, clientId: entry.workflowClientId, name: entry.workflowName })
      .onConflictDoUpdate({
        target: [workflows.accountId, workflows.clientId],
        set: { name: entry.workflowName },
      })
      .returning({ id: workflows.id })

    // Normalize the due instant through Date→toISOString so the identity half
    // matches the horizon extension byte-for-byte (both sides produce
    // millisecond-trailing UTC).
    const scheduledDueTime = entry.scheduledDueTime === null ? null : new Date(entry.scheduledDueTime)
    const occurrenceIdentityValue =
      scheduledDueTime === null
        ? null
        : occurrenceIdentity(entry.workflowClientId, scheduledDueTime.toISOString())

    // Last-write-wins upsert: waiting → terminal re-delivery updates the row.
    // supersededBy is stored verbatim (present only on skipped-superseded —
    // the schema's cross-field refinement rejects it on any other status).
    const supersededBy = entry.supersededBy ?? null

    // The status BEFORE this entry: a waiting entry delivered after a
    // terminal one is a stale re-delivery (out-of-order delivery), and it
    // must not reopen a wait on a finished run. Read inside the same
    // transaction, before the upsert overwrites the row.
    const [previous] = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(and(eq(runs.deviceId, device.id), eq(runs.clientRunId, entry.runId)))
      .limit(1)
    const previousTerminal = previous !== undefined && isTerminalRunStatus(previous.status)

    // Duplicate-device flag (task 5.3, design decision 8 of
    // harden-run-correctness): a SCHEDULED result from a device that does not
    // own the workflow's schedule — the accepted edge where a former owner's
    // catch-up lands before its first successful contact. The run is STORED
    // and flagged (never rejected); on-demand runs have no schedule to
    // co-own, so they never flag. At most one live registration exists per
    // workflow (ownership partial unique index), so this probe is exact.
    // Recomputed on re-delivery (last-write-wins semantics, like every other
    // column): a result delivered before the move stays unflagged — the flag
    // carries what the backend knew at write time.
    let duplicateDevice = false
    if (entry.triggerKind === 'schedule') {
      const [owner] = await tx
        .select({ deviceId: scheduleRegistrations.deviceId })
        .from(scheduleRegistrations)
        .where(
          and(
            eq(scheduleRegistrations.workflowId, workflow!.id),
            isNull(scheduleRegistrations.withdrawnAt),
          ),
        )
        .limit(1)
      duplicateDevice = owner !== undefined && owner.deviceId !== device.id
    }

    const [run] = await tx
      .insert(runs)
      .values({
        deviceId: device.id,
        workflowId: workflow!.id,
        clientRunId: entry.runId,
        status: entry.status,
        startedAt: new Date(entry.startedAt),
        finishedAt: entry.finishedAt === null ? null : new Date(entry.finishedAt),
        scheduledDueTime,
        triggerKind: entry.triggerKind,
        noticeWanted: entry.noticeWanted,
        occurrenceIdentity: occurrenceIdentityValue,
        supersededBy,
        duplicateDevice,
      })
      .onConflictDoUpdate({
        target: [runs.deviceId, runs.clientRunId],
        set: {
          workflowId: workflow!.id,
          status: entry.status,
          startedAt: new Date(entry.startedAt),
          finishedAt: entry.finishedAt === null ? null : new Date(entry.finishedAt),
          scheduledDueTime,
          triggerKind: entry.triggerKind,
          noticeWanted: entry.noticeWanted,
          occurrenceIdentity: occurrenceIdentityValue,
          supersededBy,
          duplicateDevice,
        },
      })
      .returning({ id: runs.id, noticeSentAt: runs.noticeSentAt })

    // WAIT HISTORY (add-soak-evidence-report, design decision 1 + task 1.3):
    // the run row above is last-write-wins, so a wait followed by a terminal
    // state would be lost — the waiting periods live in `run_waits` instead.
    //
    // Times are the DEVICE's record, not the arrival instant: results queue
    // on the device while the backend is unreachable (the soak's
    // backend-offline-day drill), so arrival can lag the real wait by a day.
    // A wait starts at the latest instant in the waiting entry's own log (the
    // step that paused); it ends at the next entry's `finishedAt` (terminal)
    // or, for a move to the other waiting kind, at that entry's own latest
    // log instant. Each falls back to the arrival instant and is clamped to
    // it, and an end is never before its start.
    //
    // Idempotency: a waiting entry opens a wait ONLY when the run has no
    // wait of the same kind AND site yet (open or closed: a re-delivered wait
    // is a no-op against the open row, a stale one against the closed row)
    // and the run was not already terminal (out-of-order delivery must not
    // open a wait on a finished run). A same-kind wait on ANOTHER site (a
    // second portal of the same workflow asks for sign-in) closes the
    // earlier one and opens its own. Any other status closes every open
    // wait; with none open it is a no-op, so re-delivery changes nothing.
    const entryInstant = latestEntryInstant(entry, ctx.now)
    const closeAt = (at: Date) => sql`greatest(${runWaits.startedAt}, ${at.toISOString()}::timestamptz)`
    if (WAITING_RUN_STATUSES.has(entry.status)) {
      const origin = entry.waitingOrigin ?? null
      const [existing] = await tx
        .select({ id: runWaits.id })
        .from(runWaits)
        .where(
          and(
            eq(runWaits.runId, run!.id),
            eq(runWaits.kind, entry.status),
            origin === null ? isNull(runWaits.siteOrigin) : eq(runWaits.siteOrigin, origin),
          ),
        )
        .limit(1)
      if (existing === undefined && !previousTerminal) {
        // A new wait ends every other open wait of this run (the other kind,
        // or the same kind on another site) — one open wait per run.
        await tx
          .update(runWaits)
          .set({ endedAt: closeAt(entryInstant) })
          .where(and(eq(runWaits.runId, run!.id), isNull(runWaits.endedAt)))
        await tx.insert(runWaits).values({
          runId: run!.id,
          kind: entry.status,
          siteOrigin: origin,
          startedAt: entryInstant,
        })
      }
    } else {
      const endedAt = entry.finishedAt !== null ? clampToNow(new Date(entry.finishedAt), ctx.now) : ctx.now
      await tx
        .update(runWaits)
        .set({ endedAt: closeAt(endedAt) })
        .where(and(eq(runWaits.runId, run!.id), isNull(runWaits.endedAt)))
    }

    // Replace the run's logs wholesale (re-delivery cannot duplicate or append).
    await tx.delete(stepLogs).where(eq(stepLogs.runId, run!.id))
    if (entry.log.length > 0) {
      await tx.insert(stepLogs).values(
        entry.log.map((step, index) => ({
          runId: run!.id,
          seq: index,
          stepId: step.stepId,
          type: step.type,
          status: step.status,
          startedAt: new Date(step.startedAt),
          finishedAt: step.finishedAt === null ? null : new Date(step.finishedAt),
          locatorMatched: step.locatorMatched,
          checks: step.checks,
          warnings: step.warnings,
          error: step.error,
          captureMethod: step.captureMethod ?? null,
        })),
      )
    }

    // Watch summary (add-watch-workflows, decision 7): the transient data a
    // Watch notice composes from — the new-item count, the baseline marker
    // and (only when the workflow declared `includeChanges`) the changed
    // lines. Stored in run_change_lines ONLY — never copied into runs or
    // step_logs (privacy spec: the lines are the one piece of page content
    // the backend holds, by the user's explicit choice, until the email is
    // accepted). A result without any watch field is not a watch result: no
    // row. `runId` is unique — a re-delivered entry updates the row in place
    // (last write wins, like the runs upsert above).
    if (entry.changeCount !== undefined || entry.baselineSavedCount !== undefined) {
      const watchValues = {
        accountId: device.accountId,
        runId: run!.id,
        changeCount: entry.changeCount ?? 0,
        baselineSavedCount: entry.baselineSavedCount ?? null,
        lines: entry.changeLines ?? null,
        expiresAt: new Date(ctx.now.getTime() + CHANGE_LINES_TTL_MS),
      }
      await tx
        .insert(runChangeLines)
        .values(watchValues)
        .onConflictDoUpdate({
          target: runChangeLines.runId,
          set: {
            changeCount: watchValues.changeCount,
            baselineSavedCount: watchValues.baselineSavedCount,
            lines: watchValues.lines,
            expiresAt: watchValues.expiresAt,
          },
        })
    }

    // Pinned seam 1: match the expected run by (deviceId, identity). Three
    // conditional updates — each fires at most once per expected run, so
    // re-delivery cannot flip the state back. The awaiting-device settle is
    // detected via returning() because it silences the notice below (spec
    // "Device returns": a settled awaiting run never emails).
    let settledFromAwaiting = false
    if (occurrenceIdentityValue !== null) {
      await tx
        .update(expectedRuns)
        .set({ state: 'received', runId: run!.id })
        .where(
          and(
            eq(expectedRuns.deviceId, device.id),
            eq(expectedRuns.identity, occurrenceIdentityValue),
            eq(expectedRuns.state, 'expected'),
          ),
        )
      await tx
        .update(expectedRuns)
        .set({ state: 'received-after-notice', runId: run!.id })
        .where(
          and(
            eq(expectedRuns.deviceId, device.id),
            eq(expectedRuns.identity, occurrenceIdentityValue),
            eq(expectedRuns.state, 'missed-notice-sent'),
          ),
        )
      const settled = await tx
        .update(expectedRuns)
        .set({ state: 'received', runId: run!.id })
        .where(
          and(
            eq(expectedRuns.deviceId, device.id),
            eq(expectedRuns.identity, occurrenceIdentityValue),
            eq(expectedRuns.state, 'awaiting-device'),
          ),
        )
        .returning({ id: expectedRuns.id })
      settledFromAwaiting = settled.length > 0
    }

    // Pinned seam 2: one notice per run, terminal outcomes only, gated on the
    // worker's durable marker (runs.noticeSentAt — the email worker sets it
    // after sending). kind 'failure' for failed-and-notified, else 'run-notice'.
    //
    // Notice kinds (design decision 9 of harden-run-correctness): FAILURE
    // notices are ALWAYS sent — a failed-and-notified result emails
    // regardless of noticeWanted (run-observability spec: "Failure, sign-in
    // and missed-run notices MUST always be sent"). SUCCESS notices ride the
    // device's `noticeWanted` flag: the DEVICE counts successful runs per
    // approved version and sets the flag for the first two — and for every
    // run of a workflow where the user turned success notices on — so the
    // backend deliberately does NOT duplicate that count (design decision 9).
    // A run settled from 'awaiting-device' never emails (design decision 3):
    // no missed-run notice went out for it, and its late arrival IS the
    // outcome — e.g. an expired-missed settles silently.
    const isFailure = entry.status === 'failed-and-notified'
    if (
      (isFailure || (entry.noticeWanted && isTerminalRunStatus(entry.status))) &&
      run!.noticeSentAt === null &&
      !settledFromAwaiting
    ) {
      const kind = isFailure ? 'failure' : 'run-notice'
      const dedupeKey = runNoticeDedupeKey(run!.id)
      ctx.postCommitJobs.push({
        kind,
        accountId: device.accountId,
        runId: run!.id,
        dedupeKey,
      })
      // Seam 2 (add-email-file-attachments): an attach workflow's SUCCESS
      // notice waits for the file upload before its first attempt. The doc
      // lookup rides this entry's transaction (latest version wins; no rows /
      // missing doc ⇒ behave exactly as today — the fallback for never-synced
      // docs). Failures and non-attach workflows keep the immediate enqueue.
      if (kind === 'run-notice' && entry.status === 'succeeded') {
        const [version] = await tx
          .select({ doc: workflowVersions.doc })
          .from(workflowVersions)
          .where(eq(workflowVersions.workflowId, workflow!.id))
          .orderBy(desc(workflowVersions.version))
          .limit(1)
        if (version !== undefined && hasAttachOutput(version.doc)) {
          ctx.delayedNoticeKeys.add(dedupeKey)
        }
      }
    }
  })
}

/** A device-reported instant, never later than the arrival instant. */
function clampToNow(at: Date, now: Date): Date {
  return Number.isNaN(at.getTime()) || at.getTime() > now.getTime() ? now : at
}

/**
 * The latest instant the entry's own log records (step starts and ends):
 * for a waiting entry, when the run paused. Falls back to the arrival
 * instant when the log is empty; never later than it.
 */
function latestEntryInstant(entry: RunResultEntry, now: Date): Date {
  let latest: number | null = null
  for (const step of entry.log) {
    for (const iso of [step.startedAt, step.finishedAt]) {
      if (iso === null) continue
      const ms = Date.parse(iso)
      if (!Number.isNaN(ms) && (latest === null || ms > latest)) latest = ms
    }
  }
  return latest === null ? now : clampToNow(new Date(latest), now)
}
