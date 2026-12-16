/**
 * The device's workflow memory (add-workflow-memory task 3.1, design
 * decisions 5–8): remembered input values and collected rows — data on THIS
 * device only. It never goes to the backend, into a backup or export, into a
 * run record, a log or the outbox.
 *
 * STORAGE (decision 7): one key (`workflowMemory`) holds every workflow's
 * remembered values and the ids of its collecting steps; each collection has
 * its own key (`collection:<workflowId>:<stepId>`), so a commit rewrites only
 * the collections of its own workflow. All of it lives in
 * `chrome.storage.local`, because a commit must share ONE write with the
 * run's `succeeded` record (IndexedDB cannot).
 *
 * WRITES (decision 6): the interpreter only collects pending rows on the run
 * state. At the end of a successful run the runner MERGES them with the stored
 * collection (`mergeCollection`, pure), writes the file, and then commits the
 * merged collection, the next input values and the `succeeded` record in one
 * `setMany`. A collection that does not fit is a failure that removes nothing.
 */

import type { CollectedRows } from '@bwa/interpreter'
import { getStorageDriver } from '../lib/storage'
import { googleWaitingKey, type WaitingRows } from '../google/waiting'
import { googleFileKey } from '../google/choice'

/** Storage key holding every workflow's remembered values (not the rows). */
export const MEMORY_STORAGE_KEY = 'workflowMemory'

/** Limits per collection (design decision 7), checked before anything is written. */
export const MAX_COLLECTION_ROWS = 10_000
export const MAX_COLLECTION_BYTES = 2 * 1024 * 1024

/** The panel warns from this share of either limit. */
export const COLLECTION_WARN_FRACTION = 0.9

export function collectionStorageKey(workflowId: string, stepId: string): string {
  return `collection:${workflowId}:${stepId}`
}

/** One remembered input's stored value. */
export interface StoredValue {
  value: string
  /** The input type it was stored under; a changed type starts the memory again (decision 8). */
  type: string
  /** Who set it: a successful run, or the user in the panel. */
  setBy: 'run' | 'user'
  /** ISO moment it last changed. */
  at: string
}

export interface WorkflowMemoryEntry {
  values: Record<string, StoredValue>
  /** Ids of the steps that have a stored collection (so deletion can find the keys). */
  collections: string[]
  /** Ids of the steps that sent rows to a Google file (their waiting rows and chosen file go with the workflow). */
  googleSteps?: string[]
}

export type WorkflowMemoryMap = Record<string, WorkflowMemoryEntry>

/** One collection: its columns and the rows, aligned to them. */
export interface StoredCollection {
  columns: string[]
  rows: string[][]
  /** The file the rows were last written to (Downloads-relative). */
  file: string
  separator: 'comma' | 'semicolon'
  /** ISO moment the rows last changed. */
  updatedAt: string
}

/* ------------------------------------------------------------------ */
/* Merge                                                                */
/* ------------------------------------------------------------------ */

export type MergeResult =
  | { ok: true; collection: StoredCollection; added: number; skipped: number }
  | { ok: false; code: 'COLLECTION_FULL'; rows: number; bytes: number; reason: 'rows' | 'bytes' }

/** The size of a collection's rows as stored (UTF-8 bytes of their JSON). */
export function collectionBytes(rows: readonly string[][]): number {
  return new TextEncoder().encode(JSON.stringify(rows)).length
}

/**
 * Adds a run's pending rows after the stored ones (design decision 4 and the
 * `workflow-memory` spec): new columns come last and older rows get empty
 * cells there; a row whose key values match a row already there, or an
 * earlier row of the same run, is skipped. When the result would pass a limit
 * the merge FAILS and the caller keeps the stored collection as it was — no
 * row is ever removed or cut.
 */
export function mergeCollection(existing: StoredCollection | undefined, pending: CollectedRows, atIso: string): MergeResult {
  const columns = [...(existing?.columns ?? [])]
  for (const column of pending.columns) if (!columns.includes(column)) columns.push(column)
  const width = columns.length

  const rows: string[][] = (existing?.rows ?? []).map((row) => (row.length === width ? row : [...row, ...Array<string>(width - row.length).fill('')]))

  const keyIndexes = (pending.key ?? []).map((name) => columns.indexOf(name)).filter((index) => index >= 0)
  const keyOf = (row: readonly string[]): string => JSON.stringify(keyIndexes.map((index) => row[index] ?? ''))
  const seen = new Set<string>()
  if (keyIndexes.length > 0) for (const row of rows) seen.add(keyOf(row))

  let added = 0
  let skipped = 0
  for (const record of pending.rows) {
    const row = columns.map((column) => record[column] ?? '')
    if (keyIndexes.length > 0) {
      const key = keyOf(row)
      if (seen.has(key)) {
        skipped += 1
        continue
      }
      seen.add(key)
    }
    rows.push(row)
    added += 1
  }

  if (rows.length > MAX_COLLECTION_ROWS) {
    return { ok: false, code: 'COLLECTION_FULL', rows: rows.length, bytes: collectionBytes(rows), reason: 'rows' }
  }
  const bytes = collectionBytes(rows)
  if (bytes > MAX_COLLECTION_BYTES) {
    return { ok: false, code: 'COLLECTION_FULL', rows: rows.length, bytes, reason: 'bytes' }
  }
  return {
    ok: true,
    collection: { columns, rows, file: pending.file, separator: pending.separator, updatedAt: atIso },
    added,
    skipped,
  }
}

export interface CollectionUsage {
  rows: number
  bytes: number
  /** Share of the row limit used, 0..1+. */
  rowsFraction: number
  bytesFraction: number
  /** True from 90% of either limit: the panel warns. */
  nearLimit: boolean
}

export function collectionUsage(collection: Pick<StoredCollection, 'rows'>): CollectionUsage {
  const rows = collection.rows.length
  const bytes = collectionBytes(collection.rows)
  const rowsFraction = rows / MAX_COLLECTION_ROWS
  const bytesFraction = bytes / MAX_COLLECTION_BYTES
  return { rows, bytes, rowsFraction, bytesFraction, nearLimit: rowsFraction >= COLLECTION_WARN_FRACTION || bytesFraction >= COLLECTION_WARN_FRACTION }
}

/** The stored collection as the CSV writer takes it: records keyed by column. */
export function collectionRecords(collection: StoredCollection): Record<string, string>[] {
  return collection.rows.map((row) => Object.fromEntries(collection.columns.map((column, index) => [column, row[index] ?? ''])))
}

/* ------------------------------------------------------------------ */
/* Reading                                                              */
/* ------------------------------------------------------------------ */

export async function loadMemoryMap(): Promise<WorkflowMemoryMap> {
  return (await getStorageDriver().get<WorkflowMemoryMap>(MEMORY_STORAGE_KEY)) ?? {}
}

export async function loadWorkflowMemory(workflowId: string): Promise<WorkflowMemoryEntry> {
  return (await loadMemoryMap())[workflowId] ?? { values: {}, collections: [] }
}

export async function loadCollection(workflowId: string, stepId: string): Promise<StoredCollection | undefined> {
  return getStorageDriver().get<StoredCollection>(collectionStorageKey(workflowId, stepId))
}

/**
 * The stored values `resolveInputs` takes (override, then stored, then
 * default): only inputs that are remembered NOW and whose stored type still
 * matches (decision 8: a changed type starts again from the default).
 */
export async function storedInputValues(
  workflowId: string,
  inputs: Record<string, { type: string; remember?: unknown }>,
): Promise<Record<string, string>> {
  const { values } = await loadWorkflowMemory(workflowId)
  const out: Record<string, string> = {}
  for (const [name, input] of Object.entries(inputs)) {
    const stored = values[name]
    if (input.remember !== undefined && stored !== undefined && stored.type === input.type) out[name] = stored.value
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Writing (inside the caller's store lock)                             */
/* ------------------------------------------------------------------ */

/** What a successful run commits, prepared before the single write. */
export interface MemoryCommit {
  workflowId: string
  /** Next values of the remembered inputs (name → value and its type). */
  values: Record<string, { value: string; type: string }>
  /** The merged collections to store, by step id. */
  collections: Array<{ stepId: string; collection: StoredCollection }>
  /** Rows that wait to be added to a Google file, by step id (the whole record, batches included). */
  googleWaiting?: Array<{ stepId: string; waiting: WaitingRows }>
  /** The commit moment (ISO) — the terminal record's recordedAt. */
  at: string
}

/**
 * The storage entries a commit adds to the terminal record's `setMany`. The
 * map is read by the caller under its lock; the returned object holds the
 * `workflowMemory` entry and one key per collection.
 */
export function memoryWriteSet(map: WorkflowMemoryMap, commit: MemoryCommit): Record<string, unknown> {
  const entry: WorkflowMemoryEntry = map[commit.workflowId] ?? { values: {}, collections: [] }
  const values = { ...entry.values }
  for (const [name, next] of Object.entries(commit.values)) {
    values[name] = { value: next.value, type: next.type, setBy: 'run', at: commit.at }
  }
  const collections = [...entry.collections]
  const writes: Record<string, unknown> = {}
  for (const { stepId, collection } of commit.collections) {
    if (!collections.includes(stepId)) collections.push(stepId)
    writes[collectionStorageKey(commit.workflowId, stepId)] = collection
  }
  const googleSteps = [...(entry.googleSteps ?? [])]
  for (const { stepId, waiting } of commit.googleWaiting ?? []) {
    if (!googleSteps.includes(stepId)) googleSteps.push(stepId)
    writes[googleWaitingKey(commit.workflowId, stepId)] = waiting
  }
  writes[MEMORY_STORAGE_KEY] = { ...map, [commit.workflowId]: { values, collections, ...(googleSteps.length > 0 ? { googleSteps } : {}) } }
  return writes
}

/**
 * Removes everything a workflow remembered (the workflow's deletion): its
 * values and every collection key. Files already saved in Downloads stay.
 */
export async function clearWorkflowMemory(workflowId: string): Promise<void> {
  const driver = getStorageDriver()
  const map = await loadMemoryMap()
  const entry = map[workflowId]
  if (entry === undefined) return
  for (const stepId of entry.collections) await driver.remove(collectionStorageKey(workflowId, stepId))
  for (const stepId of entry.googleSteps ?? []) {
    await driver.remove(googleWaitingKey(workflowId, stepId))
    await driver.remove(googleFileKey(workflowId, stepId))
  }
  delete map[workflowId]
  await driver.set(MEMORY_STORAGE_KEY, map)
}
