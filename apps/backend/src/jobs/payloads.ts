import { z } from 'zod'
import { QUEUES } from '../boss.js'

/**
 * Job payloads for the worker queues (task 9.7–9.11). The email payload shape
 * is a PINNED SEAM with the ingest/sync wave: they enqueue
 * run-notice/failure/sign-in/grouped-sign-in jobs with dedupeKeys
 * `notice:<runId>` and `signin-email:<entryId>`; the missed-run detector (this
 * wave) enqueues `missed-run:<expectedRunId>`. Field names and the dedupeKey
 * conventions must not change.
 *
 * `expectedRunId` is an additive optional field used by the missed-run kind:
 * a missed run has no run row yet, so the worker needs the expected_runs id to
 * resolve workflow name + due time. `deviceId` is additive the same way for
 * the offline-device kind (add-offline-aware-scheduling): the worker resolves
 * the device's name, its lastSeenAt and its waiting runs from the row.
 * `stepId` + `poll` are additive the same way for add-email-file-attachments:
 * the 'attachment-email' kind resolves the exact run_attachments row, and
 * `poll` counts the 'waiting' rounds of a run-notice so the register loop can
 * raise the poll delay (first attempt +15 s, subsequent +30 s).
 */

export const emailJobPayloadSchema = z.object({
  kind: z.enum(['run-notice', 'failure', 'sign-in', 'missed-run', 'grouped-sign-in', 'offline-device', 'attachment-email']),
  accountId: z.string().min(1),
  runId: z.string().uuid().optional(),
  sites: z.array(z.string().min(1)).min(1).optional(),
  extId: z.string().min(1).optional(),
  /** Additive (this wave): the missed-run worker resolves the run from expected_runs. */
  expectedRunId: z.string().uuid().optional(),
  /** Additive (offline-aware wave): the offline-device worker resolves the device row. */
  deviceId: z.string().min(1).optional(),
  /** Additive (add-email-file-attachments): the attachment-email kind's run_attachments row. */
  stepId: z.string().min(1).optional(),
  /** Additive (add-email-file-attachments): 'waiting' poll count of a run-notice (absent = first attempt). */
  poll: z.number().int().min(0).optional(),
  dedupeKey: z.string().min(1),
})

export type EmailJobPayload = z.infer<typeof emailJobPayloadSchema>

/** Kinds whose success marks runs.noticeSentAt on the referenced run.
 * 'attachment-email' (add-email-file-attachments) is deliberately NOT here:
 * it must never set runs.noticeSentAt — the run's own notice already did.
 */
export const NOTICE_KINDS = ['run-notice', 'failure'] as const
export type NoticeKind = (typeof NOTICE_KINDS)[number]

/** Dedupe key conventions (pinned with the ingest wave). */
export function runNoticeDedupeKey(runId: string): string {
  return `notice:${runId}`
}

export function missedRunDedupeKey(expectedRunId: string): string {
  return `missed-run:${expectedRunId}`
}

/**
 * One follow-up email per run + step file (add-email-file-attachments): the
 * key makes a late-attachment send idempotent even if the upload endpoint is
 * asked twice before the job fires.
 */
export function attachmentEmailDedupeKey(runId: string, stepId: string): string {
  return `attachment:${runId}:${stepId}`
}

/**
 * One send per device per offline period (design decision 4 of
 * add-offline-aware-scheduling): the period id (`offline:<lastSeenAtIso>`)
 * is part of the key, so a later offline period emails again while retries
 * within one period stay single-send.
 */
export function offlineDeviceDedupeKey(deviceId: string, periodId: string): string {
  return `offline-device:${deviceId}:${periodId}`
}

export const missedRunDetectionJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type MissedRunDetectionJob = z.infer<typeof missedRunDetectionJobSchema>

export const offlineAlertJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type OfflineAlertJob = z.infer<typeof offlineAlertJobSchema>

export const reconciliationJobSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reconcile') }).strict(),
  z.object({ kind: z.literal('self-check') }).strict(),
])
export type ReconciliationJob = z.infer<typeof reconciliationJobSchema>

export const retentionJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type RetentionJob = z.infer<typeof retentionJobSchema>

/** Sweep payload for the expired-attachment cleanup (add-email-file-attachments). */
export const attachmentCleanupJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type AttachmentCleanupJob = z.infer<typeof attachmentCleanupJobSchema>

/** Sweep payload for the expired Watch change-lines cleanup (add-watch-workflows). */
export const changeLinesCleanupJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type ChangeLinesCleanupJob = z.infer<typeof changeLinesCleanupJobSchema>

/** Sweep payload for the connector retention sweep (add-chat-connector task 2.5). */
export const connectorRetentionJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type ConnectorRetentionJob = z.infer<typeof connectorRetentionJobSchema>

/**
 * Whole-account deletion job (add-account-data-rights, task 1.3). Enqueued by
 * POST /api/v1/account/delete after re-authentication; the operator script
 * calls the job function directly with requestedVia 'operator'. The payload
 * carries the better-auth user id — by design NOTHING else (the job reads
 * every other fact from the rows it is about to delete, and nothing
 * identifiable may remain behind afterwards).
 */
export const accountDeletionJobSchema = z
  .object({
    accountId: z.string().min(1),
    requestedVia: z.enum(['self', 'operator']),
  })
  .strict()
export type AccountDeletionJob = z.infer<typeof accountDeletionJobSchema>

/** Send options for the account-deletion job: bounded retries, one at a time. */
export const ACCOUNT_DELETION_SEND_OPTIONS = {
  retryLimit: 2,
  retryDelay: 300,
  retryBackoff: true,
  expireInSeconds: 3600,
} as const

/**
 * Enqueue one whole-account deletion job (POST /api/v1/account/delete; the
 * operator script runs the job function directly instead, so it can report
 * the real per-table counts).
 */
export function enqueueAccountDeletion(
  boss: { send: (name: string, data: object | null, options?: object) => Promise<string | null> },
  payload: AccountDeletionJob,
): Promise<string | null> {
  return boss.send(QUEUES.accountDeletion, payload, ACCOUNT_DELETION_SEND_OPTIONS)
}

/** Send options for email jobs: bounded retries (3 tries total), keyed for observability. */
export const EMAIL_SEND_OPTIONS = {
  retryLimit: 2,
  retryDelay: 300,
  retryBackoff: true,
  expireInSeconds: 3600,
} as const

/** Enqueue one email job (shared by the ingest wave's call sites and this wave's detector). */
export function enqueueEmailJob(boss: { send: (name: string, data: object | null, options?: object) => Promise<string | null> }, payload: EmailJobPayload, options: { startAfter?: Date } = {}): Promise<string | null> {
  return boss.send(QUEUES.email, payload, { ...EMAIL_SEND_OPTIONS, singletonKey: payload.dedupeKey, ...(options.startAfter ? { startAfter: options.startAfter } : {}) })
}
