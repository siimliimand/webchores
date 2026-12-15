/**
 * The panel's reads and writes of workflow memory (add-workflow-memory task
 * 5.2). The panel already reads the stores directly (`loadRunHistory`, …), so
 * memory is read and edited the same way; no message crosses to the worker.
 *
 * Every edit is refused while a run of the workflow is unfinished (design
 * decision 3): a run that is active, waiting or queued has read, or is about
 * to read, the value, and a late edit would be overwritten or would make the
 * run's commit wrong. Diagnostic runs only read memory, so they do not block.
 */

import { getStorageDriver } from '../../lib/storage'
import { loadActiveRun, loadRunQueue, loadWaitingRuns } from '../../lib/stores'
import { writeCsv } from '../../host/csv'
import {
  collectionStorageKey,
  loadCollection,
  loadMemoryMap,
  loadWorkflowMemory,
  MEMORY_STORAGE_KEY,
  type WorkflowMemoryEntry,
} from '../../host/memoryStore'
import { MEMORY_BUSY_NOTE, snapshotOf, validateMemoryValue, type MemorySnapshot } from './memory-logic'

export type EditResult = { ok: true } | { ok: false; error: string }

/** What this device holds for the workflow, for the page and the approval screen. */
export async function loadMemorySnapshot(workflowId: string): Promise<MemorySnapshot> {
  const entry = await loadWorkflowMemory(workflowId)
  const collections: Array<{ stepId: string; collection: NonNullable<Awaited<ReturnType<typeof loadCollection>>> }> = []
  for (const stepId of entry.collections) {
    const collection = await loadCollection(workflowId, stepId)
    if (collection !== undefined) collections.push({ stepId, collection })
  }
  return snapshotOf(entry, collections)
}

/** True while a non-diagnostic run of the workflow is active, waiting or queued. */
export async function memoryEditsBlocked(workflowId: string): Promise<boolean> {
  const active = await loadActiveRun()
  const runs = [...(active === null ? [] : [active]), ...(await loadWaitingRuns())]
  const queued = await loadRunQueue()
  const unfinished = [
    ...runs.filter((run) => run.workflowId === workflowId && run.replay !== true && run.selfTest === undefined && run.trial === undefined),
    ...queued.filter((entry) => entry.workflowId === workflowId && entry.replay !== true && entry.selfTest === undefined && entry.trial === undefined),
  ]
  return unfinished.length > 0
}

async function guarded(workflowId: string, edit: () => Promise<EditResult>): Promise<EditResult> {
  if (await memoryEditsBlocked(workflowId)) return { ok: false, error: MEMORY_BUSY_NOTE }
  return edit()
}

async function writeEntry(workflowId: string, mutate: (entry: WorkflowMemoryEntry) => void): Promise<void> {
  const map = await loadMemoryMap()
  const entry = map[workflowId] ?? { values: {}, collections: [] }
  mutate(entry)
  await getStorageDriver().set(MEMORY_STORAGE_KEY, { ...map, [workflowId]: entry })
}

/** The user sets the value the next run reads. */
export function setRememberedValue(workflowId: string, name: string, type: string, text: string, now: Date): Promise<EditResult> {
  return guarded(workflowId, async () => {
    const checked = validateMemoryValue(type, text)
    if (!checked.ok) return checked
    await writeEntry(workflowId, (entry) => {
      entry.values[name] = { value: checked.value, type, setBy: 'user', at: now.toISOString() }
    })
    return { ok: true }
  })
}

/** The user resets the value: the next run starts from the default again. */
export function resetRememberedValue(workflowId: string, name: string): Promise<EditResult> {
  return guarded(workflowId, async () => {
    await writeEntry(workflowId, (entry) => {
      delete entry.values[name]
    })
    return { ok: true }
  })
}

/** The user clears a collection (after confirming). The file in Downloads is not touched. */
export function clearCollection(workflowId: string, stepId: string): Promise<EditResult> {
  return guarded(workflowId, async () => {
    await getStorageDriver().remove(collectionStorageKey(workflowId, stepId))
    await writeEntry(workflowId, (entry) => {
      entry.collections = entry.collections.filter((id) => id !== stepId)
    })
    return { ok: true }
  })
}

/**
 * "Save again": writes the stored rows to the collection's file once more
 * (overwriting it), through the panel's own blob and `chrome.downloads`. Needs
 * the `downloads` permission, which approval asked for.
 */
export async function saveCollectionAgain(
  workflowId: string,
  stepId: string,
  download: (url: string, filename: string) => Promise<void>,
): Promise<EditResult> {
  const collection = await loadCollection(workflowId, stepId)
  if (collection === undefined || collection.rows.length === 0) return { ok: false, error: 'There are no rows to save.' }
  const bytes = writeCsv(collection.columns, collection.rows, collection.separator)
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'text/csv' }))
  try {
    await download(url, collection.file)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: `Could not save "${collection.file}": ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    // Chrome has read the blob by the time `download` resolves with the id.
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}
