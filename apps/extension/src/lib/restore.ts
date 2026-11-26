/**
 * Backup-restore planning (task 9.13/A4): the pure mapping from a
 * `GET /api/v1/sync/backup` payload to on-device import operations. The UI
 * and the background handler are thin renderers/executors over this — no
 * messaging, no stores, no react, so vitest pins every rule in plain Node.
 *
 * THE SPEC'S SEMANTICS:
 * - Restored workflows arrive as UNAPPROVED DRAFTS: clientId + name are
 *   kept, every version's doc is upserted verbatim, and the payload's
 *   `approvals` metadata is IGNORED — the restoring device decides approval
 *   (the backend aggregates approvals across the account's devices; they are
 *   report fidelity, never a grant).
 * - NO schedule is registered: scheduling needs an approved, active version
 *   and stays a user action.
 * - CONFLICTS (a workflow with this clientId already exists on the device):
 *   the plan still emits import operations for every payload version — the
 *   store's import upserts `versions[doc.version]` (server semantics) and
 *   leaves the existing approval state untouched.
 * - An EMPTY backup plans nothing: the honest no-op (the summary says so),
 *   never a fake success count.
 * - Invalid documents (a backup predating a validator tightening) are named
 *   per version and excluded — a bad version never blocks the good ones.
 */

import { validateWorkflow, type WorkflowDocument } from '@bwa/workflow-schema'
import type { BackupRestorePayload } from './backend'

/** One planned import: `importWorkflow(doc)` upserts exactly this version. */
export interface RestoreImportOp {
  clientId: string
  doc: WorkflowDocument
  version: number
}

export interface RestoreInvalidEntry {
  clientId: string
  version: number
  /** First validation issue, `code at path: message` — the summary quotes it. */
  message: string
}

export interface RestorePlan {
  /** Import operations, payload order, versions ascending within a workflow. */
  ops: RestoreImportOp[]
  /** Distinct client ids with at least one plannable version. */
  workflowIds: string[]
  /** Versions excluded by the validator, named for the summary. */
  invalid: RestoreInvalidEntry[]
}

/** Sorts decimal version keys numerically ascending (string record keys). */
function versionKeys(versions: Record<string, unknown>): number[] {
  return Object.keys(versions)
    .map(Number)
    .filter((key) => Number.isFinite(key))
    .sort((a, b) => a - b)
}

export function planRestore(payload: BackupRestorePayload): RestorePlan {
  const ops: RestoreImportOp[] = []
  const workflowIds: string[] = []
  const invalid: RestoreInvalidEntry[] = []

  for (const workflow of payload.workflows) {
    let plannable = false
    for (const version of versionKeys(workflow.versions)) {
      const raw = workflow.versions[String(version)]
      const result = validateWorkflow(raw)
      if (!result.ok) {
        const first = result.errors[0]
        invalid.push({
          clientId: workflow.clientId,
          version,
          message: first !== undefined ? `${first.code} at ${first.path}: ${first.message}` : 'validation failed',
        })
        continue
      }
      ops.push({ clientId: workflow.clientId, doc: workflow.versions[String(version)] as WorkflowDocument, version })
      plannable = true
    }
    if (plannable) workflowIds.push(workflow.clientId)
  }

  return { ops, workflowIds, invalid }
}

/** The panel's result summary line for a plan (also used for the no-op case). */
export function restoreSummary(plan: RestorePlan): string {
  if (plan.ops.length === 0) {
    return plan.invalid.length > 0
      ? `Nothing could be restored — ${plan.invalid.length} version(s) failed validation.`
      : 'The backup is empty — nothing to restore.'
  }
  const workflows = plan.workflowIds.length
  const versions = plan.ops.length
  const restored = `Restored ${workflows} ${workflows === 1 ? 'workflow' : 'workflows'} (${versions} ${versions === 1 ? 'version' : 'versions'}) as unapproved drafts — approve to schedule.`
  return plan.invalid.length > 0 ? `${restored} ${plan.invalid.length} version(s) failed validation and were skipped.` : restored
}
