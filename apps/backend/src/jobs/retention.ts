import { lt } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { deviceContactDays, revokedDeviceTokens, runWaits, stepLogs } from '../db/schema.js'

/**
 * Retention (task 9.9, privacy spec "Run logs MUST be kept 30 days"):
 * deletes step_logs rows older than the retention window. The runs ROWS
 * STAY — they are the history skeleton (status, times, identity); only the
 * per-step detail logs expire. Deleted-on-request (whole account) is handled
 * by ON DELETE CASCADE from the user row, not by this job.
 *
 * add-soak-evidence-report (task 1.2): the soak instrumentation is pruned
 * WITH the run history — `run_waits` rows (opened before the cutoff) and
 * `device_contact_days` rows (a day key strictly before the cutoff's day).
 * The soak report refuses windows older than this same window, so a late
 * report cannot quietly undercount (design decision 6).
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
  /** Number of run_waits rows pruned with the run history (add-soak-evidence-report). */
  deletedWaits: number
  /** Number of device_contact_days rows pruned with the run history (add-soak-evidence-report). */
  deletedContactDays: number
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

  // Soak instrumentation prunes with the run history (task 1.2): waits
  // OPENED before the cutoff (an open wait older than retention is stale —
  // its run never closed it, and it must not stretch a session span
  // forever), and whole contact-day rows by their day key. The day key is
  // the same UTC `YYYY-MM-DD` shape the heartbeat route writes.
  const deletedWaits = await deps.db
    .delete(runWaits)
    .where(lt(runWaits.startedAt, cutoff))
    .returning({ id: runWaits.id })
  const deletedContactDays = await deps.db
    .delete(deviceContactDays)
    .where(lt(deviceContactDays.day, cutoff.toISOString().slice(0, 10)))
    .returning({ deviceId: deviceContactDays.deviceId })

  // Expired revoked device-token hashes (expiresAt strictly past → purgeable).
  const purgedTokens = await deps.db
    .delete(revokedDeviceTokens)
    .where(lt(revokedDeviceTokens.expiresAt, now))
    .returning({ tokenHash: revokedDeviceTokens.tokenHash })

  deps.log(`[jobs:retention] deleted ${deleted.length} step log(s) older than ${days}d (started before ${cutoff.toISOString()})`)
  if (deletedWaits.length > 0 || deletedContactDays.length > 0) {
    deps.log(`[jobs:retention] pruned ${deletedWaits.length} run wait(s) and ${deletedContactDays.length} device contact-day row(s) with the run history`)
  }
  if (purgedTokens.length > 0) {
    deps.log(`[jobs:retention] purged ${purgedTokens.length} expired revoked device-token hash(es)`)
  }
  return {
    deletedLogs: deleted.length,
    cutoff,
    purgedRevokedTokens: purgedTokens.length,
    deletedWaits: deletedWaits.length,
    deletedContactDays: deletedContactDays.length,
  }
}
