/**
 * What a run does with workflow memory (add-workflow-memory tasks 4.1 and
 * 4.3, design decisions 2 and 6):
 *
 * - at START, every remembered input the user did not set by hand takes its
 *   stored value (`resolveStartValues`);
 * - at the END of a run that would be `succeeded`, the rows the run collected
 *   are merged with the stored collection, the file is written, and only then
 *   is a single commit prepared (`prepareMemoryEnd`). If the merge or the file
 *   fails, the run becomes a failure BEFORE any terminal record exists and
 *   memory stays as it was.
 *
 * The commit itself rides the run's `succeeded` record in one storage write
 * (`appendRunRecord`, same lock and `setMany` as the Watch commit).
 */

import type { CollectedRows, RunState } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import type { SavedFile } from '../adapter/downloadsSaver'
import type { QueueEntry } from '../lib/stores'
import { writeCsv } from './csv'
import { loadWaitingRows, makeBatches, type WaitingRows } from '../google/waiting'
import {
  loadCollection,
  loadWorkflowMemory,
  mergeCollection,
  storedInputValues,
  type MemoryCommit,
  type StoredCollection,
} from './memoryStore'

/** The file saver the host wires (the offscreen blob bridge + chrome.downloads). */
export type SaveFile = (
  name: string,
  bytes: Uint8Array,
  mime: string,
  options?: { conflictAction?: 'overwrite' | 'uniquify' },
) => Promise<SavedFile>

/** Failure codes a run can end with because of memory. */
export const MEMORY_FAILURE = {
  COLLECTION_FULL: 'COLLECTION_FULL',
  FILE_SAVE_FAILED: 'FILE_SAVE_FAILED',
  MEMORY_WRITE_FAILED: 'MEMORY_WRITE_FAILED',
} as const

/** True when the workflow remembers an input or collects rows. */
export function hasMemory(doc: WorkflowDocument): boolean {
  return Object.values(doc.inputs).some((input) => input.remember !== undefined) || doc.steps.some((step) => step.type === 'collect')
}

/** A run that changes nothing: replays, self-tests and trials only READ memory. */
export function isDiagnosticState(state: Pick<RunState, 'replay' | 'selfTest' | 'trial'>): boolean {
  return state.replay === true || state.selfTest !== undefined || state.trial !== undefined
}

/* ------------------------------------------------------------------ */
/* Start                                                                */
/* ------------------------------------------------------------------ */

/**
 * The names of remembered inputs an explicit override sets for ONE run. A
 * value equal to what the input would take anyway (the stored value, else the
 * default) is not a change: the on-demand form is prefilled with it, and
 * submitting it untouched must still move memory.
 */
export function userSetRememberedInputs(
  doc: WorkflowDocument,
  overrides: Record<string, string>,
  stored: Record<string, string>,
): string[] {
  const names: string[] = []
  for (const [name, value] of Object.entries(overrides)) {
    const input = doc.inputs[name]
    if (input?.remember === undefined) continue
    const current = stored[name] ?? (input.default === undefined ? undefined : String(input.default))
    if (value !== current) names.push(name)
  }
  return names
}

/**
 * Fills every remembered input the user did not set by hand from the store
 * (else its default) at the moment the run starts, so two queued runs read
 * consecutive values and a resumed run keeps the value it started with.
 */
export async function resolveStartValues(entry: QueueEntry, doc: WorkflowDocument): Promise<QueueEntry> {
  const remembered = Object.entries(doc.inputs).filter(([, input]) => input.remember !== undefined)
  if (remembered.length === 0) return entry
  const stored = await storedInputValues(entry.workflowId, doc.inputs)
  const resolvedInputs = { ...entry.resolvedInputs }
  for (const [name, input] of remembered) {
    if (entry.userInputs?.includes(name) === true) continue
    const value = stored[name] ?? (input.default === undefined ? undefined : String(input.default))
    if (value !== undefined) resolvedInputs[name] = value
  }
  return { ...entry, resolvedInputs }
}

/* ------------------------------------------------------------------ */
/* End of a successful run                                              */
/* ------------------------------------------------------------------ */

export interface MemoryEndDeps {
  now(): Date
  saveFile?: SaveFile
  /** A fresh id for a batch of rows going to a Google file (default: a random UUID). */
  newBatchId?: () => string
}

export interface MemoryEnd {
  /** The state to record: unchanged, or the failure the run became. */
  state: RunState
  /** The commit to write with the `succeeded` record; absent when memory stays as it was. */
  commit?: MemoryCommit
}

function failed(state: RunState, doc: WorkflowDocument, stepId: string, code: string, message: string, pause = false): RunState {
  return {
    ...state,
    status: 'failed-and-notified',
    waiting: undefined,
    failure: { code, stepId, message },
    ...(pause || doc.onFailure?.then === 'pause_and_notify' ? { pauseSchedule: true as const } : {}),
  }
}

/** `YYYY-MM-DD` in the device's local time: the date a per-run file carries. */
function localDate(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** `WebChores/prices.csv` → `WebChores/prices-2026-12-15.csv`. */
export function perRunFileName(file: string, now: Date): string {
  return file.replace(/\.csv$/i, `-${localDate(now)}.csv`)
}

function nextValue(doc: WorkflowDocument, state: RunState, name: string): string | undefined {
  const remember = doc.inputs[name]?.remember
  if (remember === undefined) return undefined
  if (remember.add !== undefined) {
    const current = Number(state.resolvedInputs[name])
    if (!Number.isFinite(current) || state.resolvedInputs[name] === '') return undefined
    return String(current + remember.add)
  }
  if (remember.from !== undefined) return state.vars[remember.from]
  return undefined
}

/** Adds the "rows added / skipped" counts to the log entry of the collect step that read them. */
function withCountNote(state: RunState, stepId: string, note: string): RunState {
  const index = state.log.map((entry) => entry.stepId).lastIndexOf(stepId)
  if (index === -1) return state
  const log = state.log.map((entry, at) => (at === index ? { ...entry, warnings: [...(entry.warnings ?? []), note] } : entry))
  return { ...state, log }
}

/**
 * Ends a run that is about to be recorded `succeeded`: merge, then file, then
 * a prepared commit (design decision 6). Nothing is written to storage here.
 */
export async function prepareMemoryEnd(state: RunState, doc: WorkflowDocument | undefined, deps: MemoryEndDeps): Promise<MemoryEnd> {
  // A run that ends in failure or by a stop still keeps the rows its finished items found (live rows); nothing else moves.
  const partial = state.status === 'failed-and-notified' || state.status === 'stopped-by-user'
  if ((state.status !== 'succeeded' && !partial) || doc === undefined || isDiagnosticState(state) || !hasMemory(doc)) return { state }
  if (partial && (state.collectPending ?? []).every((entry) => entry.rows.length === 0)) return { state }
  // "Nothing to fetch this time" is a success that fetched nothing: nothing moves.
  if (state.nothingFound === true) return { state }

  const pending: CollectedRows[] = state.collectPending ?? []
  const collectSteps = doc.steps.filter((step) => step.type === 'collect' && step.source !== undefined)
  const collectedRows = pending.reduce((sum, entry) => sum + entry.rows.length, 0)
  // A run over a list that held no rows (onEmpty: accept) moves nothing, so
  // the next run reads the same page again.
  const moveValues = !partial && !(collectSteps.length > 0 && collectedRows === 0)

  let next = state
  const collections: MemoryCommit['collections'] = []
  const googleWaiting: NonNullable<MemoryCommit['googleWaiting']> = []
  const at = deps.now().toISOString()

  for (const entry of pending) {
    if (entry.rows.length === 0) continue
    const perRun = entry.mode === 'per_run'
    const stored = perRun ? undefined : await loadCollection(state.workflowId, entry.stepId)
    const merged = mergeCollection(stored, entry, at)
    if (!merged.ok) {
      const message =
        merged.reason === 'rows'
          ? `The collection of step "${entry.stepId}" is full: it would hold ${merged.rows} rows and the limit is 10,000. Nothing was removed. Save the file and clear the collection on the workflow's page, then run again.`
          : `The collection of step "${entry.stepId}" is full: it would take ${(merged.bytes / 1024 / 1024).toFixed(1)} MB and the limit is 2 MB. Nothing was removed. Save the file and clear the collection on the workflow's page, then run again.`
      if (partial) return { state }
      return { state: failed(state, doc, entry.stepId, MEMORY_FAILURE.COLLECTION_FULL, message, true) }
    }
    const googleStep = doc.steps.find((step): step is Extract<typeof step, { type: 'collect' }> => step.type === 'collect' && step.id === entry.stepId && step.to !== undefined)
    // A Sheet row made from `values` was written cell by cell while the run went on; it only joins the collection now.
    if (googleStep?.to === 'google_sheet' && googleStep.values !== undefined) {
      next = withCountNote(next, entry.stepId, `collect added ${merged.added} row(s) and skipped ${merged.skipped} already there`)
      collections.push({ stepId: entry.stepId, collection: merged.collection })
      continue
    }
    if (googleStep?.to !== undefined) {
      // Rows for a Google file are not written now: they are committed with the run
      // and added afterwards in batches (design decision 13). Nothing is lost on a crash.
      const before = stored?.rows.length ?? 0
      const fresh = merged.collection.rows.slice(before).map((row) => Object.fromEntries(merged.collection.columns.map((column, at) => [column, row[at] ?? ''])))
      if (fresh.length > 0) {
        const earlier = await loadWaitingRows(state.workflowId, entry.stepId)
        const record: WaitingRows = {
          ...(earlier ?? { attempts: 0, batches: [] }),
          kind: googleStep.to,
          marker: `webchores:${state.workflowId}:${entry.stepId}`,
          columns: merged.collection.columns,
          numbers: googleStep.numbers ?? [],
          ...(googleStep.line !== undefined ? { line: googleStep.line } : {}),
          batches: [...(earlier?.batches ?? []), ...makeBatches(fresh, deps.newBatchId ?? (() => crypto.randomUUID()))],
        }
        googleWaiting.push({ stepId: entry.stepId, waiting: record })
      }
      next = withCountNote(next, entry.stepId, `collect added ${merged.added} row(s) for the Google file and skipped ${merged.skipped} already there`)
      collections.push({ stepId: entry.stepId, collection: merged.collection })
      continue
    }
    if (merged.collection.rows.length > 0) {
      const name = perRun ? perRunFileName(entry.file, deps.now()) : entry.file
      try {
        if (deps.saveFile === undefined) throw new Error('this build cannot save files')
        await deps.saveFile(name, writeCsv(merged.collection.columns, merged.collection.rows, entry.separator), 'text/csv', {
          conflictAction: perRun ? 'uniquify' : 'overwrite',
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        if (partial) return { state }
        return {
          state: failed(
            state,
            doc,
            entry.stepId,
            MEMORY_FAILURE.FILE_SAVE_FAILED,
            `The file "${name}" could not be saved in Downloads, so nothing was remembered and the next run reads the same page. ${reason} If Chrome asks where to save each file, turn that off in Chrome's download settings.`,
          ),
        }
      }
    }
    next = withCountNote(next, entry.stepId, `collect added ${merged.added} row(s) and skipped ${merged.skipped} already there`)
    if (!perRun) collections.push({ stepId: entry.stepId, collection: merged.collection })
  }

  const values: MemoryCommit['values'] = {}
  if (moveValues) {
    for (const [name, input] of Object.entries(doc.inputs)) {
      if (input.remember === undefined || state.userSetInputs?.includes(name) === true) continue
      const value = nextValue(doc, state, name)
      if (value !== undefined) values[name] = { value, type: input.type }
    }
  }
  if (Object.keys(values).length === 0 && collections.length === 0) return { state: next }
  return { state: next, commit: { workflowId: state.workflowId, values, collections, ...(googleWaiting.length > 0 ? { googleWaiting } : {}), at } }
}

/** The rows a collection holds, for the panel and the file (re-exported for callers). */
export async function loadWorkflowCollections(workflowId: string): Promise<Array<{ stepId: string; collection: StoredCollection }>> {
  const { collections } = await loadWorkflowMemory(workflowId)
  const out: Array<{ stepId: string; collection: StoredCollection }> = []
  for (const stepId of collections) {
    const collection = await loadCollection(workflowId, stepId)
    if (collection !== undefined) out.push({ stepId, collection })
  }
  return out
}
