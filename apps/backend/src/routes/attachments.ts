import type { FastifyInstance } from 'fastify'
import type { PgBoss } from 'pg-boss'
import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { runAttachments, runs, workflows } from '../db/schema.js'
import { attachmentEmailDedupeKey, enqueueEmailJob } from '../jobs/payloads.js'
import { loadEntitlements, planRequiredReply } from '../billing/resolve.js'
import { httpError, parsedBody, requireDevice, validateBody } from './helpers.js'
import { attachmentUploadSchema, type AttachmentUploadBody } from './schemas.js'

export interface AttachmentRoutesDeps {
  db: Db
  /** Started pg-boss (JOBS_ENABLED) or null — late-attachment emails only enqueue when jobs run. */
  boss: PgBoss | null
}

/** Design decision 4 (add-email-file-attachments): 10 MB per file, on DECODED bytes. */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
/** File-capture spec: the backend holds a file at most 72 hours. */
const ATTACHMENT_TTL_MS = 72 * 60 * 60 * 1000

/**
 * POST /api/v1/runs/attachments (add-email-file-attachments, task 2.2). Device
 * auth; the body names the CLIENT run id + step id and carries the base64 file.
 *
 * One transaction: resolve the run (the device's OWN run — client_run_id is
 * unique per device — whose workflow must belong to the device's account;
 * missing or account-mismatched is the same 404, never which), then insert the
 * attachment with ON CONFLICT DO NOTHING — a duplicate upload is an idempotent
 * success with no side effects (the outbox retries deliveries).
 *
 * AFTER the commit (pg-boss is a separate connection — the apply.ts post-commit
 * pattern): when the row is NEW and the run's notice email ALREADY went out
 * (runs.noticeSentAt set — the notice cannot wait for this file anymore), the
 * file is emailed separately via an 'attachment-email' job. When the notice has
 * NOT gone out yet, nothing is enqueued: the run-notice job is waiting for this
 * file and picks it up from the table when it fires.
 *
 * add-billing (task 2.5): gated by the `attachments` entitlement — before any
 * run lookup, a plan without it gets the 402 plan-required feature answer
 * naming `attachments` (same shape as backup/restore; never an auth failure).
 * Enforcement off → never gated; pilot accounts always allowed.
 */
export function registerAttachmentRoutes(app: FastifyInstance, deps: AttachmentRoutesDeps): void {
  app.post(
    '/api/v1/runs/attachments',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(attachmentUploadSchema)],
      // The 10 MB cap is on DECODED bytes; base64 inflates ~4/3. The wire
      // budget is 16 MiB for a 12 MB test/edge file's base64 PLUS envelope
      // slack — without it, exactly-12 MB bodies hit Fastify's generic parser
      // 413 (bad-request) instead of this route's attachment-too-large.
      bodyLimit: 16 * 1024 * 1024 + 128 * 1024,
    },
    async (request, reply) => {
      const body = parsedBody<AttachmentUploadBody>(request)
      const device = request.device!

      // Plan gate BEFORE any run resolution: a plan answer never leaks
      // whether the named run exists (the 404 below stays the only 404).
      const billing = await loadEntitlements(deps.db, device.accountId)
      if (billing.enforced && !billing.entitlements.attachments) {
        request.log.info(`[attachments] upload plan-required account=${device.accountId}`)
        return planRequiredReply(reply, 'attachments')
      }

      const bytes = Buffer.from(body.bytesBase64, 'base64')
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        throw httpError(413, 'attachment-too-large')
      }

      const result = await deps.db.transaction(async (tx) => {
        // The run must be THIS device's run (client run ids are device-scoped)
        // and its workflow must belong to the device's account. One answer for
        // both failures: 404 run-not-found (never leak which check failed).
        const [run] = await tx
          .select({
            id: runs.id,
            noticeSentAt: runs.noticeSentAt,
            workflowAccountId: workflows.accountId,
          })
          .from(runs)
          .innerJoin(workflows, eq(workflows.id, runs.workflowId))
          .where(and(eq(runs.deviceId, device.id), eq(runs.clientRunId, body.runId)))
          .limit(1)
        if (!run || run.workflowAccountId !== device.accountId) {
          throw httpError(404, 'run-not-found')
        }

        // Idempotency key (runId, stepId): a re-delivered upload is a no-op.
        const inserted = await tx
          .insert(runAttachments)
          .values({
            accountId: device.accountId,
            runId: run.id,
            stepId: body.stepId,
            filename: body.filename,
            mime: body.mime,
            size: bytes.length,
            bytes,
            expiresAt: new Date(Date.now() + ATTACHMENT_TTL_MS),
          })
          .onConflictDoNothing({ target: [runAttachments.runId, runAttachments.stepId] })
          .returning({ id: runAttachments.id })

        return { runId: run.id, noticeSentAt: run.noticeSentAt, inserted: inserted.length > 0 }
      })

      // Post-commit seam: the notice already went out without the file → the
      // file follows in its own email. noticeSentAt still null → the waiting
      // run-notice job will attach this file; enqueueing now would be too early.
      if (result.inserted && result.noticeSentAt !== null && deps.boss) {
        try {
          await enqueueEmailJob(deps.boss, {
            kind: 'attachment-email',
            accountId: device.accountId,
            runId: result.runId,
            stepId: body.stepId,
            dedupeKey: attachmentEmailDedupeKey(result.runId, body.stepId),
          })
        } catch (cause) {
          // Non-fatal (ingest's enqueue discipline): the row is stored; a later
          // duplicate upload re-tries the enqueue while the key has no sent row.
          request.log.warn(
            `[attachments] attachment-email enqueue failed for ${result.runId}/${body.stepId}: ${cause instanceof Error ? cause.message : String(cause)}`,
          )
        }
      }

      return reply.code(200).send({ accepted: true })
    },
  )
}
