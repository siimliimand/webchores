/**
 * The device's memory of the items earlier successful runs did, for loops with
 * `skipKnown`: per workflow, the hashed item identities the engine computes
 * (never a link or a text). Device only.
 *
 * As with the watch store, the engine only READS it (`DoneItemsPort`). The
 * host adds a run's `donePending` in the same storage write as the `succeeded`
 * terminal record (`appendRunRecord`), so a failed, stopped or diagnostic run
 * remembers nothing.
 */

import type { DoneItemsPort } from '@bwa/interpreter'
import { getStorageDriver } from '../lib/storage'

/** Storage key in chrome.storage.local — mirrors lib/stores.ts's registry. */
export const DONE_ITEMS_STORAGE_KEY = 'doneItems'

/** Identities kept per workflow; the oldest go first. */
export const MAX_DONE_ITEMS = 10_000

/** workflowId → identities, oldest first. */
export type DoneItemsMap = Record<string, string[]>

/** What a succeeded run adds. */
export interface DoneItemsCommit {
  workflowId: string
  ids: string[]
}

export async function loadDoneItemsMap(): Promise<DoneItemsMap> {
  return (await getStorageDriver().get<DoneItemsMap>(DONE_ITEMS_STORAGE_KEY)) ?? {}
}

/** Adds the commit to `map` in place; the caller persists it in the same write as its own key. */
export function applyDoneItemsCommit(map: DoneItemsMap, commit: DoneItemsCommit): void {
  const added = new Set(commit.ids)
  const kept = (map[commit.workflowId] ?? []).filter((id) => !added.has(id))
  map[commit.workflowId] = [...kept, ...added].slice(-MAX_DONE_ITEMS)
}

/** The read-only port the chrome-backed adapter exposes. */
export function storageDoneItems(): DoneItemsPort {
  return {
    async load(workflowId: string): Promise<ReadonlySet<string>> {
      return new Set((await loadDoneItemsMap())[workflowId] ?? [])
    },
  }
}
