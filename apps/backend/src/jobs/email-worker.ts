import { and, asc, eq, isNull } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import type { Db } from '../db/client.js'
import { devices, emailLog, expectedRuns, runs, stepLogs, workflows, type EmailLogStatus } from '../db/schema.js'
import type { Mailer } from '../auth/mailer.js'
import { composeEmail, type ComposeData } from '../email/compose.js'
import { QUEUES } from '../boss.js'
import { emailJobPayloadSchema, NOTICE_KINDS, type EmailJobPayload } from './payloads.js'
import { recipientForAccount } from './recipients.js'
import type { Alerts } from './alerts.js'

/** Waiting runs listed in one offline email; the rest are counted, not named. */
export const MAX_OFFLINE_RUNS_LISTED = 5

/**
 * The email worker (task 9.8). Consumes the `email` queue (pinned seam):
 * dedupe check → resolve stored data → compose → send → email_log row →
 * complete. Runs notice / failure / sign-in / grouped-sign-in / missed-run /
 * offline-device.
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

export type EmailSendOutcome = 'sent' | 'skipped' | 'failed'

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
  switch (payload.kind) {
    case 'run-notice':
    case 'failure': {
      if (!payload.runId) throw new Error(`${payload.kind} email job ${payload.dedupeKey} is missing runId`)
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
      if (!row) throw new Error(`run ${payload.runId} not found for ${payload.kind} email job ${payload.dedupeKey}`)
      if (payload.kind === 'failure') {
        return {
          kind: 'failure',
          workflowName: row.name,
          when: row.finishedAt ?? row.startedAt,
          reason: await deriveFailureReason(deps.db, payload.runId),
        }
      }
      return {
        kind: 'run-notice',
        workflowName: row.name,
        when: row.finishedAt ?? row.startedAt,
        outcome: row.status === 'succeeded' ? 'succeeded' : row.status,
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
  const composed = composeEmail(await resolveComposeData(deps, payload))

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

  if (status === 'failed') {
    // Rethrow the ORIGINAL typed error so pg-boss retries (bounded) and
    // callers can inspect e.g. PostmarkDeliveryError; the failed row stays —
    // visibility beats delivery.
    throw sendCause instanceof Error ? sendCause : new Error(`email send failed for ${payload.dedupeKey}: ${failureReason}`)
  }
  return 'sent'
}

/** Registers the email worker on a started boss instance. */
export function registerEmailWorker(boss: PgBoss, deps: EmailWorkerDeps): void {
  void boss.work(QUEUES.email, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      await processEmailJob(deps, job.data, job.retryCount)
    }
  })
}
