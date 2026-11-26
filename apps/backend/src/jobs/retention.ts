import { lt } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { stepLogs } from '../db/schema.js'

/**
 * Retention (task 9.9, privacy spec "Run logs MUST be kept 30 days"):
 * deletes step_logs rows older than the retention window. The runs ROWS
 * STAY — they are the history skeleton (status, times, identity); only the
 * per-step detail logs expire. Deleted-on-request (whole account) is handled
 * by ON DELETE CASCADE from the user row, not by this job.
 */

export interface RetentionDeps {
  db: Db
  log: (line: string) => void
}

export interface RetentionOptions {
  now?: Date
  /** Retention window in days (env JOBS_RETENTION_LOG_DAYS; spec default 30). */
  days?: number
}

export interface RetentionResult {
  /** Number of step_log rows deleted. */
  deletedLogs: number
  cutoff: Date
}

/** Spec default: run logs are kept 30 days. */
export const DEFAULT_RETENTION_DAYS = 30

export async function runRetention(deps: RetentionDeps, options: RetentionOptions = {}): Promise<RetentionResult> {
  const now = options.now ?? new Date()
  const days = options.days ?? DEFAULT_RETENTION_DAYS
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000)

  // returning() instead of a bare delete so the deletion COUNT is real —
  // the report must be honest, not assumed.
  const deleted = await deps.db
    .delete(stepLogs)
    .where(lt(stepLogs.startedAt, cutoff))
    .returning({ id: stepLogs.id })

  deps.log(`[jobs:retention] deleted ${deleted.length} step log(s) older than ${days}d (started before ${cutoff.toISOString()})`)
  return { deletedLogs: deleted.length, cutoff }
}
