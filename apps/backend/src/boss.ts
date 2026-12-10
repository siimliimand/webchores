import { PgBoss } from 'pg-boss'

/**
 * pg-boss bootstrap (decision 12): jobs live on the database — no Redis, no
 * broker. Missed-run detection, reconciliation and retention (tasks 9.7, 9.9)
 * arrive as WORKERS in later waves; this module only owns the instance
 * lifecycle and the queue names, so later waves send into stable queues from
 * day one.
 *
 * pg-boss creates and migrates its `pgboss` schema on first `start()` — its
 * tables are NOT part of ./drizzle migrations.
 */

export const QUEUES = {
  /** Missed-run detection sweeps (9.7). */
  missedRunDetection: 'missed-run-detection',
  /** Reconciliation / self-check sweeps (9.7, 9.11). */
  reconciliation: 'reconciliation',
  /** Outbound notification emails (9.8). */
  email: 'email',
  /** Retention deletion of old step logs (9.9). */
  retention: 'retention',
  /** Offline-period alert sweeps (add-offline-aware-scheduling, design 4). */
  offlineAlert: 'offline-alert',
  /** Whole-account deletion jobs (add-account-data-rights, task 1.3). */
  accountDeletion: 'account-deletion',
  /** Expired run-attachment cleanup (add-email-file-attachments, task 2.6). */
  attachmentCleanup: 'attachment-cleanup',
  /** Expired Watch change-lines cleanup (add-watch-workflows, task 4.2). */
  changeLinesCleanup: 'change-lines-cleanup',
  /** Daily billing reconciliation (add-billing, task 2.3): pulls provider state for accounts whose newest billing event is older than 24 hours. */
  billingReconcile: 'billing-reconcile',
  /** Daily lapsed-backup sweep (add-billing, task 2.6): stamps lapses, warns 7 days before deletion, deletes stored backups at 90 days. */
  backupLapse: 'backup-lapse',
  /**
   * Hourly connector retention sweep (add-chat-connector, task 2.5):
   * hard-deletes tombstoned shared_recordings past the ack+1h grace, the
   * 30-day recording/draft expiry, and purges unused OAuth clients — the
   * tables it touches live in shared_recordings / connector_drafts and the
   * plugin's oauth_* tables (runConnectorRetention).
   */
  connectorRetention: 'connector-retention',
} as const

export interface JobsHandle {
  boss: PgBoss
  close(): Promise<void>
}

/**
 * Workers (tasks 9.7–9.9, 9.11) live in ./jobs/* and register through
 * startWorkers (re-exported here so src/boss.js stays the one jobs entry
 * point). src/server.ts calls it right after startJobs() when jobs are on.
 */
export { startWorkers, type WorkersDeps, type WorkersHandle } from './jobs/register.js'

export async function startJobs(databaseUrl: string, onError: (err: Error) => void): Promise<JobsHandle> {
  const boss = new PgBoss({ connectionString: databaseUrl })
  boss.on('error', onError)
  await boss.start()
  for (const name of Object.values(QUEUES)) {
    await boss.createQueue(name)
  }
  return {
    boss,
    close: async () => {
      await boss.stop()
    },
  }
}
