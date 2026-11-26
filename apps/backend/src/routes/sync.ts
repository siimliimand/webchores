import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/client.js'
import { getAccountBackup, replaceAccountBackup } from '../sync/backup.js'
import { replaceDeviceRegistrations } from '../sync/registrations.js'
import { extendExpectedRunHorizon } from '../sync/horizon.js'
import { requireDevice, validateBody } from './helpers.js'
import {
  syncBackupBodySchema,
  syncSchedulesBodySchema,
  type SyncBackupBody,
  type SyncSchedulesBody,
} from './schemas.js'

export interface SyncRoutesDeps {
  db: Db
}

/**
 * Device sync routes (tasks 9.4 + 9.5). All device-authed; full-state
 * semantics live in `src/sync/`:
 *
 * - POST /api/v1/sync/schedules — full-state replace of THE DEVICE's
 *   registrations (`replaceDeviceRegistrations`), then the horizon extension
 *   materializes this device's new expected runs
 *   (`extendExpectedRunHorizon`, shared occurrence code, trigger timezone).
 * - POST /api/v1/sync/backup  — full-state replace of the ACCOUNT's workflow
 *   backup: workflows + all versions (jsonb envelope with testCases + active
 *   marker), calling device's approvals device-scoped.
 * - GET  /api/v1/sync/backup  — the restore payload, shape-mirrored with the
 *   POST body; approvals returned as METADATA only (the restoring device
 *   decides approval — restored versions arrive unapproved).
 */
export function registerSyncRoutes(app: FastifyInstance, deps: SyncRoutesDeps): void {
  app.post(
    '/api/v1/sync/schedules',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(syncSchedulesBodySchema)],
    },
    async (request, reply) => {
      const body = request.body as SyncSchedulesBody
      const device = request.device!
      await replaceDeviceRegistrations(deps.db, {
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
      return reply.code(200).send({ ok: true })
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
