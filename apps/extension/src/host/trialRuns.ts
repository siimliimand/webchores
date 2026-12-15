/**
 * Trial runs (add-readiness-check task 3.3): on-demand runs of ONE version
 * with input values DIFFERENT from the recording, flagged as trials, whose
 * outcome is stored per version as readiness evidence (design decision 5)
 * until the user answers "Is this the right result?" — or records that
 * there are no other items.
 *
 * The flag rides the queue entry and the persisted run state the same way
 * the `replay`/`selfTest` markers do (module augmentation, spreads through
 * the machine's transitions, never a wire field — `lib/backend.ts` maps the
 * outbox explicitly). The runner reads it at terminal time
 * (`recordTrialOutcome`) and stores the run + what its prompt will show:
 * the downloaded file's name and size (when the hooks kept metadata for the
 * run) and the first extracted values — the design risk note: the prompt
 * must show WHAT was fetched, not just offer a button. The user's answer
 * lands through `setTrialConfirmation` (the panel's Confirm/Reject click);
 * rejected runs stay listed so the readiness report can name them.
 */

import type { WorkflowDocument } from '@bwa/workflow-schema'
import type { RunState } from '@bwa/interpreter'
import { loadTrialRuns, recordTrialRun, type StoredAttachmentRef, type TrialRunRecord } from '../lib/stores'

/* ------------------------------------------------------------------ */
/* Additive markers                                                    */
/* ------------------------------------------------------------------ */

/**
 * Additive `trial` marker on the queue entry and the persisted run state:
 * which version the trial ran, so the terminal hook stores the outcome
 * under the right (workflow, version) pair.
 */
declare module '@bwa/interpreter' {
  interface RunState {
    trial?: { version: number }
  }
}

declare module '../lib/stores' {
  interface QueueEntry {
    trial?: { version: number }
  }
}

/* ------------------------------------------------------------------ */
/* What the confirmation prompt shows                                  */
/* ------------------------------------------------------------------ */

/** How many extracted values the prompt (and the stored record) carries. */
export const TRIAL_EXTRACTED_LIMIT = 3

/** How many collected rows a stored trial keeps per `collect` step (add-workflow-memory task 5.3). */
export const TRIAL_ROWS_LIMIT = 50

/** The rows a trial's `collect` steps would have added, capped; undefined when it collected none. */
export function trialCollected(state: Pick<RunState, 'collectPending'>): TrialRunRecord['collected'] {
  const entries = (state.collectPending ?? []).filter((entry) => entry.rows.length > 0)
  if (entries.length === 0) return undefined
  return entries.map((entry) => ({
    file: entry.mode === 'per_run' ? `${entry.file} (a new file each run)` : entry.file,
    columns: entry.columns,
    rows: entry.rows.slice(0, TRIAL_ROWS_LIMIT),
    total: entry.rows.length,
  }))
}

/**
 * The first extracted values of a run (task 3.3): the extract steps' `set`
 * variables in document order, capped at `limit`. Pure over the document
 * and the run's final vars — later transforms may reformat a value, and
 * the final value is what the run actually produced.
 */
export function firstExtractedValues(doc: WorkflowDocument, vars: Record<string, string>, limit: number = TRIAL_EXTRACTED_LIMIT): Record<string, string> {
  const values: Record<string, string> = {}
  for (const step of doc.steps) {
    if (step.type !== 'extract') continue
    if (Object.keys(values).length >= limit) break
    const name = step.set ?? step.id
    const value = vars[name]
    if (value !== undefined) values[name] = value
  }
  return values
}

/* ------------------------------------------------------------------ */
/* The terminal hook                                                   */
/* ------------------------------------------------------------------ */

/**
 * The terminal hook the runner calls for a `trial`-marked run (task 3.3):
 * store the run's outcome + prompt evidence per version, unanswered. All
 * terminal states are recorded (a failed trial is honest evidence too) —
 * only a SUCCEEDED trial later shows the confirmation prompt. `files` are
 * the run's kept attachment refs, read BEFORE the outcome record consumes
 * them. Evidence problems are logged, never allowed to break the run's
 * finalization.
 */
export async function recordTrialOutcome(state: RunState, doc: WorkflowDocument, now: Date, files: readonly StoredAttachmentRef[] = []): Promise<void> {
  const marker = state.trial
  if (marker === undefined) return
  try {
    const file = files[0]
    const record: TrialRunRecord = {
      runId: state.runId,
      ranAt: now.toISOString(),
      inputs: { ...state.resolvedInputs },
      succeeded: state.status === 'succeeded',
      confirmation: null,
      ...(file !== undefined ? { file: { filename: file.filename, sizeBytes: file.sizeBytes } } : {}),
      ...(state.status === 'succeeded' && Object.keys(firstExtractedValues(doc, state.vars)).length > 0
        ? { extractedFirst: firstExtractedValues(doc, state.vars) }
        : {}),
      ...(state.status === 'succeeded' && trialCollected(state) !== undefined ? { collected: trialCollected(state) } : {}),
    }
    await recordTrialRun(state.workflowId, marker.version, record)
  } catch (error) {
    console.error(`[bwa] storing the trial outcome for run ${state.runId} failed`, error)
  }
}

/* ------------------------------------------------------------------ */
/* The user's answer                                                   */
/* ------------------------------------------------------------------ */

/**
 * The panel's Confirm/Reject click (task 3.3): set the answer on one
 * stored trial run. Refused honestly when the run id is not this version's
 * trial — a stale prompt (the evidence reset with a new version, or the
 * run never stored) must not create an orphan record.
 */
export async function setTrialConfirmation(workflowId: string, version: number, runId: string, confirmed: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  const trials = await loadTrialRuns(workflowId, version)
  const stored = trials.find((candidate) => candidate.runId === runId)
  if (stored === undefined) {
    return { ok: false, error: `Run ${runId} is not a stored trial of workflow "${workflowId}" version ${version} — the prompt is stale; the next status refresh shows the truth.` }
  }
  await recordTrialRun(workflowId, version, {
    ...stored,
    confirmation: confirmed ? 'confirmed' : 'rejected',
    answeredAt: new Date().toISOString(),
  })
  return { ok: true }
}
