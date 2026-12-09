import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/client.js'
import { getAccountBackup, replaceAccountBackup } from '../sync/backup.js'
import { listPendingWithdrawals, replaceDeviceRegistrations } from '../sync/registrations.js'
import { extendExpectedRunHorizon } from '../sync/horizon.js'
import { checkSchedulerHealth } from '../sync/heartbeat.js'
import type { Alerts } from '../jobs/alerts.js'
import { LogAlerts } from '../jobs/alerts.js'
import { requireDevice, validateBody } from './helpers.js'
import {
  heartbeatBodySchema,
  syncBackupBodySchema,
  syncSchedulesBodySchema,
  type HeartbeatBody,
  type SyncBackupBody,
  type SyncSchedulesBody,
} from './schemas.js'

export interface SyncRoutesDeps {
  db: Db
  /**
   * Alert channel for heartbeat scheduler-health discrepancies (defaults to
   * the stderr LogAlerts); buildApp passes the SAME instance the workers use,
   * so one ALERTS_WEBHOOK_URL wiring covers everything.
   */
  alerts?: Alerts
}

/**
 * Device sync routes (tasks 9.4 + 9.5 + the contact wave of
 * add-offline-aware-scheduling). All device-authed; full-state semantics live
 * in `src/sync/`:
 *
 * - POST /api/v1/sync/heartbeat — the regular contact (service-worker start
 *   + every 15 min while Chrome runs, design decision 1): refreshes
 *   lastSeenAt (requireDevice) and compares the payload's next-due list with
 *   the device's live registrations, alerting discrepancies at once.
 *   Response (pinned wire contract, harden-run-correctness design decision 8
 *   — was `204` empty before the schedule-ownership wave):
 *   `{ withdrawnWorkflows: [{ clientId, name, withdrawnAtIso }] }` — the
 *   workflows withdrawn from THIS device by schedule-ownership moves that it
 *   has not acknowledged yet (shape documented on `WithdrawnWorkflowRef`).
 *   The former owner disables its local schedules for these and shows a
 *   notice; the list re-delivers on every contact until its next schedules
 *   sync no longer carries the workflow.
 * - POST /api/v1/sync/schedules — full-state replace of THE DEVICE's
 *   registrations (`replaceDeviceRegistrations`), then the horizon extension
 *   materializes this device's new expected runs
 *   (`extendExpectedRunHorizon`, shared occurrence code, trigger timezone).
 *   The response carries the same `withdrawnWorkflows` list (non-empty when
 *   the payload still named a moved schedule: those entries were dropped as
 *   stale — see replaceDeviceRegistrations).
 * - POST /api/v1/sync/backup  — full-state replace of the ACCOUNT's workflow
 *   backup: workflows + all versions (jsonb envelope with testCases + active
 *   marker), calling device's approvals device-scoped.
 * - GET  /api/v1/sync/backup  — the restore payload, shape-mirrored with the
 *   POST body; approvals returned as METADATA only (the restoring device
 *   decides approval — restored versions arrive unapproved). The response
 *   also carries `scheduleOwnerByWorkflow` (read-only sibling map, design
 *   decision 8 of harden-run-correctness): per workflow with a LIVE schedule
 *   registration, the owning device's `{ deviceId, deviceName }` keyed by
 *   clientId — the approval screen's "This workflow is scheduled on
 *   <device>; approving moves it here". Unscheduled workflows are absent
 *   from the map. POST-back stays `{ workflows: response.workflows }`.
 */
export function registerSyncRoutes(app: FastifyInstance, deps: SyncRoutesDeps): void {
  app.post(
    '/api/v1/sync/heartbeat',
    { preValidation: [requireDevice({ db: deps.db }), validateBody(heartbeatBodySchema)] },
    async (request, reply) => {
      const body = request.body as HeartbeatBody
      const device = request.device!
      await checkSchedulerHealth(deps.db, deps.alerts ?? new LogAlerts(), {
        deviceId: device.id,
        nextDue: body.nextDue,
        // The schedules the device ITSELF reported holding no alarm for
        // (fix-offline-and-recorder-review design decision 1) — alerted as
        // `missing-schedule-alarm` and excluded from the absent-from-list check.
        missing: body.missing,
      })
      const withdrawnWorkflows = await listPendingWithdrawals(deps.db, { deviceId: device.id })
      return reply.code(200).send({ withdrawnWorkflows })
    },
  )

  app.post(
    '/api/v1/sync/schedules',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(syncSchedulesBodySchema)],
    },
    async (request, reply) => {
      const body = request.body as SyncSchedulesBody
      const device = request.device!
      const result = await replaceDeviceRegistrations(deps.db, {
        deviceId: device.id,
        accountId: device.accountId,
        schedules: body.schedules,
        withdrawnClientIds: body.withdrawn,
      })
      // After the full-state replace: append this device's horizon. Idempotent
      // (also run by the reconciliation sweep), so no extra transactional
      // coupling is needed.
      const horizon = await extendExpectedRunHorizon({ db: deps.db, deviceId: device.id })
      request.log.info(
        `[sync] schedules device=${device.id} expected+${horizon.inserted} skipped=${horizon.skippedInvalidTrigger}`,
      )
      return reply.code(200).send({ ok: true, withdrawnWorkflows: result.withdrawnWorkflows })
    },
  )

  app.post(
    '/api/v1/sync/backup',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(syncBackupBodySchema)],
      bodyLimit: 10 * 1024 * 1024,
    },
    async (request, reply) => {
      const body = request.body as SyncBackupBody
      const device = request.device!
      const result = await replaceAccountBackup(deps.db, {
        accountId: device.accountId,
        deviceId: device.id,
        workflows: body.workflows,
      })
      request.log.info(
        `[sync] backup account=${device.accountId} stored=${result.stored} deleted=${result.deleted}`,
      )
      return reply.code(200).send({ ok: true })
    },
  )

  app.get('/api/v1/sync/backup', { preValidation: [requireDevice({ db: deps.db })] }, async (request, reply) => {
    const backup = await getAccountBackup(deps.db, { accountId: request.device!.accountId })
    return reply.code(200).send(backup)
  })
}
