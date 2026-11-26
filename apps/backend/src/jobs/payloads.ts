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
 * resolve workflow name + due time.
 */

export const emailJobPayloadSchema = z.object({
  kind: z.enum(['run-notice', 'failure', 'sign-in', 'missed-run', 'grouped-sign-in']),
  accountId: z.string().min(1),
  runId: z.string().uuid().optional(),
  sites: z.array(z.string().min(1)).min(1).optional(),
  extId: z.string().min(1).optional(),
  /** Additive (this wave): the missed-run worker resolves the run from expected_runs. */
  expectedRunId: z.string().uuid().optional(),
  dedupeKey: z.string().min(1),
})

export type EmailJobPayload = z.infer<typeof emailJobPayloadSchema>

/** Kinds whose success marks runs.noticeSentAt on the referenced run. */
export const NOTICE_KINDS = ['run-notice', 'failure'] as const
export type NoticeKind = (typeof NOTICE_KINDS)[number]

/** Dedupe key conventions (pinned with the ingest wave). */
export function runNoticeDedupeKey(runId: string): string {
  return `notice:${runId}`
}

export function missedRunDedupeKey(expectedRunId: string): string {
  return `missed-run:${expectedRunId}`
}

export const missedRunDetectionJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type MissedRunDetectionJob = z.infer<typeof missedRunDetectionJobSchema>

export const reconciliationJobSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reconcile') }).strict(),
  z.object({ kind: z.literal('self-check') }).strict(),
])
export type ReconciliationJob = z.infer<typeof reconciliationJobSchema>

export const retentionJobSchema = z.object({ kind: z.literal('sweep') }).strict()
export type RetentionJob = z.infer<typeof retentionJobSchema>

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
