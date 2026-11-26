import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/client.js'
import { requireDevice, validateBody } from './helpers.js'
import { ingestBodySchema, type IngestBody } from './schemas.js'

export interface IngestRoutesDeps {
  db: Db
}

/**
 * POST /api/v1/ingest — device auth, batched run results + sign-in requests.
 *
 * TODO(9.6): the ingest HANDLER lands in the run-result ingest wave. This
 * scaffold registers the route with the exact pinned schema so the extension
 * wave can build against a live validator; until then a valid request gets an
 * honest 501, not a silent accept. Idempotency per (deviceId, entry id) and
 * the no-page-content rule are enforced in 9.6 on top of runs/step_logs.
 */
export function registerIngestRoutes(app: FastifyInstance, deps: IngestRoutesDeps): void {
  void deps
  app.post(
    '/api/v1/ingest',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(ingestBodySchema)],
      // Offline devices catch up in one big batch (step logs only — no page
      // content, per the privacy spec).
      bodyLimit: 10 * 1024 * 1024,
    },
    async (_request, reply) => {
      const _body = _request.body as IngestBody // shape enforced; consumed by 9.6
      void _body
      return reply.code(501).send({ error: 'not-implemented' })
    },
  )
}
