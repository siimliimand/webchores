/**
 * The device's seen-items store (add-watch-workflows task 3.1, design
 * decisions 1–4): per-workflow SHA-256 keys, the saved item copy and the
 * compare fingerprint — page content on THIS device only.
 *
 * WRITES (decision 2 — compute, don't write, then commit atomically): the
 * interpreter's compare executor only READS this store (through the
 * `SeenItemsPort` below). The host commits the run state's `watchCommit`
 * (new keys + saved copy + fingerprint) IN THE SAME `chrome.storage.local`
 * write as the `succeeded` terminal record — `appendRunRecord` takes the
 * commit and lands both keys in one `driver.setMany` call. A failed,
 * stopped or crashed run therefore leaves the store untouched (the next
 * check re-reports the same items — no lost alert) and a run committed
 * after the fact cannot re-report them (no duplicate).
 *
 * SIZE (decision 3): at most {@link MAX_WATCH_KEYS} keys per workflow. The
 * store ACCUMULATES keys across checks (an item that leaves the page and
 * returns stays seen — it never re-reports as new). On overflow, keys NOT
 * present in the latest saved copy (i.e. items no longer on the page) are
 * evicted oldest first; a key whose item is still on the page is NEVER
 * evicted, so it cannot come back as "new".
 *
 * PANEL (task 3.4): the entry carries the small extras the side panel's
 * Watch row renders — the baseline moment, the last committed check and the
 * latest check's new items. Device-side only; the server never sees them.
 */

import type { SeenItemCopy, SeenItemsPort, SeenItemsSnapshot, WatchCompareResult } from '@bwa/interpreter'
import { getStorageDriver } from '../lib/storage'

/** Storage keys in chrome.storage.local — mirrors lib/stores.ts's registry. */
export const WATCH_STORAGE_KEY = 'watchItems'

/** The per-workflow key cap (design decision 3; ≈320 KB of 64-char hex at worst). */
export const MAX_WATCH_KEYS = 5_000

/** The side panel shows at most this many of the latest check's new items. */
export const LATEST_NEW_ITEMS_LIMIT = 20

/** One workflow's seen-items entry (design decision 3 + the panel's fields). */
export interface WatchStoreEntry {
  /**
   * The compare fingerprint this store was committed under
   * (`compareFingerprint` — decision 4). null = no baseline yet: the next
   * successful check saves one and reports nothing.
   */
  fingerprint: string | null
  /**
   * The seen keys (SHA-256 hex), OLDEST FIRST — the eviction order. The
   * store accumulates across checks; the latest check's keys are always
   * present (design decision 3: a present item is never evicted).
   */
  keys: string[]
  /** The saved copy of the latest committed check's items (device-only text). */
  savedCopy: SeenItemCopy[]
  /** When the current fingerprint's baseline was saved (ISO). Undefined while no baseline exists. */
  baselineAt?: string
  /** The last successful check that committed (ISO). */
  lastCheckAt?: string
  /** The latest check WITH additions: its new items (texts), for the panel row. */
  latestNewItems?: SeenItemCopy[]
  /** When those new items were found (ISO). */
  latestNewAt?: string
}

/** workflowId → entry. */
export type WatchStoreMap = Record<string, WatchStoreEntry>

export async function loadWatchStore(): Promise<WatchStoreMap> {
  return (await getStorageDriver().get<WatchStoreMap>(WATCH_STORAGE_KEY)) ?? {}
}

/** One workflow's entry; the empty shape (no baseline, nothing seen) when absent. */
export async function loadWatchEntry(workflowId: string): Promise<WatchStoreEntry> {
  const entry = (await loadWatchStore())[workflowId]
  return entry ?? { fingerprint: null, keys: [], savedCopy: [] }
}

/**
 * The pure commit step (design decisions 2–4): the current entry + the run
 * state's watch commit + the commit moment → the entry to store. Called
 * under the terminal record's store lock, so the merged entry lands in the
 * SAME write as the `succeeded` history record.
 *
 * - fingerprint/keys/savedCopy come from the commit (the fingerprint match
 *   was already decided engine-side; a baseline commit REPLACES everything).
 * - the key union accumulates (see the module docs), then the cap evicts
 *   not-present keys oldest first; present keys survive even past the cap.
 * - a baseline resets the panel fields (a new compared thing starts a new
 *   watch); a plain check refreshes `lastCheckAt` and — when it found
 *   additions — the `latestNew*` pair (a quiet check keeps the last list).
 */
export function mergeWatchCommit(previous: WatchStoreEntry | undefined, commit: WatchCompareResult, atIso: string): WatchStoreEntry {
  const present = new Set(commit.keys)
  // Accumulate: previously seen keys keep their (oldest-first) order; the
  // check's own keys join in page order after them.
  const union = [...(previous?.keys ?? [])]
  for (const key of commit.keys) if (!union.includes(key)) union.push(key)

  // Overflow (decision 3): evict keys NOT present in the latest saved copy,
  // oldest first. A key still on the page is never evicted — the cap yields
  // to it (a page with more than MAX_WATCH_KEYS items keeps them all; the
  // bound assumed lists of at most a few thousand rows).
  let keys = union
  if (keys.length > MAX_WATCH_KEYS) {
    const evictable = keys.filter((key) => !present.has(key))
    const drop = new Set(evictable.slice(0, keys.length - MAX_WATCH_KEYS))
    keys = keys.filter((key) => !drop.has(key))
  }

  const baseline = commit.baseline === true
  const additions = commit.added.length > 0
  return {
    fingerprint: commit.fingerprint,
    keys,
    savedCopy: commit.savedCopy,
    // A baseline check saves the baseline NOW; a plain check keeps the
    // existing baseline moment (the fingerprint is unchanged by definition).
    ...(baseline ? { baselineAt: atIso } : previous?.baselineAt !== undefined ? { baselineAt: previous.baselineAt } : {}),
    lastCheckAt: atIso,
    // New baseline: the previous "latest new items" belong to the old watch —
    // cleared. A check with additions records them (capped); a quiet check
    // keeps the last list so the row does not blank out.
    ...(baseline ? {} : additions ? { latestNewItems: commit.added.slice(0, LATEST_NEW_ITEMS_LIMIT), latestNewAt: atIso } : previous?.latestNewItems !== undefined ? { latestNewItems: previous.latestNewItems, latestNewAt: previous.latestNewAt } : {}),
  }
}

/**
 * The commit input `appendRunRecord` takes: the raw commit + the moment —
 * the store entry is merged INSIDE the terminal record's lock so both keys
 * share the one write.
 */
export interface WatchCommitInput {
  workflowId: string
  commit: WatchCompareResult
  /** The commit moment (ISO) — the terminal record's recordedAt. */
  at: string
}

/**
 * Writes the merged entry for `input` into `store` (mutating the map in
 * place — the caller persists the map in the same write as its own key).
 * Returns true when the map changed.
 */
export function applyWatchCommitToStore(store: WatchStoreMap, input: WatchCommitInput): boolean {
  store[input.workflowId] = mergeWatchCommit(store[input.workflowId], input.commit, input.at)
  return true
}

/** Removes a workflow's entry (the workflow deletion purge — like the other per-workflow stores). */
export async function clearWatchEntry(workflowId: string): Promise<void> {
  const store = await loadWatchStore()
  if (!(workflowId in store)) return
  delete store[workflowId]
  await getStorageDriver().set(WATCH_STORAGE_KEY, store)
}

/** Test/diagnostic helper: overwrite one workflow's entry wholesale. */
export async function saveWatchEntry(workflowId: string, entry: WatchStoreEntry): Promise<void> {
  const store = await loadWatchStore()
  store[workflowId] = entry
  await getStorageDriver().set(WATCH_STORAGE_KEY, store)
}

/* ------------------------------------------------------------------ */
/* The interpreter's read-only port (task 2.1)                          */
/* ------------------------------------------------------------------ */

/**
 * The `SeenItemsPort` the chrome-backed adapter exposes (the real device
 * store). Strictly read-only through the PORT — the compare executor can
 * load and lookup but has no way to write; the commit is the host's move
 * (design decision 2).
 */
export function storageSeenItems(): SeenItemsPort {
  return {
    async load(workflowId: string): Promise<SeenItemsSnapshot> {
      const entry = await loadWatchEntry(workflowId)
      return { fingerprint: entry.fingerprint, items: entry.savedCopy }
    },
    async lookup(workflowId: string, keys: readonly string[]): Promise<ReadonlySet<string>> {
      const stored = new Set((await loadWatchEntry(workflowId)).keys)
      return new Set(keys.filter((key) => stored.has(key)))
    },
  }
}
