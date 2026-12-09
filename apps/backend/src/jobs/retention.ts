import { lt } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { revokedDeviceTokens, stepLogs } from '../db/schema.js'

/**
 * Retention (task 9.9, privacy spec "Run logs MUST be kept 30 days"):
 * deletes step_logs rows older than the retention window. The runs ROWS
 * STAY — they are the history skeleton (status, times, identity); only the
 * per-step detail logs expire. Deleted-on-request (whole account) is handled
 * by ON DELETE CASCADE from the user row, not by this job.
 *
 * The sweep also purges EXPIRED `revoked_device_tokens` rows
 * (add-account-data-rights): once past their expiresAt the 410
 * account-deleted answer is no longer owed, so the hash — a derived secret —
 * is deleted like any other expired data. Unexpired rows are kept.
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
  /** Number of expired revoked-device-token rows purged (add-account-data-rights). */
  purgedRevokedTokens: number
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

  // Expired revoked device-token hashes (expiresAt strictly past → purgeable).
  const purgedTokens = await deps.db
    .delete(revokedDeviceTokens)
    .where(lt(revokedDeviceTokens.expiresAt, now))
    .returning({ tokenHash: revokedDeviceTokens.tokenHash })

  deps.log(`[jobs:retention] deleted ${deleted.length} step log(s) older than ${days}d (started before ${cutoff.toISOString()})`)
  if (purgedTokens.length > 0) {
    deps.log(`[jobs:retention] purged ${purgedTokens.length} expired revoked device-token hash(es)`)
  }
  return { deletedLogs: deleted.length, cutoff, purgedRevokedTokens: purgedTokens.length }
}
