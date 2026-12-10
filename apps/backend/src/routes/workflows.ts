import { and, asc, desc, eq, inArray, isNull, lt } from 'drizzle-orm'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import type { Auth } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { devices, runs, stepLogs, workflowAudit, workflowVersions, workflows, expectedRuns } from '../db/schema.js'
import { httpError, requireUser } from './helpers.js'

export interface WorkflowRoutesDeps {
  db: Db
  auth: Auth
}

/**
 * Session-authed READ routes for the web app (task 9.10 builds the UI on
 * these). Account-scoped everywhere: every query joins/filters by the
 * session user's id, and foreign or malformed ids are a plain 404 (no
 * existence oracle).
 *
 * Shapes (9.10 contract):
 * - GET /api/v1/workflows → `{ workflows: [{ id, clientId, name,
 *   activeVersion, lastRun }] }` — live (non-deleted) workflows only.
 *   `activeVersion` is the highest stored version: the FROZEN schema has no
 *   place for the device-reported active version (the backup envelope keeps
 *   it for restores; see src/sync/backup.ts). `lastRun` is the newest run
 *   summary `{ id, status, startedAt, finishedAt }` or null.
 * - GET /api/v1/workflows/:id/runs?limit=&before= → `{ runs: [RunWithLogs] }`
 *   newest first (startedAt DESC, id DESC). Keyset pagination: `before` is the
 *   LAST item's `startedAt` ISO instant from the previous page; runs at
 *   exactly that instant are excluded (two runs started at the same
 *   millisecond can straddle pages — acceptable for a history UI).
 * - GET /api/v1/workflows/:id/audit → `{ audit: [WorkflowAuditEntry] }`
 *   (harden-for-public-launch task 1.2) — the server-side change history,
 *   newest first, metadata only: event, version, actor kind/id/name, time and
 *   (for schedule moves) the from/to devices. Account-scoped like runs;
 *   deleted workflows read 404 exactly like the runs route.
 * - GET  /api/v1/runs/:id → one RunWithLogs.
 *
 * RunWithLogs = `{ id, clientRunId, deviceId, status, triggerKind,
 * scheduledDueTime, startedAt, finishedAt, supersededBy, logs: [...] }` —
 * logs are metadata only (no page content, privacy spec). `supersededBy`
 * names the occurrence that replaced a 'skipped-superseded' run. Awaiting
 * rows (state 'awaiting-device') are prepended to page 1 as synthetic rows —
 * see the runs-list route below.
 */

const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 200

/** The audit route's page cap — a UI-sized slice of the workflow's history. */
const MAX_AUDIT_ROWS = 200

/**
 * Cap on synthetic awaiting-device rows prepended to page 1 — a UI-sized
 * page; there is no honest "older awaiting" pagination (they carry no run
 * timestamps to keyset on).
 */
const MAX_AWAITING_ROWS = 20

const runsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
})

/** One run with its ordered step logs — shared by both run endpoints. */
interface RunWithLogs {
  id: string
  clientRunId: string
  deviceId: string
  status: string
  triggerKind: string
  scheduledDueTime: string | null
  startedAt: string
  finishedAt: string | null
  /** Set on 'skipped-superseded': the occurrence that superseded this run. */
  supersededBy: { id: string; dueTimeIso: string } | null
  logs: Array<{
    seq: number
    stepId: string
    type: string
    status: string
    startedAt: string
    finishedAt: string | null
    locatorMatched: string | null
    checks: unknown
    error: string | null
  }>
}

function serializeRun(run: typeof runs.$inferSelect, logs: Array<typeof stepLogs.$inferSelect>): RunWithLogs {
  return {
    id: run.id,
    clientRunId: run.clientRunId,
    deviceId: run.deviceId,
    status: run.status,
    triggerKind: run.triggerKind,
    scheduledDueTime: run.scheduledDueTime?.toISOString() ?? null,
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    supersededBy: run.supersededBy ?? null,
    logs: logs.map((log) => ({
      seq: log.seq,
      stepId: log.stepId,
      type: log.type,
      status: log.status,
      startedAt: log.startedAt.toISOString(),
      finishedAt: log.finishedAt?.toISOString() ?? null,
      locatorMatched: log.locatorMatched,
      checks: log.checks,
      error: log.error,
    })),
  }
}

/**
 * Synthetic run-history rows for runs still WAITING for an offline device
 * (expected_runs state 'awaiting-device'): no run row exists yet, so the
 * expected run itself is projected into the RunWithLogs shape. The id is
 * `awaiting:<expectedRunId>` (NOT a run uuid — the UI must not link it to
 * /runs/:id); the occurrence identity rides in clientRunId and the due
 * instant in scheduledDueTime + startedAt so the table sorts it sensibly.
 */
function serializeAwaitingRun(expected: typeof expectedRuns.$inferSelect): RunWithLogs {
  return {
    id: `awaiting:${expected.id}`,
    clientRunId: expected.identity,
    deviceId: expected.deviceId,
    status: 'awaiting-device',
    triggerKind: 'schedule',
    scheduledDueTime: expected.dueTime.toISOString(),
    startedAt: expected.dueTime.toISOString(),
    finishedAt: null,
    supersededBy: null,
    logs: [],
  }
}

/** Fetches the logs for a page of runs and stitches them in seq order. */
async function runsWithLogs(db: Db, runRows: Array<typeof runs.$inferSelect>): Promise<RunWithLogs[]> {
  if (runRows.length === 0) return []
  const logs = await db
    .select()
    .from(stepLogs)
    .where(inArray(stepLogs.runId, runRows.map((run) => run.id)))
    .orderBy(asc(stepLogs.seq))
  const logsByRun = new Map<string, Array<typeof stepLogs.$inferSelect>>()
  for (const log of logs) {
    const list = logsByRun.get(log.runId) ?? []
    list.push(log)
    logsByRun.set(log.runId, list)
  }
  return runRows.map((run) => serializeRun(run, logsByRun.get(run.id) ?? []))
}

export function registerWorkflowRoutes(app: FastifyInstance, deps: WorkflowRoutesDeps): void {
  // Workflow list + last-run summaries for the dashboard.
  app.get('/api/v1/workflows', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const accountId = request.account!.id
    const workflowRows = await deps.db
      .select({ id: workflows.id, clientId: workflows.clientId, name: workflows.name })
      .from(workflows)
      .where(and(eq(workflows.accountId, accountId), isNull(workflows.deletedAt)))
      .orderBy(asc(workflows.name), asc(workflows.clientId))

    const activeVersions = new Map<string, number>()
    if (workflowRows.length > 0) {
      const versionRows = await deps.db
        .select({ workflowId: workflowVersions.workflowId, version: workflowVersions.version })
        .from(workflowVersions)
        // Highest stored version per workflow (see module doc for why this is
        // the honest reading of "active version" on the frozen schema).
        .orderBy(desc(workflowVersions.version))
      for (const row of versionRows) {
        if (!activeVersions.has(row.workflowId)) activeVersions.set(row.workflowId, row.version)
      }
    }

    // Last run per workflow: one indexed probe each (runs_workflow_id_idx).
    const lastRuns = await Promise.all(
      workflowRows.map(async (workflow) => {
        const [last] = await deps.db
          .select({ id: runs.id, status: runs.status, startedAt: runs.startedAt, finishedAt: runs.finishedAt })
          .from(runs)
          .where(eq(runs.workflowId, workflow.id))
          .orderBy(desc(runs.startedAt), desc(runs.id))
          .limit(1)
        return last
      }),
    )

    return reply.code(200).send({
      workflows: workflowRows.map((workflow, index) => {
        const last = lastRuns[index]
        return {
          id: workflow.id,
          clientId: workflow.clientId,
          name: workflow.name,
          activeVersion: activeVersions.get(workflow.id) ?? null,
          lastRun:
            last === undefined
              ? null
              : {
                  id: last.id,
                  status: last.status,
                  startedAt: last.startedAt.toISOString(),
                  finishedAt: last.finishedAt?.toISOString() ?? null,
                },
        }
      }),
    })
  })

  // Paginated run history for one workflow.
  app.get(
    '/api/v1/workflows/:id/runs',
    { preValidation: [requireUser(deps)] },
    async (request, reply) => {
      const accountId = request.account!.id
      const rawId = (request.params as { id: string }).id
      const id = z.uuid().safeParse(rawId)
      if (!id.success) throw httpError(404, 'not-found')

      const [workflow] = await deps.db
        .select({ id: workflows.id })
        .from(workflows)
        .where(
          and(
            eq(workflows.id, id.data),
            eq(workflows.accountId, accountId),
            // Deleted workflows are not listed, so their history is not
            // reachable either — one consistent world for the UI.
            isNull(workflows.deletedAt),
          ),
        )
        .limit(1)
      if (!workflow) throw httpError(404, 'not-found')

      const query = runsQuerySchema.safeParse(request.query)
      if (!query.success) {
        throw httpError(400, 'validation-error', {
          issues: query.error.issues.map((issue) => ({
            path: issue.path.map(String).join('.'),
            message: issue.message,
          })),
        })
      }
      const limit = query.data.limit ?? DEFAULT_PAGE_LIMIT
      const before = query.data.before !== null && query.data.before !== undefined ? new Date(query.data.before) : null

      const runRows = await deps.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.workflowId, workflow.id),
            before !== null ? lt(runs.startedAt, before) : undefined,
          ),
        )
        .orderBy(desc(runs.startedAt), desc(runs.id))
        .limit(limit)

      // Page 1 only: prepend the runs still waiting for an offline device.
      // Later pages are run-only, so the keyset cursor (a run startedAt) is
      // never polluted by synthetic rows — the documented simpler approach
      // instead of interleaving them into the keyset order.
      let awaitingRows: RunWithLogs[] = []
      if (before === null) {
        const awaiting = await deps.db
          .select()
          .from(expectedRuns)
          .where(
            and(
              eq(expectedRuns.workflowId, workflow.id),
              eq(expectedRuns.state, 'awaiting-device'),
              isNull(expectedRuns.withdrawnAt),
            ),
          )
          .orderBy(desc(expectedRuns.dueTime))
          .limit(MAX_AWAITING_ROWS)
        awaitingRows = awaiting.map(serializeAwaitingRun)
      }

      return reply.code(200).send({ runs: [...awaitingRows, ...(await runsWithLogs(deps.db, runRows))] })
    },
  )

  // The workflow's server-side change history (harden-for-public-launch
  // task 1.2): newest first, metadata only, account-scoped, device names
  // resolved for device actors (the web History tab renders this verbatim).
  app.get(
    '/api/v1/workflows/:id/audit',
    { preValidation: [requireUser(deps)] },
    async (request, reply) => {
      const accountId = request.account!.id
      const rawId = (request.params as { id: string }).id
      const id = z.uuid().safeParse(rawId)
      if (!id.success) throw httpError(404, 'not-found')

      const [workflow] = await deps.db
        .select({ id: workflows.id })
        .from(workflows)
        .where(
          and(
            eq(workflows.id, id.data),
            eq(workflows.accountId, accountId),
            // Same world as the runs route: a deleted workflow's history is
            // not reachable.
            isNull(workflows.deletedAt),
          ),
        )
        .limit(1)
      if (!workflow) throw httpError(404, 'not-found')

      const rows = await deps.db
        .select({
          id: workflowAudit.id,
          event: workflowAudit.event,
          version: workflowAudit.version,
          actorKind: workflowAudit.actorKind,
          actorId: workflowAudit.actorId,
          detail: workflowAudit.detail,
          at: workflowAudit.at,
        })
        .from(workflowAudit)
        .where(eq(workflowAudit.workflowId, workflow.id))
        .orderBy(desc(workflowAudit.at), desc(workflowAudit.version))
        .limit(MAX_AUDIT_ROWS)

      // Device actors read their display name (one indexed probe for the
      // page's device ids); every other actor kind names itself.
      const deviceIds = [...new Set(rows.filter((row) => row.actorKind === 'device').map((row) => row.actorId))]
      const deviceNames = new Map<string, string>()
      if (deviceIds.length > 0) {
        const deviceRows = await deps.db
          .select({ id: devices.id, name: devices.name })
          .from(devices)
          .where(inArray(devices.id, deviceIds))
        for (const row of deviceRows) deviceNames.set(row.id, row.name)
      }

      return reply.code(200).send({
        audit: rows.map((row) => ({
          id: row.id,
          event: row.event,
          version: row.version,
          actorKind: row.actorKind,
          actorId: row.actorId,
          actorName:
            row.actorKind === 'device'
              ? (deviceNames.get(row.actorId) ?? row.actorId)
              : row.actorKind === 'session'
                ? 'web'
                : row.actorKind === 'connector'
                  ? 'Chat app'
                  : row.actorId,
          detail: row.detail,
          at: row.at.toISOString(),
        })),
      })
    },
  )

  // One run + its logs.
  app.get('/api/v1/runs/:id', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const accountId = request.account!.id
    const rawId = (request.params as { id: string }).id
    const id = z.uuid().safeParse(rawId)
    if (!id.success) throw httpError(404, 'not-found')

    // Account scope via the run's owning workflow (account edge).
    const [run] = await deps.db
      .select({ run: runs })
      .from(runs)
      .innerJoin(workflows, eq(workflows.id, runs.workflowId))
      .where(and(eq(runs.id, id.data), eq(workflows.accountId, accountId)))
      .limit(1)
    if (!run) throw httpError(404, 'not-found')

    const [serialized] = await runsWithLogs(deps.db, [run.run])
    return reply.code(200).send(serialized!)
  })
}
