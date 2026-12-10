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
import { runChangeLinesCleanup } from './change-lines-cleanup.js'
import { runOfflineAlert } from './offline-alert.js'
import { runReconciliation } from './reconcile.js'
import { runSelfCheck } from './self-check.js'
import { runRetention } from './retention.js'
import { runBillingReconcile } from './billing-reconcile.js'
import { runBackupLapse, backupLapseJobSchema } from './backup-lapse.js'
import { runConnectorRetention } from '../connector/retention.js'
import { createPaddleProvider, cancelAtProvider } from '../billing/index.js'
import { loadHorizonExtender } from './horizon.js'
import {
  accountDeletionJobSchema,
  attachmentCleanupJobSchema,
  changeLinesCleanupJobSchema,
  connectorRetentionJobSchema,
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
 * - change-lines-cleanup: JOBS_CHANGE_LINES_CLEANUP_CRON (default hourly at :35;
 *   add-watch-workflows — the same backstop for a Watch run's change lines,
 *   whose row the email worker already deletes at send acceptance)
 * - billing-reconcile:    JOBS_BILLING_RECONCILE_CRON (default daily 04:15 UTC;
 *   add-billing task 2.3 — pulls provider state for accounts whose newest
 *   billing event is older than 24 hours, the webhook-outage backstop)
 * - connector-retention:  JOBS_CONNECTOR_RETENTION_CRON (default hourly at :50;
 *   add-chat-connector task 2.5 — hard-deletes tombstoned shared recordings
 *   past the ack+1h grace (privacy spec "deleted within one hour" → hourly,
 *   not daily), recordings and unacknowledged drafts past 30 days, and
 *   purges OAuth clients unused for 30 days — live grants never purged)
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

  // --- billing provider (add-billing): empty strings keep the workers
  //     bootable before billing is configured — cancelAtProvider resolves for
  //     accounts without a subscription row, and cancelNow only throws on a
  //     real outage (which must fail the deletion job, per design decision 8).
  const billingProvider = createPaddleProvider({
    apiKey: deps.env.PADDLE_API_KEY ?? '',
    webhookSecret: deps.env.PADDLE_WEBHOOK_SECRET ?? '',
  })
  const cancelSubscription = (accountId: string) => cancelAtProvider(deps.db, accountId, billingProvider)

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
        { db: deps.db, boss, log, cancelAtProvider: cancelSubscription },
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

  // --- expired Watch change-lines cleanup (add-watch-workflows, task 4.2) ---
  const changeLinesCleanupWorkId = await boss.work(QUEUES.changeLinesCleanup, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = changeLinesCleanupJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.changeLinesCleanup} payload: ${parsed.error.message}`)
      await runChangeLinesCleanup({ db: deps.db, log })
    }
  })

  // --- billing reconciliation (add-billing, task 2.3): daily provider-state
  //     pull for accounts whose newest billing event is older than 24 hours
  //     (webhook outage backstop, design risk 3). Never throws (the run*
  //     function alerts through the channel instead).
  const billingReconcileWorkId = await boss.work(QUEUES.billingReconcile, { batchSize: 1 }, async () => {
    await runBillingReconcile({
      db: deps.db,
      alerts,
      log,
      apiKey: deps.env.PADDLE_API_KEY,
      webhookSecret: deps.env.PADDLE_WEBHOOK_SECRET,
    })
  })

  // --- lapsed-backup sweep (add-billing, task 2.6): daily. Stamps
  //     `backup_lapsed_at` at the ended period, warns 7 days before the 90-day
  //     deletion and deletes the stored backups after it (design decision 7).
  //     Emails go directly through the Mailer; failures never shift the
  //     deletion deadline.
  const backupLapseWorkId = await boss.work(QUEUES.backupLapse, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = backupLapseJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.backupLapse} payload: ${parsed.error.message}`)
      await runBackupLapse(
        {
          db: deps.db,
          mailer: deps.mailer,
          webOrigin: deps.env.WEB_ORIGIN ?? deps.env.BASE_URL,
          log,
        },
        {},
      )
    }
  })

  // --- connector retention (add-chat-connector, task 2.5): hourly. The
  //     sweep deletes content rows (shared_recordings / connector_drafts)
  //     and purges unused OAuth clients — see runConnectorRetention's module
  //     doc for the four passes and why the cron is hourly (the ack+1h
  //     grace). Idempotent: a re-run deletes nothing.
  const connectorRetentionWorkId = await boss.work(QUEUES.connectorRetention, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = connectorRetentionJobSchema.safeParse(job.data)
      if (!parsed.success) throw new Error(`invalid ${QUEUES.connectorRetention} payload: ${parsed.error.message}`)
      await runConnectorRetention({ db: deps.db, log }, {})
    }
  })

  // --- crons ----------------------------------------------------------------
  await boss.schedule(QUEUES.missedRunDetection, deps.env.JOBS_MISSED_RUN_CRON, { kind: 'sweep' }, { key: 'detector' })
  await boss.schedule(QUEUES.reconciliation, deps.env.JOBS_RECONCILIATION_CRON, { kind: 'reconcile' }, { key: 'reconcile' })
  await boss.schedule(QUEUES.reconciliation, deps.env.JOBS_SELF_CHECK_CRON, { kind: 'self-check' }, { key: 'self-check' })
  await boss.schedule(QUEUES.retention, deps.env.JOBS_RETENTION_CRON, { kind: 'sweep' }, { key: 'retention' })
  await boss.schedule(QUEUES.offlineAlert, deps.env.JOBS_OFFLINE_ALERT_CRON, { kind: 'sweep' }, { key: 'offline-alert' })
  await boss.schedule(QUEUES.attachmentCleanup, deps.env.JOBS_ATTACHMENT_CLEANUP_CRON, { kind: 'sweep' }, { key: 'attachment-cleanup' })
  await boss.schedule(QUEUES.changeLinesCleanup, deps.env.JOBS_CHANGE_LINES_CLEANUP_CRON, { kind: 'sweep' }, { key: 'change-lines-cleanup' })
  await boss.schedule(QUEUES.billingReconcile, deps.env.JOBS_BILLING_RECONCILE_CRON, { kind: 'sweep' }, { key: 'billing-reconcile' })
  await boss.schedule(QUEUES.backupLapse, deps.env.JOBS_BACKUP_LAPSE_CRON, { kind: 'sweep' }, { key: 'backup-lapse' })
  await boss.schedule(QUEUES.connectorRetention, deps.env.JOBS_CONNECTOR_RETENTION_CRON, { kind: 'sweep' }, { key: 'connector-retention' })

  return {
    async stop() {
      await boss.offWork(QUEUES.missedRunDetection, { id: detectorWorkId })
      await boss.offWork(QUEUES.reconciliation, { id: reconcileWorkId })
      await boss.offWork(QUEUES.retention, { id: retentionWorkId })
      await boss.offWork(QUEUES.offlineAlert, { id: offlineAlertWorkId })
      await boss.offWork(QUEUES.accountDeletion, { id: accountDeletionWorkId })
      await boss.offWork(QUEUES.attachmentCleanup, { id: attachmentCleanupWorkId })
      await boss.offWork(QUEUES.changeLinesCleanup, { id: changeLinesCleanupWorkId })
      await boss.offWork(QUEUES.billingReconcile, { id: billingReconcileWorkId })
      await boss.offWork(QUEUES.backupLapse, { id: backupLapseWorkId })
      await boss.offWork(QUEUES.connectorRetention, { id: connectorRetentionWorkId })
    },
  }
}
