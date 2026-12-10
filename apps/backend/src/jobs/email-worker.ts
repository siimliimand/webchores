import { and, asc, desc, eq, isNull } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import type { Db } from '../db/client.js'
import { devices, emailLog, expectedRuns, runAttachments, runChangeLines, runs, stepLogs, workflows, workflowVersions, type EmailLogStatus } from '../db/schema.js'
import type { Mailer } from '../auth/mailer.js'
import { composeEmail, type AttachmentEmailData, type ComposedEmail, type ComposeData, type RunNoticeData } from '../email/compose.js'
import {
  attachmentNoticeDecision,
  attachmentPollDelayMs,
  attachmentWaitDeadlineFromRun,
  hasAttachOutput,
} from '../email/attachments.js'
import { QUEUES } from '../boss.js'
import { emailJobPayloadSchema, enqueueEmailJob, NOTICE_KINDS, type EmailJobPayload } from './payloads.js'
import { recipientForAccount } from './recipients.js'
import { loadEntitlements, type PlanGateEntitlement } from '../billing/resolve.js'
import type { Alerts } from './alerts.js'

/** Waiting runs listed in one offline email; the rest are counted, not named. */
export const MAX_OFFLINE_RUNS_LISTED = 5

/**
 * The email worker (task 9.8). Consumes the `email` queue (pinned seam):
 * dedupe check → resolve stored data → compose → send → email_log row →
 * complete. Runs notice / failure / sign-in / grouped-sign-in / missed-run /
 * offline-device, plus the attachment-aware kinds of add-email-file-
 * attachments: a run-notice of an attach workflow waits up to 1 hour for the
 * declared file ('waiting' — nothing is sent or logged while waiting), then
 * attaches it or explains why it is missing; the 'attachment-email' kind
 * delivers one late file in its own email. Attachments are deleted right
 * after the provider accepts the message (send-then-delete), and so is a
 * Watch run's run_change_lines row (add-watch-workflows decision 7) — the
 * notice carries the changed lines, then the backend holds no copy.
 *
 * add-billing (task 2.5): while BILLING_ENFORCED is on, notice kinds are
 * plan-gated at send time (see noticeGateEntitlement for the full kind →
 * entitlement map and the never-gated account/security list). A gated email
 * is NOT sent, recorded as a 'plan-gated' email_log row, and the job
 * completes without error — no retry, no noticeSentAt, no send-then-delete.
 * Run-result ingest keeps storing everything for free accounts; only the
 * email is gated (design decision 3).
 *
 * Visibility beats delivery (baseline rule): every ATTEMPT that gets as far
 * as knowing recipient + subject leaves its outcome in `email_log` — 'sent'
 * with the provider message id, or 'failed' with the reason — so a
 * permanently failing send is still visible. The (account_id, dedupe_key)
 * partial unique index guarantees ONE row per send identity; retries of the
 * same job UPDATE that row instead of inserting a second one.
 *
 * Retries are pg-boss's (send options in payloads.ts): 3 tries total. The
 * dedupe rule cooperates:
 * - a row already exists AND this is the job's first attempt → skip ("already
 *   sent or attempted" — duplicate enqueues never double-send);
 * - a 'sent' row exists → always skip;
 * - a 'failed' row exists AND this is a retry of that job → re-attempt and
 *   update the row (otherwise a first-try failure would cancel its own
 *   bounded retries).
 * Failures BEFORE a recipient/subject is known (dangling run id, deleted
 * account) leave no row — there is nothing honest to log yet; the job
 * retries and dead-letters visibly instead.
 *
 * On success of a run-notice/failure job the referenced run gets
 * runs.noticeSentAt — the durable marker the ingest wave checks.
 */

export interface EmailWorkerDeps {
  db: Db
  mailer: Mailer
  /** Origin used in sign-in links (env WEB_ORIGIN, falling back to BASE_URL). */
  webOrigin: string
  alerts: Alerts
  log: (line: string) => void
}

/**
 * One send attempt's result. 'waiting' (add-email-file-attachments) means a
 * run-notice for an attach workflow gave the 1-hour attachment wait another
 * chance: NOTHING was sent, no email_log row, no noticeSentAt — the register
 * loop re-enqueues the payload with a delay instead.
 */
export type EmailSendOutcome = 'sent' | 'skipped' | 'failed' | 'waiting'

/**
 * Which entitlement (if any) gates one email-job kind at send time
 * (add-billing task 2.5, design decision 3). Pure — pinned row by row by the
 * billing enforcement tests:
 *
 * - `run-notice` / `failure` / `missed-run` / `offline-device` →
 *   `emailNotices`, EXCEPT the Watch change-line email: a run-notice whose
 *   composition carries the changed lines (`includeChanges`) is gated by
 *   `watchEmails` — a count-only or baseline watch notice carries no lines
 *   and stays a plain `emailNotices` notice.
 * - `attachment-email` (the late-file delivery) → `attachments`.
 *
 * NEVER GATED (account/security email, design decision 3's never-gated
 * list): `sign-in` and `grouped-sign-in` here, plus everything that never
 * rides this worker at all — Better Auth's verification, password-reset and
 * email-change sends, the account-deletion notice
 * (jobs/account-deletion.ts) and the ops alerts (jobs/alerts-email.ts).
 * Those flows mail directly through the Mailer and must never check a plan.
 */
export function noticeGateEntitlement(
  payload: Pick<EmailJobPayload, 'kind'>,
  runNoticeCarriesChangeLines: boolean,
): PlanGateEntitlement | null {
  switch (payload.kind) {
    case 'run-notice':
      return runNoticeCarriesChangeLines ? 'watchEmails' : 'emailNotices'
    case 'failure':
    case 'missed-run':
    case 'offline-device':
      return 'emailNotices'
    case 'attachment-email':
      return 'attachments'
    case 'sign-in':
    case 'grouped-sign-in':
      return null
  }
}

/** Pure dedupe decision — unit-tested without a database. */
export function dedupeDecision(
  existing: { status: EmailLogStatus } | undefined,
  retryCount: number,
): 'send' | 'skip' | 'update' {
  if (!existing) return 'send'
  if (existing.status === 'sent') return 'skip'
  return retryCount === 0 ? 'skip' : 'update'
}

const MAX_REASON_LENGTH = 500

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/**
 * The run's stored failure summary for failure emails: the first failed
 * check name or step error in the run's step log. Logs are metadata only
 * (privacy spec); this stays within what ingest stored.
 */
export async function deriveFailureReason(db: Db, runId: string): Promise<string> {
  const logs = await db
    .select({
      stepId: stepLogs.stepId,
      status: stepLogs.status,
      checks: stepLogs.checks,
      error: stepLogs.error,
    })
    .from(stepLogs)
    .where(eq(stepLogs.runId, runId))
    .orderBy(asc(stepLogs.seq))

  for (const log of logs) {
    const checks = Array.isArray(log.checks) ? (log.checks as Array<{ name: string; passed: boolean }>) : []
    const failedCheck = checks.find((check) => check.passed === false)
    if (failedCheck) return truncate(`Check "${failedCheck.name}" failed on step "${log.stepId}".`, MAX_REASON_LENGTH)
    if (log.error) return truncate(`Step "${log.stepId}" failed: ${log.error}`, MAX_REASON_LENGTH)
    if (log.status === 'failed') return truncate(`Step "${log.stepId}" failed.`, MAX_REASON_LENGTH)
  }
  return 'The run failed; no step details were recorded.'
}

/** Resolves the compose inputs from stored rows (names, times, statuses — never page content). */
async function resolveComposeData(deps: EmailWorkerDeps, payload: EmailJobPayload): Promise<ComposeData> {
  // Both attachment-aware kinds are resolved by the dedicated paths in
  // processEmailJob (add-email-file-attachments) — they never reach this switch.
  if (payload.kind === 'run-notice' || payload.kind === 'attachment-email') {
    throw new Error(`${payload.kind} email job ${payload.dedupeKey} is resolved by the attachment-aware path`)
  }
  switch (payload.kind) {
    case 'failure': {
      if (!payload.runId) throw new Error(`failure email job ${payload.dedupeKey} is missing runId`)
      const [row] = await deps.db
        .select({
          name: workflows.name,
          status: runs.status,
          startedAt: runs.startedAt,
          finishedAt: runs.finishedAt,
        })
        .from(runs)
        .innerJoin(workflows, eq(workflows.id, runs.workflowId))
        .where(eq(runs.id, payload.runId))
        .limit(1)
      if (!row) throw new Error(`run ${payload.runId} not found for failure email job ${payload.dedupeKey}`)
      return {
        kind: 'failure',
        workflowName: row.name,
        when: row.finishedAt ?? row.startedAt,
        reason: await deriveFailureReason(deps.db, payload.runId),
      }
    }
    case 'missed-run': {
      const expectedRunId = payload.expectedRunId ?? payload.runId
      if (!expectedRunId) throw new Error(`missed-run email job ${payload.dedupeKey} is missing expectedRunId`)
      const [row] = await deps.db
        .select({ name: workflows.name, dueTime: expectedRuns.dueTime })
        .from(expectedRuns)
        .innerJoin(workflows, eq(workflows.id, expectedRuns.workflowId))
        .where(eq(expectedRuns.id, expectedRunId))
        .limit(1)
      if (!row) throw new Error(`expected run ${expectedRunId} not found for missed-run email job ${payload.dedupeKey}`)
      return { kind: 'missed-run', workflowName: row.name, dueTime: row.dueTime }
    }
    case 'offline-device': {
      // Design decision 4 (add-offline-aware-scheduling): name the device and
      // the runs waiting for it — resolved FRESH at send time, so the list is
      // current even if the job sat queued. Names + times only (privacy).
      if (!payload.deviceId) throw new Error(`offline-device email job ${payload.dedupeKey} is missing deviceId`)
      const [device] = await deps.db
        .select({ name: devices.name, lastSeenAt: devices.lastSeenAt })
        .from(devices)
        .where(eq(devices.id, payload.deviceId))
        .limit(1)
      if (!device) throw new Error(`device ${payload.deviceId} not found for offline-device email job ${payload.dedupeKey}`)
      const waiting = await deps.db
        .select({ workflowName: workflows.name, dueTime: expectedRuns.dueTime })
        .from(expectedRuns)
        .innerJoin(workflows, eq(workflows.id, expectedRuns.workflowId))
        .where(
          and(
            eq(expectedRuns.deviceId, payload.deviceId),
            eq(expectedRuns.state, 'awaiting-device'),
            isNull(expectedRuns.withdrawnAt),
          ),
        )
        .orderBy(asc(expectedRuns.dueTime))
        .limit(MAX_OFFLINE_RUNS_LISTED + 1)
      const moreWaitingCount = Math.max(0, waiting.length - MAX_OFFLINE_RUNS_LISTED)
      return {
        kind: 'offline-device',
        deviceName: device.name,
        offlineSince: device.lastSeenAt,
        waitingRuns: waiting.slice(0, MAX_OFFLINE_RUNS_LISTED),
        moreWaitingCount,
      }
    }
    case 'sign-in':
    case 'grouped-sign-in': {
      if (!payload.sites || payload.sites.length === 0) {
        throw new Error(`${payload.kind} email job ${payload.dedupeKey} is missing sites`)
      }
      return { kind: payload.kind, sites: payload.sites, webOrigin: deps.webOrigin, extId: payload.extId }
    }
  }
}

/** A run's run_attachments row as the attach decision/send path needs it. */
interface ResolvedAttachmentRow {
  filename: string
  mime: string
  sizeBytes: number
  /** Loaded together with the metadata so decision and send cannot race a cleanup. */
  bytes: Buffer
}

/** Everything the attach-aware run-notice path reads for one run. */
interface RunNoticeContext {
  workflowName: string
  status: string
  when: Date
  outcome: string
  attachWorkflow: boolean
  /** Step-log warnings in seq order (carry the pinned skip markers, if any). */
  warnings: string[]
  /** run_attachments rows for the run, first-first (pilot scope: one file). */
  attachments: ResolvedAttachmentRow[]
  /** The run's run_change_lines row (add-watch-workflows); null = not a watch result (or already deleted). */
  watch: { changeCount: number; baselineSavedCount: number | null; lines: string[] | null } | null
}

/**
 * Resolves the run-notice compose inputs PLUS the attachment facts
 * (add-email-file-attachments): the workflow's latest doc decides whether the
 * document declares an attach at all (no doc → not an attach workflow — the
 * fallback for never-synced docs), the step-log warnings carry the pinned
 * skip markers, and the run's run_attachments rows (with bytes) decide the
 * attached case. Bytes load HERE so the decision and the send cannot race a
 * cleanup sweep.
 */
async function resolveRunNoticeContext(deps: EmailWorkerDeps, payload: EmailJobPayload): Promise<RunNoticeContext> {
  if (!payload.runId) throw new Error(`run-notice email job ${payload.dedupeKey} is missing runId`)
  const [row] = await deps.db
    .select({
      name: workflows.name,
      status: runs.status,
      workflowId: runs.workflowId,
      startedAt: runs.startedAt,
      finishedAt: runs.finishedAt,
    })
    .from(runs)
    .innerJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(eq(runs.id, payload.runId))
    .limit(1)
  if (!row) throw new Error(`run ${payload.runId} not found for run-notice email job ${payload.dedupeKey}`)

  // The LATEST version wins (add-version-history semantics: highest version
  // for the workflow) — an attach removed in a newer doc is removed for real.
  const [version] = await deps.db
    .select({ doc: workflowVersions.doc })
    .from(workflowVersions)
    .where(eq(workflowVersions.workflowId, row.workflowId))
    .orderBy(desc(workflowVersions.version))
    .limit(1)

  const logs = await deps.db
    .select({ warnings: stepLogs.warnings })
    .from(stepLogs)
    .where(eq(stepLogs.runId, payload.runId))
    .orderBy(asc(stepLogs.seq))

  const attachmentRows = await deps.db
    .select({
      filename: runAttachments.filename,
      mime: runAttachments.mime,
      size: runAttachments.size,
      bytes: runAttachments.bytes,
    })
    .from(runAttachments)
    .where(eq(runAttachments.runId, payload.runId))
    .orderBy(asc(runAttachments.createdAt), asc(runAttachments.stepId))

  // The Watch summary (add-watch-workflows decision 7): one row per run,
  // absent for every Fetch run. Loaded HERE so the compose and the
  // send-then-delete below cannot race the cleanup sweep.
  const [watchRow] = await deps.db
    .select({
      changeCount: runChangeLines.changeCount,
      baselineSavedCount: runChangeLines.baselineSavedCount,
      lines: runChangeLines.lines,
    })
    .from(runChangeLines)
    .where(eq(runChangeLines.runId, payload.runId))
    .limit(1)

  const when = row.finishedAt ?? row.startedAt
  const warnings = logs.flatMap((log) => (Array.isArray(log.warnings) ? log.warnings : []))
  // The nothing-found success (add-readiness-check design decision 2): the
  // notice reads "Nothing to fetch this time", not a bare "succeeded". The
  // wording is the interpreter's pinned NOTHING_FOUND_NOTE (packages/
  // interpreter/src/machine.ts); the backend ships the note in the step-log
  // warnings, so matching it here needs no schema or interpreter dependency.
  const nothingFound = warnings.includes('Nothing to fetch this time')
  return {
    workflowName: row.name,
    status: row.status,
    when,
    outcome: nothingFound
      ? 'Nothing to fetch this time'
      : row.status === 'succeeded'
        ? 'succeeded'
        : row.status,
    attachWorkflow: version !== undefined && hasAttachOutput(version.doc),
    warnings,
    attachments: attachmentRows.map((attachment) => ({
      filename: attachment.filename,
      mime: attachment.mime,
      sizeBytes: attachment.size,
      bytes: attachment.bytes,
    })),
    watch: watchRow
      ? { changeCount: watchRow.changeCount, baselineSavedCount: watchRow.baselineSavedCount, lines: watchRow.lines }
      : null,
  }
}

/** The attachment-email leg's resolved facts (add-email-file-attachments). */
interface AttachmentEmailContext {
  data: AttachmentEmailData
  mime: string
  bytes: Buffer
}

/**
 * Resolves the late-attachment email: run + workflow name + the SPECIFIC
 * run_attachments row (runId + stepId). Missing run or row → null: the file
 * was already delivered (or cleaned up at expiry) — skip quietly, never
 * dead-letter a job whose work is done.
 */
async function resolveAttachmentEmailContext(
  deps: EmailWorkerDeps,
  payload: EmailJobPayload,
): Promise<AttachmentEmailContext | null> {
  if (!payload.runId || !payload.stepId) {
    throw new Error(`attachment-email job ${payload.dedupeKey} is missing runId/stepId`)
  }
  const [run] = await deps.db
    .select({ name: workflows.name, startedAt: runs.startedAt, finishedAt: runs.finishedAt })
    .from(runs)
    .innerJoin(workflows, eq(workflows.id, runs.workflowId))
    .where(eq(runs.id, payload.runId))
    .limit(1)
  if (!run) return null
  const [row] = await deps.db
    .select({
      filename: runAttachments.filename,
      mime: runAttachments.mime,
      size: runAttachments.size,
      bytes: runAttachments.bytes,
    })
    .from(runAttachments)
    .where(and(eq(runAttachments.runId, payload.runId), eq(runAttachments.stepId, payload.stepId)))
    .limit(1)
  if (!row) return null
  return {
    data: {
      kind: 'attachment-email',
      workflowName: run.name,
      filename: row.filename,
      sizeBytes: row.size,
      when: run.finishedAt ?? run.startedAt,
    },
    mime: row.mime,
    bytes: row.bytes,
  }
}

/** Carries the file bytes on a composed email (the compose layer stays pure metadata). */
function withAttachmentBytes(
  composed: ComposedEmail,
  attachment: { filename: string; mime: string; bytes: Buffer },
): ComposedEmail {
  return {
    ...composed,
    attachments: [
      {
        filename: attachment.filename,
        contentBase64: attachment.bytes.toString('base64'),
        contentType: attachment.mime,
      },
    ],
  }
}

/**
 * Processes one email job. Exported for tests: drives the exact production
 * path synchronously (no pg-boss needed). Throws on send failure AFTER
 * recording the failed email_log row, so pg-boss's bounded retry applies.
 */
export async function processEmailJob(
  deps: EmailWorkerDeps,
  rawPayload: unknown,
  retryCount = 0,
): Promise<EmailSendOutcome> {
  const parsed = emailJobPayloadSchema.safeParse(rawPayload)
  if (!parsed.success) {
    throw new Error(`invalid email job payload: ${parsed.error.message}`)
  }
  const payload = parsed.data

  // 1. Dedupe: one email_log row per (account, dedupeKey).
  const [existing] = await deps.db
    .select({ id: emailLog.id, status: emailLog.status })
    .from(emailLog)
    .where(and(eq(emailLog.accountId, payload.accountId), eq(emailLog.dedupeKey, payload.dedupeKey)))
    .limit(1)
  const decision = dedupeDecision(existing, retryCount)
  if (decision === 'skip') {
    deps.log(`[jobs:email] skipped dedupeKey=${payload.dedupeKey} (already ${existing?.status})`)
    return 'skipped'
  }

  // 2. Resolve recipient + body from stored data (throws → retry/dead-letter, no row yet).
  const recipient = await recipientForAccount(deps.db, payload.accountId)

  // Attachment-aware resolution (add-email-file-attachments): run-notice jobs
  // check the 1-hour attachment wait; attachment-email jobs deliver one late
  // file. `attachmentsCleanup` names what to delete once the provider ACCEPTS
  // the message ("kept only until the email is accepted" — file-capture spec);
  // a FAILED send keeps the rows so the pg-boss retry re-attaches.
  let composed: ComposedEmail
  let attachmentsCleanup: 'run' | 'step' | null = null
  /** add-watch-workflows: delete the run's run_change_lines row after an accepted notice. */
  let changeLinesCleanup = false
  /** add-billing: whether this run-notice's composition carries the Watch changed lines (the watchEmails discriminator). */
  let runNoticeCarriesChangeLines = false
  if (payload.kind === 'run-notice') {
    const context = await resolveRunNoticeContext(deps, payload)
    runNoticeCarriesChangeLines = context.watch !== null && context.watch.lines !== null
    const decision = attachmentNoticeDecision({
      attachWorkflow: context.attachWorkflow,
      status: context.status,
      attachmentRows: context.attachments,
      warnings: context.warnings,
      elapsedMs: Date.now() - context.when.getTime(),
    })
    if (decision.action === 'wait') {
      // No send, no email_log row, no noticeSentAt: the ingest gate stays open
      // for re-delivery and the register loop re-enqueues with a poll delay.
      deps.log(`[jobs:email] waiting for attachment dedupeKey=${payload.dedupeKey} (within 1h of the run)`)
      return 'waiting'
    }
    const watch = context.watch
    const data: RunNoticeData = {
      kind: 'run-notice',
      workflowName: context.workflowName,
      when: context.when,
      outcome: context.outcome,
      ...(decision.action === 'send' && decision.attachment ? { attachment: decision.attachment } : {}),
      ...(watch
        ? {
            watch: {
              changeCount: watch.changeCount,
              ...(watch.baselineSavedCount !== null ? { baselineSavedCount: watch.baselineSavedCount } : {}),
              ...(watch.lines !== null ? { lines: watch.lines } : {}),
            },
          }
        : {}),
    }
    composed = composeEmail(data)
    if (decision.action === 'send' && decision.attachment?.status === 'attached') {
      const row = context.attachments[0]
      if (row) composed = withAttachmentBytes(composed, row)
    }
    if (decision.action === 'send') attachmentsCleanup = 'run'
    changeLinesCleanup = true
  } else if (payload.kind === 'attachment-email') {
    const context = await resolveAttachmentEmailContext(deps, payload)
    if (!context) {
      // The file was already delivered or expired — quiet skip, not an error.
      deps.log(`[jobs:email] skipped attachment-email dedupeKey=${payload.dedupeKey} (file row gone — delivered or expired)`)
      return 'skipped'
    }
    composed = withAttachmentBytes(composeEmail(context.data), { filename: context.data.filename, mime: context.mime, bytes: context.bytes })
    attachmentsCleanup = 'step'
  } else {
    composed = composeEmail(await resolveComposeData(deps, payload))
  }

  // 2.5 Plan gate (add-billing task 2.5, design decisions 2+3): classify the
  // kind and, while BILLING_ENFORCED is on, refuse sends the plan does not
  // cover. Enforcement off → loadEntitlements reports the full set → this
  // never fires. When it does fire:
  // - the email is NOT sent;
  // - the attempt is recorded HONESTLY in email_log as 'plan-gated' (the
  //   missing entitlement in failure_reason) — visibility beats delivery;
  // - the job completes WITHOUT error: no pg-boss retry, and no
  //   runs.noticeSentAt (step 5 below is never reached), so a re-delivered
  //   run result re-tries the enqueue and hits the existing row's dedupe
  //   skip — no double row;
  // - no send-then-delete: the change-lines / attachment rows stay until
  //   their own expiry sweeps (we did not deliver them).
  // The detector keeps materialising expected runs for free accounts — only
  // the email is gated. A plan-gated row occupies the (account, dedupeKey)
  // slot, so a later upgrade does not spam retroactive notices either.
  const gateEntitlement = noticeGateEntitlement(payload, runNoticeCarriesChangeLines)
  if (gateEntitlement !== null) {
    const billing = await loadEntitlements(deps.db, payload.accountId)
    if (billing.enforced && !billing.entitlements[gateEntitlement]) {
      const gatedValues = {
        status: 'plan-gated' as EmailLogStatus,
        providerMessageId: null,
        failureReason: `plan-gated: ${gateEntitlement}`,
      }
      if (existing) {
        await deps.db.update(emailLog).set(gatedValues).where(eq(emailLog.id, existing.id))
      } else {
        await deps.db.insert(emailLog).values({
          accountId: payload.accountId,
          recipient,
          // payload.kind is exactly the email_log kind union (the pinned seam).
          kind: payload.kind,
          subject: composed.subject,
          dedupeKey: payload.dedupeKey,
          ...gatedValues,
        })
      }
      deps.log(`[jobs:email] plan-gated kind=${composed.kind} entitlement=${gateEntitlement} dedupeKey=${payload.dedupeKey} (not sent)`)
      return 'skipped'
    }
  }

  // 3. Send. One typed send attempt; outcome is persisted either way.
  let status: EmailLogStatus = 'sent'
  let providerMessageId: string | null = null
  let failureReason: string | null = null
  let sendCause: unknown = null
  try {
    // A PostmarkMailer additionally exposes deliver() which resolves
    // { messageId } for email_log; any other Mailer just send()s. The
    // result is read structurally so the worker works with ANY Mailer.
    const deliverable = deps.mailer as Mailer & {
      deliver?: (email: Parameters<Mailer['send']>[0]) => Promise<unknown>
    }
    const email = {
      to: recipient,
      kind: composed.kind,
      subject: composed.subject,
      text: composed.text,
      html: composed.html,
      accountId: payload.accountId,
      // add-email-file-attachments: the file rides on the outgoing email only
      // when a decision attached one (the mailers map it to their wire format).
      ...(composed.attachments ? { attachments: composed.attachments } : {}),
    }
    const result: unknown =
      typeof deliverable.deliver === 'function' ? await deliverable.deliver(email) : await deps.mailer.send(email)
    const messageId =
      typeof result === 'object' && result !== null && 'messageId' in result
        ? (result as { messageId?: unknown }).messageId
        : undefined
    providerMessageId = typeof messageId === 'string' ? messageId : null
    deps.log(`[jobs:email] sent kind=${composed.kind} to=${recipient} subject=${JSON.stringify(composed.subject)}`)
  } catch (cause) {
    status = 'failed'
    sendCause = cause
    failureReason = truncate(cause instanceof Error ? cause.message : String(cause), MAX_REASON_LENGTH)
    deps.log(`[jobs:email] FAILED kind=${composed.kind} to=${recipient} reason=${JSON.stringify(failureReason)}`)
  }

  // 4. email_log row (insert on first attempt, update on retries — unique index).
  const rowValues = {
    status,
    providerMessageId,
    failureReason,
  }
  if (existing) {
    await deps.db.update(emailLog).set(rowValues).where(eq(emailLog.id, existing.id))
  } else {
    await deps.db.insert(emailLog).values({
      accountId: payload.accountId,
      recipient,
      // payload.kind is exactly the email_log kind union (the pinned seam).
      kind: payload.kind,
      subject: composed.subject,
      dedupeKey: payload.dedupeKey,
      ...rowValues,
    })
  }

  // 5. Durable marker for run notices: the ingest wave checks noticeSentAt.
  if (status === 'sent' && (NOTICE_KINDS as readonly string[]).includes(payload.kind) && payload.runId) {
    await deps.db.update(runs).set({ noticeSentAt: new Date() }).where(eq(runs.id, payload.runId))
  }

  // 6. Send-then-delete (add-email-file-attachments, file-capture spec "File
  // deleted after sending"): once the provider ACCEPTED the message, the
  // backend holds no copy of the file. A failed send keeps the rows — the
  // pg-boss retry re-attaches.
  if (status === 'sent' && attachmentsCleanup === 'run' && payload.runId) {
    const deleted = await deps.db
      .delete(runAttachments)
      .where(eq(runAttachments.runId, payload.runId))
      .returning({ id: runAttachments.id })
    if (deleted.length > 0) deps.log(`[jobs:email] deleted ${deleted.length} attachment(s) after accepted notice ${payload.dedupeKey}`)
  }
  if (status === 'sent' && attachmentsCleanup === 'step' && payload.runId && payload.stepId) {
    await deps.db
      .delete(runAttachments)
      .where(and(eq(runAttachments.runId, payload.runId), eq(runAttachments.stepId, payload.stepId)))
  }
  // Send-then-delete for Watch change lines (add-watch-workflows, decision
  // 7): once the provider ACCEPTED the message, the backend holds no copy of
  // the lines. A failed send keeps the row — the pg-boss retry re-attaches
  // them; the cleanup sweep is the backstop for rows that never reach an
  // accepted send (expires_at 72 h).
  if (status === 'sent' && changeLinesCleanup && payload.runId) {
    const deleted = await deps.db
      .delete(runChangeLines)
      .where(eq(runChangeLines.runId, payload.runId))
      .returning({ id: runChangeLines.id })
    if (deleted.length > 0) deps.log(`[jobs:email] deleted change lines after accepted notice ${payload.dedupeKey}`)
  }

  if (status === 'failed') {
    // Rethrow the ORIGINAL typed error so pg-boss retries (bounded) and
    // callers can inspect e.g. PostmarkDeliveryError; the failed row stays —
    // visibility beats delivery.
    throw sendCause instanceof Error ? sendCause : new Error(`email send failed for ${payload.dedupeKey}: ${failureReason}`)
  }
  return 'sent'
}

/**
 * The deadline of a run-notice's 1-hour attachment wait, re-read at
 * re-enqueue time (add-email-file-attachments task 2.4). Null when the run
 * row is gone — the re-enqueue then gives up quietly.
 */
async function attachmentWaitDeadline(db: Db, runId: string): Promise<Date | null> {
  const [row] = await db
    .select({ startedAt: runs.startedAt, finishedAt: runs.finishedAt })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1)
  if (!row) return null
  return attachmentWaitDeadlineFromRun(row.finishedAt, row.startedAt)
}

/** Registers the email worker on a started boss instance. */
export function registerEmailWorker(boss: PgBoss, deps: EmailWorkerDeps): void {
  void boss.work(QUEUES.email, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const outcome = await processEmailJob(deps, job.data, job.retryCount)

      // 'waiting' (add-email-file-attachments): re-enqueue the SAME payload
      // with the poll delay — AFTER processEmailJob resolved and never inside
      // it. The email queue is standard-policy (no singleton index on
      // 'active'), so the same dedupeKey/singletonKey can be queued while this
      // job finishes. The startAfter is capped at the 1-hour deadline, so the
      // last poll IS the deadline attempt that sends without the file.
      if (outcome === 'waiting') {
        const parsed = emailJobPayloadSchema.safeParse(job.data)
        if (parsed.success && parsed.data.runId) {
          const deadline = await attachmentWaitDeadline(deps.db, parsed.data.runId)
          if (deadline) {
            const poll = parsed.data.poll ?? 0
            const startAfter = new Date(Math.min(Date.now() + attachmentPollDelayMs(poll), deadline.getTime()))
            await enqueueEmailJob(boss, { ...parsed.data, poll: poll + 1 }, { startAfter })
          }
        }
      }
    }
  })
}
