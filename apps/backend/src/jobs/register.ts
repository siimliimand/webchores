import type { PgBoss } from 'pg-boss'
import type { Db } from '../db/client.js'
import type { Mailer } from '../auth/mailer.js'
import type { Env } from '../env.js'
import { QUEUES } from '../boss.js'
import { LogAlerts, type Alerts } from './alerts.js'
import { registerEmailWorker } from './email-worker.js'
import { runMissedRunDetection } from './detector.js'
import { runAccountDeletion } from './account-deletion.js'
import { runAttachmentCleanup } from './attachment-cleanup.js'
import { runOfflineAlert } from './offline-alert.js'
import { runReconciliation } from './reconcile.js'
import { runSelfCheck } from './self-check.js'
import { runRetention } from './retention.js'
import { loadHorizonExtender } from './horizon.js'
import {
  accountDeletionJobSchema,
  attachmentCleanupJobSchema,
  missedRunDetectionJobSchema,
  offlineAlertJobSchema,
  reconciliationJobSchema,
  retentionJobSchema,
} from './payloads.js'

/**
 * Worker + cron registration (tasks 9.7, 9.8, 9.9, 9.11 + the offline wave of
 * add-offline-aware-scheduling). Called by src/server.ts right after
 * startJobs() when jobs are enabled (JOBS_ENABLED). All business logic lives
 * in the exported run* functions — the handlers here are thin shells that
 * parse the payload and delegate, so tests drive the exact production path
 * without pg-boss.
 *
 * Crons (pg-boss `schedule`, env-tunable; see .env.example):
 * - missed-run-detection: JOBS_MISSED_RUN_CRON      (default every 10 min)
 * - reconciliation:       JOBS_RECONCILIATION_CRON  (default hourly at :05)
 * - reconciliation:       JOBS_SELF_CHECK_CRON      (default daily 03:45 UTC)
 * - retention:            JOBS_RETENTION_CRON       (default daily 03:30 UTC)
 * - offline-alert:        JOBS_OFFLINE_ALERT_CRON   (default daily 04:00 UTC)
 * - attachment-cleanup:   JOBS_ATTACHMENT_CLEANUP_CRON (default hourly at :20;
 *   add-email-file-attachments — the sweep is the backstop for files whose
 *   notice never went out; sent files are already deleted by the worker)
 * The reconciliation queue carries two schedules (reconcile + self-check),
 * distinguished by payload kind. `schedule()` upserts per (name, key), so
 * repeated boots are safe.
 */
export interface WorkersDeps {
  db: Db
  mailer: Mailer
  env: Env
  /** Alert channel; defaults to loud stderr logs (deploy can wire a webhook). */
  alerts?: Alerts
  log?: (line: string) => void
}

export interface WorkersHandle {
  /** Stop all workers (offWork); the boss itself is stopped by the caller. */
  stop(): Promise<void>
}

export async function startWorkers(boss: PgBoss, deps: WorkersDeps): Promise<WorkersHandle> {
  const log = deps.log ?? ((line: string) => console.log(line))
  const alerts = deps.alerts ?? new LogAlerts()
  const graceMs = deps.env.JOBS_MISSED_RUN_GRACE_MINUTES * 60 * 1000

  // --- email worker (9.8): consumes the pinned `email` queue -------------
  registerEmailWorker(boss, {
    db: deps.db,
    mailer: deps.mailer,
    // Sign-in links go to the web app; fall back to the API origin (same VM).
    webOrigin: deps.env.WEB_ORIGIN ?? deps.env.BASE_URL,
    alerts,
    log,
  })

  // --- missed-run detector (9.7) ------------------------------------------
  const detectorWorkId = await boss.work(QUEUES.missedRunDetection, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = missedRunDetectionJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.missedRunDetection} payload: ${parsed.error.message}`)
      await runMissedRunDetection({ db: deps.db, boss, alerts, log }, { graceMs })
    }
  })

  // --- reconciliation + self-check (9.7, 9.11) ----------------------------
  const extendHorizon = await loadHorizonExtender({ log })
  const reconcileWorkId = await boss.work(QUEUES.reconciliation, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = reconciliationJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.reconciliation} payload: ${parsed.error.message}`)
      if (parsed.data.kind === 'reconcile') {
        await runReconciliation({ db: deps.db, alerts, log, extendHorizon }, { graceMs })
      } else {
        await runSelfCheck({ db: deps.db, boss, alerts, log }, { graceMs })
      }
    }
  })

  // --- retention (9.9) -----------------------------------------------------
  const retentionWorkId = await boss.work(QUEUES.retention, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = retentionJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.retention} payload: ${parsed.error.message}`)
      await runRetention({ db: deps.db, log }, { days: deps.env.JOBS_RETENTION_LOG_DAYS })
    }
  })

  // --- offline-period alerts (design decision 4 of add-offline-aware-scheduling)
  const offlineAlertWorkId = await boss.work(QUEUES.offlineAlert, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = offlineAlertJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.offlineAlert} payload: ${parsed.error.message}`)
      await runOfflineAlert({ db: deps.db, boss, alerts, log })
    }
  })

  // --- whole-account deletion (add-account-data-rights, task 1.3) -----------
  const accountDeletionWorkId = await boss.work(QUEUES.accountDeletion, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = accountDeletionJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.accountDeletion} payload: ${parsed.error.message}`)
      await runAccountDeletion(
        { db: deps.db, boss, log },
        parsed.data,
        { revokedTokenDays: deps.env.REVOKED_DEVICE_TOKEN_DAYS },
      )
    }
  })

  // --- expired-attachment cleanup (add-email-file-attachments, task 2.6) ----
  const attachmentCleanupWorkId = await boss.work(QUEUES.attachmentCleanup, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = attachmentCleanupJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.attachmentCleanup} payload: ${parsed.error.message}`)
      await runAttachmentCleanup({ db: deps.db, log })
    }
  })

  // --- crons ----------------------------------------------------------------
  await boss.schedule(QUEUES.missedRunDetection, deps.env.JOBS_MISSED_RUN_CRON, { kind: 'sweep' }, { key: 'detector' })
  await boss.schedule(QUEUES.reconciliation, deps.env.JOBS_RECONCILIATION_CRON, { kind: 'reconcile' }, { key: 'reconcile' })
  await boss.schedule(QUEUES.reconciliation, deps.env.JOBS_SELF_CHECK_CRON, { kind: 'self-check' }, { key: 'self-check' })
  await boss.schedule(QUEUES.retention, deps.env.JOBS_RETENTION_CRON, { kind: 'sweep' }, { key: 'retention' })
  await boss.schedule(QUEUES.offlineAlert, deps.env.JOBS_OFFLINE_ALERT_CRON, { kind: 'sweep' }, { key: 'offline-alert' })
  await boss.schedule(QUEUES.attachmentCleanup, deps.env.JOBS_ATTACHMENT_CLEANUP_CRON, { kind: 'sweep' }, { key: 'attachment-cleanup' })

  return {
    async stop() {
      await boss.offWork(QUEUES.missedRunDetection, { id: detectorWorkId })
      await boss.offWork(QUEUES.reconciliation, { id: reconcileWorkId })
      await boss.offWork(QUEUES.retention, { id: retentionWorkId })
      await boss.offWork(QUEUES.offlineAlert, { id: offlineAlertWorkId })
      await boss.offWork(QUEUES.accountDeletion, { id: accountDeletionWorkId })
      await boss.offWork(QUEUES.attachmentCleanup, { id: attachmentCleanupWorkId })
    },
  }
}
