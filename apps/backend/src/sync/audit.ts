import type { Db } from '../db/client.js'
import { workflowAudit, type WorkflowAuditActorKind, type WorkflowAuditDetail, type WorkflowAuditEvent } from '../db/schema.js'

/**
 * Workflow-audit write helper (change harden-for-public-launch, task 1.1).
 * ONE helper so every write site looks the same and none can drift away from
 * the invariants (device-sync spec "Workflow changes on the server are
 * recorded with the change"):
 *
 * - Entries are written by the CALLER'S transaction — `writeAuditEntries(tx,
 *   …)` takes the transaction handle, never a bare Db — so a change cannot
 *   exist without its event and a rolled-back change leaves no event behind
 *   (privacy-compliance spec "Backup write fails" scenario).
 * - Metadata only: an entry names the event, the workflow, one optional
 *   version, the actor and (for schedule moves) the two device ids. No
 *   document content, no diff — ever.
 */

/** A drizzle transaction handle (the only accepted write context). */
export type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0]

/** One audit entry to write alongside the change it describes. */
export interface WorkflowAuditEntry {
  accountId: string
  workflowId: string
  event: WorkflowAuditEvent
  /** The version the event names; omit for events without one. */
  version?: number
  actorKind: WorkflowAuditActorKind
  /** Device id, session/user id or connector client id — stored opaque. */
  actorId: string
  /** schedule-moved's two device ids; omit elsewhere. */
  detail?: WorkflowAuditDetail
}

/**
 * Inserts the batch in the caller's transaction. Empty batches are a no-op
 * (a push that changed nothing writes nothing). All entries share the
 * change's instant — the history shows one event per change, not per row.
 */
export async function writeAuditEntries(tx: DbTx, entries: WorkflowAuditEntry[], at: Date): Promise<void> {
  if (entries.length === 0) return
  await tx.insert(workflowAudit).values(
    entries.map((entry) => ({
      accountId: entry.accountId,
      workflowId: entry.workflowId,
      event: entry.event,
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      actorKind: entry.actorKind,
      actorId: entry.actorId,
      ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
      at,
    })),
  )
}
