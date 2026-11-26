import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/client.js'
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
 * Device sync routes — route + schema validation NOW (this scaffold), full
 * state handlers in later waves:
 *
 * - POST /api/v1/sync/schedules (TODO 9.5): the device is the source of truth;
 *   replaces all of THE DEVICE's schedule registrations and recomputes
 *   expected_runs. schedule_registrations / expected_runs already carry
 *   withdrawnAt so withdrawal (incl. device removal) is representable.
 * - POST /api/v1/sync/backup   (TODO 9.4): full replace of the ACCOUNT's
 *   workflow backup (all versions). Approvals are NOT restored as approved —
 *   device_workflow_approvals is device-scoped on purpose.
 * - GET  /api/v1/sync/backup   (TODO 9.4): the account's backed-up workflows
 *   for restore on a new device.
 */
export function registerSyncRoutes(app: FastifyInstance, deps: SyncRoutesDeps): void {
  void deps
  app.post(
    '/api/v1/sync/schedules',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(syncSchedulesBodySchema)],
    },
    async (_request, reply) => {
      const _body = _request.body as SyncSchedulesBody // shape enforced; consumed by 9.5
      void _body
      return reply.code(501).send({ error: 'not-implemented' })
    },
  )

  app.post(
    '/api/v1/sync/backup',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(syncBackupBodySchema)],
      bodyLimit: 10 * 1024 * 1024,
    },
    async (_request, reply) => {
      const _body = _request.body as SyncBackupBody // shape enforced; consumed by 9.4
      void _body
      return reply.code(501).send({ error: 'not-implemented' })
    },
  )

  app.get('/api/v1/sync/backup', { preValidation: [requireDevice({ db: deps.db })] }, async (_request, reply) => {
    return reply.code(501).send({ error: 'not-implemented' })
  })
}
