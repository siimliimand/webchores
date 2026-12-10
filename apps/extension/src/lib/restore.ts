/**
 * Backup-restore planning (task 9.13/A4): the pure mapping from a
 * `GET /api/v1/sync/backup` payload to on-device import operations. The UI
 * and the background handler are thin renderers/executors over this — no
 * messaging, no storage runtime, no react, so vitest pins every rule in
 * plain Node. (add-ratings-and-autonomy task 5.1: the plan now also carries
 * each workflow's autonomy data — TYPE-only imports from the stores module,
 * no runtime dependency — and the executor persists it through the store
 * paths.)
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
import type { BackupRatingWire, BackupRestorePayload } from './backend'
import type { AutonomyState, RatingRecord, TestCaseRecord, VersionProvenance, VersionProvenanceRoute, VersionProvenanceSource } from './stores'

/**
 * One planned import: `importWorkflow(doc)` upserts exactly this version.
 * `provenance` is the version's backed-up provenance (add-launch-metrics
 * task 1.1, design decision 1) — the executor hands it to the write-once
 * setter after the import; ABSENT when the backup carries no map entry (or
 * a malformed one), where the restoring device marks the version `restore`.
 */
export interface RestoreImportOp {
  clientId: string
  doc: WorkflowDocument
  version: number
  provenance?: VersionProvenance
}

export interface RestoreInvalidEntry {
  clientId: string
  version: number
  /** First validation issue, `code at path: message` — the summary quotes it. */
  message: string
}

/**
 * One workflow's AUTONOMY data from the backup (add-ratings-and-autonomy
 * task 5.1), planned alongside its import ops: the backed-up level (device
 * state riding the backup, design decision 1), the user's ratings and the
 * test cases. `testCases` arrives as the wire's `unknown[]` and is coerced
 * here — records that do not carry the `TestCaseRecord` shape are skipped
 * (a hand-edited or half-written backup never blocks the restore; the skip
 * is honest absence, not a fabricated case).
 */
export interface RestoreWorkflowExtras {
  clientId: string
  /** The backed-up autonomy level; ABSENT when the device never stored one — the store default then applies. */
  autonomy?: { level: 0 | 2 | 3 }
  ratings: BackupRatingWire[]
  testCases: TestCaseRecord[]
}

export interface RestorePlan {
  /** Import operations, payload order, versions ascending within a workflow. */
  ops: RestoreImportOp[]
  /** Distinct client ids with at least one plannable version. */
  workflowIds: string[]
  /** Versions excluded by the validator, named for the summary. */
  invalid: RestoreInvalidEntry[]
  /**
   * Per-workflow autonomy/rating/case data, payload order, only for
   * workflows with at least one plannable version (ADDITIVE —
   * add-ratings-and-autonomy task 5.1). The executor applies it AFTER the
   * imports, through the store paths below.
   */
  workflows: RestoreWorkflowExtras[]
}

/** Sorts decimal version keys numerically ascending (string record keys). */
function versionKeys(versions: Record<string, unknown>): number[] {
  return Object.keys(versions)
    .map(Number)
    .filter((key) => Number.isFinite(key))
    .sort((a, b) => a - b)
}

/* ------------------------------------------------------------------ */
/* Autonomy-data coercion (add-ratings-and-autonomy task 5.1)          */
/* ------------------------------------------------------------------ */

const RATING_VERDICTS = ['good', 'needs-fix', 'wrong'] as const
const CASE_ORIGINS = ['failed-run', 'needs-fix', 'wrong'] as const
const PROVENANCE_SOURCES: readonly VersionProvenanceSource[] = ['recording', 'ai', 'repair', 'import', 'sample', 'restore']
const PROVENANCE_ROUTES: readonly VersionProvenanceRoute[] = ['paste', 'own-key', 'hosted', 'connector']

/**
 * A pragmatic structural guard for one wire provenance entry
 * (add-launch-metrics task 1.1): the `source` must be in the vocabulary,
 * the `route` (when present) in its own, `autoApplied` (when present) a
 * boolean. An entry that does not carry the shape is SKIPPED — honest
 * absence (the restoring device then marks the version `restore`), never a
 * coerced lie.
 */
function isVersionProvenanceLike(value: unknown): value is VersionProvenance {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.source === 'string' &&
    (PROVENANCE_SOURCES as readonly string[]).includes(record.source) &&
    (record.route === undefined ||
      (typeof record.route === 'string' && (PROVENANCE_ROUTES as readonly string[]).includes(record.route))) &&
    (record.autoApplied === undefined || typeof record.autoApplied === 'boolean')
  )
}

/** A pragmatic structural guard for a wire test-case record (the wire type is `unknown[]`). */
function isTestCaseRecordLike(value: unknown): value is TestCaseRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    record.id !== '' &&
    typeof record.runId === 'string' &&
    typeof record.version === 'number' &&
    Number.isFinite(record.version) &&
    typeof record.createdAt === 'string' &&
    typeof record.problem === 'string' &&
    (record.dueTimeIso === null || typeof record.dueTimeIso === 'string') &&
    typeof record.origin === 'string' &&
    (CASE_ORIGINS as readonly string[]).includes(record.origin) &&
    typeof record.inputs === 'object' &&
    record.inputs !== null &&
    typeof record.outcome === 'object' &&
    record.outcome !== null &&
    typeof (record.outcome as Record<string, unknown>).status === 'string' &&
    typeof record.expect === 'object' &&
    record.expect !== null &&
    typeof (record.expect as Record<string, unknown>).mustSucceed === 'boolean' &&
    typeof record.active === 'boolean'
  )
}

/** A pragmatic structural guard for a wire rating. */
function isRatingWireLike(value: unknown): value is BackupRatingWire {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.runId === 'string' &&
    record.runId !== '' &&
    typeof record.version === 'number' &&
    Number.isFinite(record.version) &&
    typeof record.verdict === 'string' &&
    (RATING_VERDICTS as readonly string[]).includes(record.verdict) &&
    typeof record.at === 'string' &&
    (record.note === undefined || typeof record.note === 'string')
  )
}

/**
 * The backup's per-workflow autonomy data, coerced honestly: case records
 * that do not carry the `TestCaseRecord` shape and ratings with an unknown
 * verdict are skipped (documented absence — a coerced lie would be worse),
 * surviving case records are re-pointed at THIS workflow's clientId (the
 * payload's nesting is the authority), and everything else passes through
 * verbatim — including a case's RETIRED state (`active: false`,
 * `retiredAt`, `retiredReason` ride along untouched).
 */
function extrasFromWire(clientId: string, workflow: BackupRestorePayload['workflows'][number]): RestoreWorkflowExtras {
  const testCases = (Array.isArray(workflow.testCases) ? workflow.testCases : []).filter(isTestCaseRecordLike).map((testCase) => ({
    ...testCase,
    workflowId: clientId,
  }))
  const ratings = (Array.isArray(workflow.ratings) ? workflow.ratings : []).filter(isRatingWireLike)
  const level = workflow.autonomy?.level
  return {
    clientId,
    ratings,
    testCases,
    // Absent when never stored (or a level the ladder does not know — the
    // read-only rungs are 0/2/3): the restoring device then keeps its store
    // default rather than invent a level.
    ...(level === 0 || level === 2 || level === 3 ? { autonomy: { level } } : {}),
  }
}

/**
 * The backup's ratings as store `RatingRecord`s for `workflowId` — the
 * workflow id is re-attached from the backup's `clientId` (the wire shape
 * omits it). Pure; the executor persists the MERGED list.
 */
export function restoredRatingRecords(clientId: string, ratings: readonly BackupRatingWire[]): RatingRecord[] {
  return ratings.map((rating) => ({
    runId: rating.runId,
    workflowId: clientId,
    version: rating.version,
    verdict: rating.verdict,
    ...(rating.note !== undefined ? { note: rating.note } : {}),
    at: rating.at,
  }))
}

/**
 * Merge restored ratings into a workflow's existing ones (pure): a run the
 * device has ALREADY rated keeps its local record (the local verdict is the
 * user's own latest word; the backup's copy of the same run adds nothing),
 * the backup's runs are appended in payload order, and the result is capped
 * at the store's newest-100 rule by the caller (`RATINGS_LIMIT`).
 */
export function mergeRestoredRatings(existing: readonly RatingRecord[], incoming: readonly RatingRecord[]): RatingRecord[] {
  const ratedRunIds = new Set(existing.map((rating) => rating.runId))
  return [...existing, ...incoming.filter((rating) => !ratedRunIds.has(rating.runId))]
}

/**
 * The restored autonomy STATE for a backed-up level (design decision 1): a
 * fresh device-side state whose level IS the backed-up level — never higher
 * (only a backup a device wrote can carry a level, so restore can only ever
 * set what a device earned). The streak starts at 0 and the state explains
 * itself; the engine's history stays append-only from here.
 */
export function restoredAutonomyState(level: 0 | 2 | 3, now: string): AutonomyState {
  return { level, cleanStreak: 0, since: now, reason: 'restored from backup' }
}

export function planRestore(payload: BackupRestorePayload): RestorePlan {
  const ops: RestoreImportOp[] = []
  const workflowIds: string[] = []
  const invalid: RestoreInvalidEntry[] = []
  const workflows: RestoreWorkflowExtras[] = []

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
      // The backed-up per-version provenance (add-launch-metrics task 1.1):
      // carried through the plan when it carries the wire shape; a missing
      // or malformed map entry stays absent and the executor's `restore`
      // fallback applies (design decision 1).
      const wireProvenance = workflow.provenance?.[String(version)]
      ops.push({
        clientId: workflow.clientId,
        doc: workflow.versions[String(version)] as WorkflowDocument,
        version,
        ...(isVersionProvenanceLike(wireProvenance) ? { provenance: wireProvenance } : {}),
      })
      plannable = true
    }
    if (plannable) {
      workflowIds.push(workflow.clientId)
      workflows.push(extrasFromWire(workflow.clientId, workflow))
    }
  }

  return { ops, workflowIds, invalid, workflows }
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
