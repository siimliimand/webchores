import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { PgBoss } from 'pg-boss'
import type { Auth, SessionUser } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { streamAccountExport } from '../account/export.js'
import { verifyReauth } from '../account/reauth.js'
import { deleteAccountRunHistory } from '../account/run-history.js'
import { runAccountDeletion } from '../jobs/account-deletion.js'
import { enqueueAccountDeletion } from '../jobs/payloads.js'
import { httpError, parsedBody, requireUser, validateBody } from './helpers.js'

export interface AccountRoutesDeps {
  db: Db
  auth: Auth
  /** The Better Auth secret — the TOTP enrollment secrets were encrypted with it. */
  authSecret: string
  /** Started pg-boss (JOBS_ENABLED) or null — deletion then runs inline (dev/test). */
  boss: PgBoss | null
  /**
   * Cancels the account's subscription at the payment provider BEFORE any
   * account data is deleted (add-billing design decision 8) — REQUIRED in
   * every mode: the pg-boss worker path gets it from jobs/register.ts, and
   * this route's dev/test inline path passes it straight through, so the two
   * paths cannot drift. server.ts injects the real one (billing/cancel.ts).
   */
  cancelAtProvider: (accountId: string) => Promise<void>
}

const reauthBodySchema = z.strictObject({
  password: z.string().min(1),
  totpCode: z.string().optional(),
})

const exportBodySchema = reauthBodySchema
type ExportBody = z.infer<typeof exportBodySchema>

const deleteAccountBodySchema = z.strictObject({
  password: z.string().min(1),
  totpCode: z.string().optional(),
  confirmation: z.string(),
})
type DeleteAccountBody = z.infer<typeof deleteAccountBodySchema>

/** The exact confirmation phrase (pinned contract). */
const DELETE_CONFIRMATION_PHRASE = 'delete my account'

/**
 * Account data-rights routes (add-account-data-rights). All session-guarded
 * (requireUser); export + delete additionally require a fresh password (and
 * the TOTP code when enrolled) — a stolen session cookie alone must not be
 * able to exfiltrate or destroy an account.
 *
 * - POST /api/v1/account/export      → streamed JSON download, nothing persisted.
 * - POST /api/v1/account/delete-runs → history wipe, synchronous, honest counts.
 * - POST /api/v1/account/delete      → whole-account deletion ASYNC via a
 *   pg-boss job (enqueued requestedVia 'self'). When pg-boss is not running
 *   (dev/test, JOBS_ENABLED=false) there is no queue to enqueue into, so the
 *   SAME job function runs inline — the user-visible contract (200 { ok: true }
 *   + the account is gone) holds in every mode.
 */
export function registerAccountRoutes(app: FastifyInstance, deps: AccountRoutesDeps): void {
  // --- POST /api/v1/account/export ------------------------------------------
  app.post(
    '/api/v1/account/export',
    { preValidation: [requireUser(deps), validateBody(exportBodySchema)] },
    async (request, reply) => {
      const body = parsedBody<ExportBody>(request)
      await verifyReauth({
        db: deps.db,
        authSecret: deps.authSecret,
        account: request.account!,
        password: body.password,
        ...(body.totpCode !== undefined ? { totpCode: body.totpCode } : {}),
      })

      // Streamed, section by section (nothing buffered as one giant string,
      // nothing persisted server-side). The filename is today's UTC date.
      const filenameDate = new Date().toISOString().slice(0, 10)
      reply.header('content-type', 'application/json')
      reply.header('content-disposition', `attachment; filename="bwa-export-${filenameDate}.json"`)
      return reply.send(Readable.from(streamAccountExport({ db: deps.db }, request.account!.id)))
    },
  )

  // --- POST /api/v1/account/delete-runs --------------------------------------
  // Session-only (no re-auth per the pinned contract): history erasure is
  // reversible-by-absence (the runs are gone, the account stays).
  app.post('/api/v1/account/delete-runs', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const result = await deleteAccountRunHistory(deps.db, request.account!.id)
    return reply.code(200).send({
      ok: true,
      deletedRuns: result.deletedRuns,
      deletedStepLogs: result.deletedStepLogs,
    })
  })

  // --- POST /api/v1/account/delete -------------------------------------------
  app.post(
    '/api/v1/account/delete',
    { preValidation: [requireUser(deps), validateBody(deleteAccountBodySchema)] },
    async (request, reply) => {
      const body = parsedBody<DeleteAccountBody>(request)
      // Confirmation FIRST (pinned order): a mistyped phrase is a client
      // mistake (400), not an auth failure.
      if (body.confirmation !== DELETE_CONFIRMATION_PHRASE) {
        throw httpError(400, 'confirmation-mismatch')
      }
      const account: SessionUser = request.account!
      await verifyReauth({
        db: deps.db,
        authSecret: deps.authSecret,
        account,
        password: body.password,
        ...(body.totpCode !== undefined ? { totpCode: body.totpCode } : {}),
      })

      if (deps.boss) {
        await enqueueAccountDeletion(deps.boss, { accountId: account.id, requestedVia: 'self' })
      } else {
        // Dev/test mode (JOBS_ENABLED=false): no queue exists, so run the SAME
        // deletion function inline. Production always has the boss handle.
        await runAccountDeletion({ db: deps.db, boss: null, log: (line) => request.log.warn(line), cancelAtProvider: deps.cancelAtProvider }, {
          accountId: account.id,
          requestedVia: 'self',
        })
      }
      return reply.code(200).send({ ok: true })
    },
  )
}
