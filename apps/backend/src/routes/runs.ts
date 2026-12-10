import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { and, eq, isNull } from 'drizzle-orm'
import type { Auth } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { runFlags, runs, workflows } from '../db/schema.js'
import { httpError, requireUser, validateBody } from './helpers.js'
import { flagRunBodySchema, type FlagRunBody } from './schemas.js'

export interface RunRoutesDeps {
  db: Db
  auth: Auth
}

/**
 * Session-authed WRITE route on a single run (change add-ratings-and-autonomy,
 * task 5.2) — the sibling of the read routes in routes/workflows.ts, in its
 * own file so the read wave stays untouched.
 *
 * POST /api/v1/runs/:id/flag — the web app marks one of the account's runs as
 * wrong (optional free-text `reason`, ≤ 500 chars). SESSION auth only: the
 * account that owns the run (runs → workflows → accountId); a foreign or
 * malformed id is a plain 404 — no existence oracle. One UNACKNOWLEDGED flag
 * per run: flagging again before the device acknowledged the first is a 409
 * `already-flagged` (after the ack, flagging the same run again is a NEW flag
 * — the web app may legitimately re-flag a run it flagged before). The row
 * rides the run's own device + workflow, and reaches that device as a
 * heartbeat `pendingFlags` entry (src/sync/flags.ts); a flag can only DEMOTE
 * the workflow's autonomy level (design decision 7), so there is nothing a
 * forged flag could escalate.
 */
export function registerRunRoutes(app: FastifyInstance, deps: RunRoutesDeps): void {
  app.post(
    '/api/v1/runs/:id/flag',
    { preValidation: [requireUser(deps), validateBody(flagRunBodySchema)] },
    async (request, reply) => {
      const body = request.body as FlagRunBody
      const accountId = request.account!.id
      const rawId = (request.params as { id: string }).id
      const id = z.uuid().safeParse(rawId)
      if (!id.success) throw httpError(404, 'not-found')

      // Account scope via the run's owning workflow (account edge) — same
      // join as GET /api/v1/runs/:id. Not found / not owned → the same 404.
      const [run] = await deps.db
        .select({
          runId: runs.id,
          deviceId: runs.deviceId,
          workflowId: runs.workflowId,
          workflowClientId: workflows.clientId,
        })
        .from(runs)
        .innerJoin(workflows, eq(workflows.id, runs.workflowId))
        .where(and(eq(runs.id, id.data), eq(workflows.accountId, accountId)))
        .limit(1)
      if (!run) throw httpError(404, 'not-found')

      // One live (unacknowledged) flag per run: the device processes flags
      // one by one, and a second pending flag for the same run would only
      // double-demotion-queue the same complaint.
      const [pending] = await deps.db
        .select({ id: runFlags.id })
        .from(runFlags)
        .where(and(eq(runFlags.runId, run.runId), isNull(runFlags.acknowledgedAt)))
        .limit(1)
      if (pending) {
        throw httpError(409, 'already-flagged', { flagId: pending.id })
      }

      const [flag] = await deps.db
        .insert(runFlags)
        .values({
          deviceId: run.deviceId,
          runId: run.runId,
          workflowId: run.workflowId,
          reason: body.reason ?? null,
        })
        .returning({ id: runFlags.id, createdAt: runFlags.createdAt })

      return reply.code(201).send({
        id: flag!.id,
        runId: run.runId,
        workflowClientId: run.workflowClientId,
        reason: body.reason ?? null,
        createdAt: flag!.createdAt.toISOString(),
      })
    },
  )
}
