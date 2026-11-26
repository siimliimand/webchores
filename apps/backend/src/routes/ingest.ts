import type { FastifyInstance } from 'fastify'
import type { PgBoss } from 'pg-boss'
import type { Db } from '../db/client.js'
import { applyIngestEntries } from '../ingest/apply.js'
import { requireDevice, validateBody } from './helpers.js'
import { ingestBodySchema, type IngestBody } from './schemas.js'

export interface IngestRoutesDeps {
  db: Db
  /** Started pg-boss (JOBS_ENABLED) or null — emails only enqueue when jobs run. */
  boss: PgBoss | null
}

/**
 * POST /api/v1/ingest — device auth, batched run results + sign-in requests
 * (task 9.6). Each valid batch is applied in per-entry transactions by
 * `applyIngestEntries` (see that module for the idempotency model and the
 * pinned expected-run / email-job seams). Validation is strictObject: any
 * extra field — above all page-content-shaped ones — is a 400 before any
 * handler logic runs (privacy spec).
 */
export function registerIngestRoutes(app: FastifyInstance, deps: IngestRoutesDeps): void {
  app.post(
    '/api/v1/ingest',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(ingestBodySchema)],
      // Offline devices catch up in one big batch (step logs only — no page
      // content, per the privacy spec).
      bodyLimit: 10 * 1024 * 1024,
    },
    async (request, reply) => {
      const body = request.body as IngestBody
      const result = await applyIngestEntries(deps, request.device!, body, {
        log: (line) => request.log.warn(line),
      })
      return reply.code(200).send({ accepted: result.accepted })
    },
  )
}
