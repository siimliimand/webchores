import type { FastifyInstance } from 'fastify'
import type { PgBoss } from 'pg-boss'
import type { Db } from '../db/client.js'
import { applyIngestEntries } from '../ingest/apply.js'
import { loadEntitlements, planRequiredReply } from '../billing/resolve.js'
import { requireDevice, validateBody } from './helpers.js'
import { ingestBodySchema, type IngestBody, type IngestEntry } from './schemas.js'

export interface IngestRoutesDeps {
  db: Db
  /** Started pg-boss (JOBS_ENABLED) or null — emails only enqueue when jobs run. */
  boss: PgBoss | null
}

/**
 * Whether an ingest entry carries the Watch CHANGED LINES (add-watch-workflows'
 * `includeChanges` output). The lines are the one piece of page content the
 * backend holds — and the piece add-billing sells: a count-only/baseline watch
 * result (changeCount/baselineSavedCount without changeLines) is a plain run
 * notice, not a change-line delivery, so it passes freely and only its EMAIL is
 * plan-gated at send time.
 */
function carriesChangeLines(entry: IngestEntry): boolean {
  return entry.kind !== 'sign-in-email' && entry.changeLines !== undefined
}

/**
 * POST /api/v1/ingest — device auth, batched run results + sign-in requests
 * (task 9.6). Each valid batch is applied in per-entry transactions by
 * `applyIngestEntries` (see that module for the idempotency model and the
 * pinned expected-run / email-job seams). Validation is strictObject: any
 * extra field — above all page-content-shaped ones — is a 400 before any
 * handler logic runs (privacy spec).
 *
 * add-billing (task 2.5, wired onto the sibling add-watch-workflows path):
 * entries carrying Watch change lines are refused with the 402 plan-required
 * feature answer naming `watchEmails` while enforcement is on. The check runs
 * BEFORE any entry is applied, so the refusal is all-or-nothing per batch —
 * entries are idempotent, so the device simply re-delivers after upgrading or
 * dropping `includeChanges` (its heartbeat-cached plan says how). Ingest
 * itself stays open for every plan (design decision 3): batches without
 * change lines are never gated, whatever the plan.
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
      const device = request.device!

      // Watch change lines need the `watchEmails` entitlement (the entitlement
      // load only happens for batches that actually carry lines — the plain
      // ingest hot path never pays for it).
      if (body.entries.some(carriesChangeLines)) {
        const billing = await loadEntitlements(deps.db, device.accountId)
        if (billing.enforced && !billing.entitlements.watchEmails) {
          request.log.info(`[ingest] change lines plan-required account=${device.accountId}`)
          return planRequiredReply(reply, 'watchEmails')
        }
      }

      const result = await applyIngestEntries(deps, device, body, {
        log: (line) => request.log.warn(line),
      })
      return reply.code(200).send({ accepted: result.accepted })
    },
  )
}
