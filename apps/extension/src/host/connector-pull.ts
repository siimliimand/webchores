/**
 * The connector-draft pull (add-chat-connector task 4.2 — design decision 5
 * "the pull path reuses restore"): after a heartbeat reply that announces
 * `pendingDrafts > 0`, the device GETs the account's unacknowledged drafts,
 * validates EACH document ON THE DEVICE with the real `validateWorkflow`
 * (never trusting a server-validated document), imports the valid ones and
 * acknowledges every draft, after which the server deletes it.
 *
 * THE IMPORT IS THE RESTORE PATH: valid documents go through the SAME
 * `importWorkflow(doc, provenance)` store call the drafting routes and the
 * backup restore use — an UNAPPROVED draft version. That single path gives
 * the flow its whole shape:
 * - a draft whose `workflowClientId` matches no local workflow CREATES a new
 *   workflow record, still unapproved (`importWorkflow` builds the record;
 *   the provenance source `ai` becomes the record's `origin`) — the
 *   device-sync spec's "a draft whose id matches no local workflow becomes
 *   a new workflow record, still unapproved" falls out of the store, this
 *   module adds nothing to it;
 * - no approval record is written and no version is activated — the draft
 *   surfaces through the ordinary workflow list and the user approves it
 *   through the SAME approval screen a restored version uses (never
 *   auto-approved; the Web Store reviewer sees the identical
 *   unapproved-remote-document path).
 *
 * IDEMPOTENCE (soak finding 5: same-version re-imports change nothing): a
 * draft whose (workflowClientId, doc.version) is ALREADY stored locally is
 * a NO-OP import — the store would upsert (bumping `importedAt` and
 * appending a change-log line), so this module skips it and only acks. A
 * lost ack (network died after the imports) is therefore safe: the next
 * heartbeat re-announces the drafts, every re-pull is a no-op import, and
 * the acks are retried.
 *
 * INVALID DRAFTS (device-sync spec "Draft fails device validation"): NOT
 * imported, acked anyway (the server must stop holding them) and surfaced
 * with a visible reason — a device notice (the same store the withdrawals
 * and repair notices use) naming the workflow and the first validation
 * error, dismissed with the panel's ordinary notices section.
 *
 * ERRORS: 401/410 BackendErrors PROPAGATE — the heartbeat's catch handles
 * them through the established unpair paths. Every retryable failure
 * (network/server/rate-limit) throws too; the heartbeat swallows those and
 * the next beat retries naturally (never blocking the contact itself: the
 * reply's flags, plan and withdrawal fields are processed before this runs).
 */

import { validateWorkflow } from '@bwa/workflow-schema'
import type { BackendClient } from '../lib/backend'
import { addDeviceNotice, importWorkflow, loadWorkflows, type WorkflowStore } from '../lib/stores'

/** The provenance every imported connector draft carries (task 4.3). */
export const CONNECTOR_DRAFT_PROVENANCE = { source: 'ai', route: 'connector' } as const

/** The pull's honest summary — the heartbeat logs it, nothing user-facing depends on the shape. */
export interface ConnectorPullOutcome {
  /** Drafts the server listed. */
  pulled: number
  /** Imported as a NEW unapproved version (including new workflow records). */
  imported: number
  /** Skipped: the SAME document is already stored at that (id, version) — a re-delivered draft after a lost ack; acked only. */
  skipped: number
  /** Not imported: the document's id differs from the shared recording's workflow id — acked, notice written. */
  mismatched: number
  /** Not imported: a DIFFERENT document already holds that version number — acked, notice written. */
  versionTaken: number
  /** Failed device validation: acked, not imported, notice written. */
  invalid: number
}

export interface ConnectorPullDeps {
  /** The SAME backend client instance the beat just used for its contact. */
  backend: BackendClient
  now(): Date
  /**
   * The workflow-store snapshot the dedupe check reads (default
   * `loadWorkflows`). One read per pull; the import path takes its own
   * store lock, so the snapshot is only ever a read-model.
   */
  loadWorkflowStore?: () => Promise<WorkflowStore>
  /** The import seam (tests); default: the real `importWorkflow`. */
  importDoc?: (doc: Parameters<typeof importWorkflow>[0], provenance: { source: 'ai'; route: 'connector' }) => Promise<unknown>
  /** The notice seam (tests); default: `addDeviceNotice`. */
  addNotice?: (text: string, workflowId: string, workflowName: string) => Promise<void>
}

/**
 * The invalid-draft notice in the panel's plain voice (device-sync spec:
 * "the panel shows why"): names the WORKFLOW (the notices card renders only
 * the sentence, so the name must be inside it), the step context when the
 * issue carries a step id, and the first validation error in the SAME
 * `code at path: message` shape the restore summary quotes (lib/restore.ts).
 */
export function connectorDraftInvalidReason(
  workflowName: string,
  first: { code: string; path: string; message: string; stepId?: string },
): string {
  const step = first.stepId !== undefined ? ` (step "${first.stepId}")` : ''
  return `A draft for “${workflowName}” from your chat app failed validation on this device and was not imported: ${first.code} at ${first.path}${step}: ${first.message}`
}

/** The id-mismatch notice (the chat wrote a different workflow id than the shared recording's). */
export function connectorDraftIdMismatchReason(workflowName: string): string {
  return `A draft from your chat app for “${workflowName}” was not imported: its workflow id does not match the recording you shared. Ask the chat to resubmit using the id it was given.`
}

/** The version-collision notice (that version number already exists locally with different content). */
export function connectorDraftVersionTakenReason(workflowName: string, version: number): string {
  return `A draft from your chat app for “${workflowName}” was not imported: version ${version} already exists on this device. Ask the chat to resubmit with a higher version number.`
}

/**
 * The pull-and-acknowledge step. Throws on wire failure (the heartbeat
 * distinguishes 401/410 from the retryable rest); returns the per-draft
 * tally on success. An empty draft list acks nothing and touches nothing.
 */
export async function pullConnectorDrafts(deps: ConnectorPullDeps): Promise<ConnectorPullOutcome> {
  const { drafts } = await deps.backend.listConnectorDrafts()
  const outcome: ConnectorPullOutcome = { pulled: drafts.length, imported: 0, skipped: 0, mismatched: 0, versionTaken: 0, invalid: 0 }
  if (drafts.length === 0) return outcome

  const workflows = await (deps.loadWorkflowStore ?? loadWorkflows)()
  const writeNotice = deps.addNotice ?? ((text, workflowId, workflowName) =>
    addDeviceNotice({ kind: 'connector-draft-invalid', workflowId, workflowName, text }, deps.now()))
  const importDoc =
    deps.importDoc ??
    ((doc: Parameters<typeof importWorkflow>[0], provenance: { source: 'ai'; route: 'connector' }) => importWorkflow(doc, provenance))

  const acknowledged: string[] = []
  for (const draft of drafts) {
    const validation = validateWorkflow(draft.document)
    if (!validation.ok) {
      // Invalid: never imported; the named error is the visible reason
      // (device-sync spec) and the ack stops the server from holding it.
      // The store's dedupe (workflowId + kind) keeps one notice per
      // workflow — a second invalid draft for the same lineage adds no
      // duplicate card, the same rule a re-delivered withdrawal follows.
      const first = validation.errors[0]
      const workflowName = workflows[draft.workflowClientId]?.name ?? draft.workflowClientId
      await writeNotice(
        first !== undefined
          ? connectorDraftInvalidReason(workflowName, first)
          : `A draft for “${workflowName}” from your chat app failed validation on this device and was not imported.`,
        draft.workflowClientId,
        workflowName,
      )
      acknowledged.push(draft.id)
      outcome.invalid += 1
      continue
    }
    // Defence in depth for the server's id check: a document whose own id
    // is not the shared recording's workflow would create a new workflow or
    // add an unapproved version to an UNRELATED one (importWorkflow keys on
    // doc.id). Never imported; the user is told, the draft acked.
    if (validation.doc.id !== draft.workflowClientId) {
      const workflowName = workflows[draft.workflowClientId]?.name ?? validation.doc.name
      await writeNotice(connectorDraftIdMismatchReason(workflowName), draft.workflowClientId, workflowName)
      acknowledged.push(draft.id)
      outcome.mismatched += 1
      continue
    }
    // The (id, version) dedupe (soak finding 5): the SAME document already
    // stored there is a re-delivered draft (lost ack) — a silent no-op,
    // only the ack follows. A DIFFERENT document at that version must NOT
    // vanish silently (the chat was told "sent to your extension"): the
    // version is never overwritten and never renumbered (the document is
    // what the chat wrote; the repair flow likewise refuses a wrong version
    // rather than rewriting it) — a notice asks for a higher version.
    const stored = workflows[draft.workflowClientId]?.versions[validation.doc.version]
    if (stored !== undefined) {
      if (JSON.stringify(stored.doc) === JSON.stringify(validation.doc)) {
        outcome.skipped += 1
      } else {
        const workflowName = workflows[draft.workflowClientId]?.name ?? validation.doc.name
        await writeNotice(
          connectorDraftVersionTakenReason(workflowName, validation.doc.version),
          draft.workflowClientId,
          workflowName,
        )
        outcome.versionTaken += 1
      }
      acknowledged.push(draft.id)
      continue
    }
    // Task 4.3: the provenance rides the SAME importWorkflow parameter the
    // launch-metrics plumbing added — exactly how route B stamps
    // `{ source: 'ai', route: 'own-key' }` (drafting/service.ts provenanceOf).
    await importDoc(validation.doc, CONNECTOR_DRAFT_PROVENANCE)
    acknowledged.push(draft.id)
    outcome.imported += 1
  }

  if (acknowledged.length > 0) {
    await deps.backend.ackConnectorDrafts(acknowledged)
  }
  return outcome
}
