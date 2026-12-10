import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { runFlags, runs, workflows } from '../db/schema.js'
import type { PendingFlag } from '../routes/schemas.js'

/**
 * Run-flag delivery over the device contact (change add-ratings-and-autonomy,
 * task 5.2 + design decision 7). A flag is created by the web app
 * (POST /api/v1/runs/:id/flag) and consumed by the OWNING device:
 *
 * - `listPendingFlags` — the device's unacknowledged flags, oldest first, as
 *   the heartbeat reply's `pendingFlags` (default [] when none). Ordered by
 *   createdAt (then id, so same-millisecond flags keep a stable order); the
 *   device applies each one (a flag can only DEMOTE) and acks it.
 * - `acknowledgeFlags` — stamps `acknowledged_at = now` on the named rows,
 *   scoped to THIS device and still-unacknowledged rows only. Unknown ids
 *   (and ids of another device's flags) match nothing and are silently
 *   ignored — the device may ack a flag whose run the backend already
 *   cleaned (a flag row dies with its run, FK cascade).
 *
 * The heartbeat handler acks FIRST, then lists pending: a flag acknowledged
 * in this very contact does not come back in the same reply.
 */

/** The pending (unacknowledged) flags of one device, oldest first. */
export async function listPendingFlags(db: Db, opts: { deviceId: string }): Promise<PendingFlag[]> {
  const rows = await db
    .select({
      id: runFlags.id,
      reason: runFlags.reason,
      clientId: workflows.clientId,
      clientRunId: runs.clientRunId,
    })
    .from(runFlags)
    .innerJoin(workflows, eq(workflows.id, runFlags.workflowId))
    .innerJoin(runs, eq(runs.id, runFlags.runId))
    .where(and(eq(runFlags.deviceId, opts.deviceId), isNull(runFlags.acknowledgedAt)))
    .orderBy(asc(runFlags.createdAt), asc(runFlags.id))
  return rows.map((row) => ({
    id: row.id,
    workflowClientId: row.clientId,
    // The device matches the flag against ITS OWN run history, so the wire
    // carries the client run id (see pendingFlagSchema in schemas.ts).
    runId: row.clientRunId,
    reason: row.reason,
  }))
}

export interface AcknowledgeFlagsOptions {
  deviceId: string
  /** The `pendingFlags.id`s the device processed (≤ 100 — request schema cap). */
  flagIds: string[]
}

/**
 * Acknowledges the named flags for one device. Returns how many rows were
 * stamped (unknown/foreign/already-acked ids silently match nothing).
 */
export async function acknowledgeFlags(db: Db, opts: AcknowledgeFlagsOptions): Promise<number> {
  if (opts.flagIds.length === 0) return 0
  const stamped = await db
    .update(runFlags)
    .set({ acknowledgedAt: new Date() })
    .where(
      and(
        eq(runFlags.deviceId, opts.deviceId),
        isNull(runFlags.acknowledgedAt),
        inArray(runFlags.id, opts.flagIds),
      ),
    )
    .returning({ id: runFlags.id })
  return stamped.length
}
