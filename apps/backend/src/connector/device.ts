import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Db } from '../db/client.js'
import { connectorDrafts, sharedRecordings, workflows } from '../db/schema.js'
import { httpError, parsedBody, requireDevice, validateBody } from '../routes/helpers.js'
import {
  ackConnectorDraftsBodySchema,
  type AckConnectorDraftsBody,
  shareRecordingBodySchema,
  type ShareRecordingBody,
} from '../routes/schemas.js'

/**
 * The connector's DEVICE half (change add-chat-connector, task 2.4): the
 * routes the paired browser extension calls with its existing device token
 * (requireDevice — the pinned /api/v1 device auth; the connector's OAuth
 * grant never touches these, the chat cannot make anything run, design
 * decision "a stolen connector token cannot make anything run"). Every route
 * scopes to `request.device.accountId`; bodies validate through
 * `validateBody` (z.strictObject → 400 validation-error) exactly like every
 * /api/v1 route.
 *
 * The wire contract is PINNED with the extension's client (already
 * implemented — apps/extension/src/lib/backend.ts):
 *
 * - POST /api/v1/connector/recordings (contract 1) — share one masked
 *   recording. ONE live recording per (account, workflowClientId):
 *   re-sharing REPLACES — the previous live row is hard-deleted NOW and its
 *   pending drafts cascade with it, which is correct: the chat drafts from
 *   what is shared NOW, not what was shared before (a tombstoned row inside
 *   its ack+1h fix window keeps its drafts and dies in the sweep).
 * - GET /api/v1/connector/drafts (contract 2) — the account's
 *   unacknowledged drafts, oldest first (acked rows are DELETED by the ack,
 *   so "unacknowledged" is every remaining row).
 * - POST /api/v1/connector/drafts/ack (contract 3) — deletes each
 *   acknowledged draft row immediately (device-sync spec: "after which the
 *   server deletes it"); unknown/foreign ids are silently ignored (the
 *   device treats ack as idempotent). Retention linkage — design decision 6:
 *   the FIRST ack touching a given recording tombstones that recording
 *   `deletedAt = now + 1h` (the chat's one-hour fix window); a recording
 *   with several drafts tombstones ONCE (the update matches only rows whose
 *   tombstone is still unset, so acks of later drafts can never extend the
 *   window), and the sweep hard-deletes past the grace.
 * - DELETE /api/v1/connector/recordings/:id (contract 4) — USER-initiated
 *   deletion (the device deleted the workflow): HARD-delete the row now
 *   (privacy spec: "deleted when the user deletes it"); pending drafts
 *   cascade via the FK. 404 for unknown, foreign AND already-deleted ids —
 *   the devices.ts convention ("Unknown, foreign or already-removed → 404,
 *   idempotent-ish"), chosen deliberately over a 200-on-replay: the
 *   extension calls this best-effort after a local workflow deletion and
 *   logs failures, so a 404 on a re-delete costs nothing, while 404 keeps
 *   the "does this recording exist" oracle closed across accounts.
 *
 * Registration: `registerConnectorDeviceRoutes(app, deps)` — called from
 * src/server.ts next to the other connector routes (the integrator's one
 * wiring line after review; this module owns nothing else).
 */

/**
 * The chat's fix window (design decision 6): after the first draft is
 * acknowledged the recording is tombstoned for THIS long before the sweep
 * hard-deletes it, so the conversation can submit a corrected draft. The
 * ack+1h grace is why the sweep runs HOURLY — a daily sweep would let
 * content linger up to ~24 h past the promised deletion (privacy spec
 * "deleted within one hour").
 */
export const ACK_TOMBSTONE_GRACE_MS = 60 * 60 * 1000

/**
 * The heartbeat's `pendingDrafts` count (contract 5, device-sync spec "The
 * heartbeat reply MUST announce pending connector drafts"): ONE COUNT over
 * the account's connector_drafts rows. Acknowledged rows are deleted by the
 * ack endpoint and the 30-day sweep expires never-acked ones, so every
 * remaining row IS pending — no `ackedAt` column to filter on.
 */
export async function countPendingConnectorDrafts(db: Db, accountId: string): Promise<number> {
  const [row] = await db
    .select({ pending: sql<number>`count(*)::int` })
    .from(connectorDrafts)
    .where(eq(connectorDrafts.accountId, accountId))
  return row?.pending ?? 0
}

export interface ConnectorDeviceRoutesDeps {
  db: Db
}

export function registerConnectorDeviceRoutes(app: FastifyInstance, deps: ConnectorDeviceRoutesDeps): void {
  // 1. Share (contract 1): 201 { recordingId, createdAt }. Re-sharing
  //    REPLACES (delete live row + insert, one transaction so a partial
  //    state can never exist — the schema carries no unique constraint for
  //    "one live recording", so the delete-then-insert IS the invariant).
  app.post(
    '/api/v1/connector/recordings',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(shareRecordingBodySchema)],
      // The parser must not 413 a valid max-size payload before the schema
      // sees it: 1 M chars × up to 4 UTF-8 bytes + JSON encoding overhead.
      // MAX_RECORDING_TEXT_CHARS (routes/schemas.ts) stays the binding cap.
      bodyLimit: 8 * 1024 * 1024,
    },
    async (request, reply) => {
      const body = parsedBody<ShareRecordingBody>(request)
      const accountId = request.device!.accountId
      const inserted = await deps.db.transaction(async (tx) => {
        // Resolve the workflows row when it exists (nullable FK on purpose —
        // the schema comment in app.ts: a share may precede that workflow's
        // first backup push, "pairing, record, share — no heartbeat between";
        // a null-workflowId row is still collected by the 30-day sweep, so
        // resolving to null here is safe, not a leak).
        const [workflow] = await tx
          .select({ id: workflows.id })
          .from(workflows)
          .where(and(eq(workflows.accountId, accountId), eq(workflows.clientId, body.workflowClientId)))
          .limit(1)
        // Replace: hard-delete the LIVE row(s) for this (account, clientId).
        // Tombstoned rows inside their ack+1h fix window keep their pending
        // drafts — the chat is mid-fix on THOSE; the sweep collects them.
        await tx
          .delete(sharedRecordings)
          .where(
            and(
              eq(sharedRecordings.accountId, accountId),
              eq(sharedRecordings.workflowClientId, body.workflowClientId),
              isNull(sharedRecordings.deletedAt),
            ),
          )
        const [row] = await tx
          .insert(sharedRecordings)
          .values({
            accountId,
            workflowId: workflow?.id ?? null,
            workflowClientId: body.workflowClientId,
            name: body.name,
            text: body.text,
          })
          .returning({ id: sharedRecordings.id, createdAt: sharedRecordings.createdAt })
        return row!
      })
      return reply.code(201).send({ recordingId: inserted.id, createdAt: inserted.createdAt.toISOString() })
    },
  )

  // 2. Pull (contract 2): 200 { drafts: [...] }, the account's
  //    unacknowledged drafts, oldest first (then id — same-millisecond
  //    drafts keep a stable order, the listPendingFlags convention).
  app.get('/api/v1/connector/drafts', { preValidation: [requireDevice({ db: deps.db })] }, async (request, reply) => {
    const accountId = request.device!.accountId
    const rows = await deps.db
      .select({
        id: connectorDrafts.id,
        recordingId: connectorDrafts.recordingId,
        workflowClientId: connectorDrafts.workflowClientId,
        document: connectorDrafts.document,
        createdAt: connectorDrafts.createdAt,
      })
      .from(connectorDrafts)
      .where(eq(connectorDrafts.accountId, accountId))
      .orderBy(asc(connectorDrafts.createdAt), asc(connectorDrafts.id))
    return reply.code(200).send({
      drafts: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    })
  })

  // 3. Ack (contract 3): 200 { ok: true }. One transaction: delete THIS
  //    account's drafts named by the ids (unknown/foreign ids match nothing
  //    and are silently ignored — the pinned idempotent-ack semantics), then
  //    tombstone each touched recording ONCE.
  app.post(
    '/api/v1/connector/drafts/ack',
    { preValidation: [requireDevice({ db: deps.db }), validateBody(ackConnectorDraftsBodySchema)] },
    async (request, reply) => {
      const body = parsedBody<AckConnectorDraftsBody>(request)
      const accountId = request.device!.accountId
      await deps.db.transaction(async (tx) => {
        const acked = await tx
          .delete(connectorDrafts)
          .where(and(eq(connectorDrafts.accountId, accountId), inArray(connectorDrafts.id, body.ids)))
          .returning({ id: connectorDrafts.id, recordingId: connectorDrafts.recordingId })
        const recordingIds = [...new Set(acked.map((row) => row.recordingId))]
        if (recordingIds.length > 0) {
          // FIRST-ack-only tombstone (design decision 6): `deletedAt` must
          // still be NULL for the update to match, so the FIRST ack touching
          // a recording stamps now+1h and every LATER ack of another draft
          // for the same recording matches nothing — the window is never
          // extended. Scoped to the caller's account for defence in depth
          // (the ids already came from this account's drafts).
          await tx
            .update(sharedRecordings)
            .set({ deletedAt: new Date(Date.now() + ACK_TOMBSTONE_GRACE_MS) })
            .where(
              and(
                eq(sharedRecordings.accountId, accountId),
                inArray(sharedRecordings.id, recordingIds),
                isNull(sharedRecordings.deletedAt),
              ),
            )
        }
      })
      return reply.code(200).send({ ok: true })
    },
  )

  // 4. User-initiated recording deletion (contract 4): 200 { ok: true },
  //    404 unknown / foreign / already-deleted (see module doc for the
  //    convention choice). HARD delete — no tombstone, no grace: the privacy
  //    spec's "deleted when the user deletes it" is immediate; the pending
  //    drafts cascade via the recording FK.
  app.delete(
    '/api/v1/connector/recordings/:id',
    { preValidation: [requireDevice({ db: deps.db })] },
    async (request, reply) => {
      const id = z.uuid().safeParse((request.params as { id?: string }).id)
      if (!id.success) throw httpError(404, 'recording-not-found')
      const deleted = await deps.db
        .delete(sharedRecordings)
        .where(and(eq(sharedRecordings.id, id.data), eq(sharedRecordings.accountId, request.device!.accountId)))
        .returning({ id: sharedRecordings.id })
      if (deleted.length === 0) throw httpError(404, 'recording-not-found')
      return reply.code(200).send({ ok: true })
    },
  )
}
