/**
 * The side panel's pure logic for workflow memory (add-workflow-memory
 * tasks 5.1 and 5.2): the approval screen's continuation lines, the
 * workflow page's view of remembered values and collections, and the check
 * for a value the user types. No react, no messaging, no `chrome.*`.
 */

import type { WorkflowDocument } from '@bwa/workflow-schema'
import { COLLECTION_WARN_FRACTION, collectionUsage, MAX_COLLECTION_BYTES, MAX_COLLECTION_ROWS, type StoredCollection, type WorkflowMemoryEntry } from '../../host/memoryStore'

/** What the device holds for one workflow: its values and one summary per collection. */
export interface MemorySnapshot {
  values: WorkflowMemoryEntry['values']
  collections: Array<{ stepId: string; rows: number; bytes: number; updatedAt: string; file: string }>
}

export const EMPTY_MEMORY: MemorySnapshot = { values: {}, collections: [] }

/** Builds the snapshot from what the stores return. */
export function snapshotOf(entry: WorkflowMemoryEntry, collections: Array<{ stepId: string; collection: StoredCollection }>): MemorySnapshot {
  return {
    values: entry.values,
    collections: collections.map(({ stepId, collection }) => ({
      stepId,
      rows: collection.rows.length,
      bytes: collectionUsage(collection).bytes,
      updatedAt: collection.updatedAt,
      file: collection.file,
    })),
  }
}

/** The remembered inputs of a document, in declaration order. */
export function rememberedInputs(doc: WorkflowDocument): Array<{ name: string; type: string; defaultValue: string | undefined }> {
  return Object.entries(doc.inputs)
    .filter(([, input]) => input.remember !== undefined)
    .map(([name, input]) => ({ name, type: input.type, defaultValue: input.default === undefined ? undefined : String(input.default) }))
}

/** The `collect` steps of a document that keep rows between runs (`append`). */
export function growingCollections(doc: WorkflowDocument): Array<{ stepId: string; file: string }> {
  return doc.steps.flatMap((step) => (step.type === 'collect' && step.mode !== 'per_run' ? [{ stepId: step.id, file: step.saveAs }] : []))
}

/* ------------------------------------------------------------------ */
/* Approval (task 5.1)                                                  */
/* ------------------------------------------------------------------ */

/**
 * Where the version under review continues (design decision 8): a value kept
 * under the same input name and type continues; anything else starts again
 * from the default with an empty collection. The first approval and a
 * workflow restored on another computer both start again.
 */
export function memoryContinuationLines(doc: WorkflowDocument, memory: MemorySnapshot): string[] {
  const lines: string[] = []
  for (const input of rememberedInputs(doc)) {
    const stored = memory.values[input.name]
    if (stored !== undefined && stored.type === input.type) {
      lines.push(`It continues from "${input.name}" = ${stored.value}, where the earlier runs stopped.`)
    } else if (stored !== undefined) {
      lines.push(`"${input.name}" changed type, so it starts again from ${input.defaultValue ?? 'its starting value'}.`)
    } else {
      lines.push(`"${input.name}" starts from ${input.defaultValue ?? 'its starting value'}.`)
    }
  }
  for (const { stepId, file } of growingCollections(doc)) {
    const held = memory.collections.find((entry) => entry.stepId === stepId)
    if (held !== undefined && held.rows > 0) {
      lines.push(`It keeps the ${held.rows} row${held.rows === 1 ? '' : 's'} already collected in "${file}".`)
    } else {
      lines.push(`"${file}" starts with an empty collection.`)
    }
  }
  return lines
}

/* ------------------------------------------------------------------ */
/* The workflow's page (task 5.2)                                       */
/* ------------------------------------------------------------------ */

export interface MemoryValueView {
  name: string
  /** The value the next run reads: the stored one, else the default. */
  next: string
  /** True when a stored value exists, so "Reset" has something to do. */
  stored: boolean
  type: string
}

export interface MemoryCollectionView {
  stepId: string
  file: string
  rows: number
  /** `"340 rows · changed 2026-12-10 08:00 UTC"`, or the empty wording. */
  summary: string
  /** The limit warning from 90% of either limit; null below it. */
  warning: string | null
  /** The note beside the file name: edits made in the file are lost. */
  note: string
  canSave: boolean
  canClear: boolean
}

export interface MemoryView {
  values: MemoryValueView[]
  collections: MemoryCollectionView[]
}

function whenLabel(iso: string): string {
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime()) ? 'earlier' : `${parsed.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** The warning from 90% of the row or size limit; the limit itself is a failed run, never a cut. */
export function collectionWarning(rows: number, bytes: number): string | null {
  const rowFraction = rows / MAX_COLLECTION_ROWS
  const byteFraction = bytes / MAX_COLLECTION_BYTES
  if (rowFraction < COLLECTION_WARN_FRACTION && byteFraction < COLLECTION_WARN_FRACTION) return null
  const used = Math.max(rowFraction, byteFraction)
  const percent = Math.min(100, Math.floor(used * 100))
  return `This collection is ${percent}% full (limit ${MAX_COLLECTION_ROWS.toLocaleString('en-US')} rows or 2 MB). A run that does not fit fails and nothing is removed: save the file, then clear the collection.`
}

/** The page's view: nothing for a workflow without memory. */
export function buildMemoryView(doc: WorkflowDocument, memory: MemorySnapshot): MemoryView {
  const values = rememberedInputs(doc).map((input) => {
    const stored = memory.values[input.name]
    const usable = stored !== undefined && stored.type === input.type
    return { name: input.name, type: input.type, stored: usable, next: usable ? stored.value : (input.defaultValue ?? '') }
  })
  const collections = growingCollections(doc).map(({ stepId, file }) => {
    const held = memory.collections.find((entry) => entry.stepId === stepId)
    const rows = held?.rows ?? 0
    return {
      stepId,
      file,
      rows,
      summary: held === undefined || rows === 0 ? 'Empty. The next successful run starts it.' : `${rows} row${rows === 1 ? '' : 's'} · changed ${whenLabel(held.updatedAt)}`,
      warning: held === undefined ? null : collectionWarning(rows, held.bytes),
      note: 'Each run writes the whole file again, so changes you make in it are lost.',
      canSave: rows > 0,
      canClear: rows > 0,
    }
  })
  return { values, collections }
}

/** True when the workflow has anything to show on its page. */
export function hasMemoryView(view: MemoryView): boolean {
  return view.values.length > 0 || view.collections.length > 0
}

/** What the user may type for a remembered value (a number input takes a whole number). */
export function validateMemoryValue(type: string, text: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = text.trim()
  if (value === '') return { ok: false, error: 'Type a value.' }
  if (type === 'number' && !/^-?\d+(\.\d+)?$/.test(value)) return { ok: false, error: 'Type a number.' }
  return { ok: true, value }
}

export const MEMORY_BUSY_NOTE = 'A run of this workflow is not finished, so memory cannot be changed now.'
export const CLEARED_NOTE = 'Cleared. The file in Downloads is untouched; the next run will replace that file.'
