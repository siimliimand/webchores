/**
 * add-watch-workflows task 3.1 unit tests: the seen-items store's pure
 * merge rules (design decisions 2–4) — no storage, no machine.
 */

import { describe, expect, test } from 'vitest'
import type { WatchCompareResult } from '@bwa/interpreter'
import { applyWatchCommitToStore, LATEST_NEW_ITEMS_LIMIT, MAX_WATCH_KEYS, mergeWatchCommit, type WatchStoreMap } from './watchStore'

const NOW = '2026-12-10T08:00:00.000Z'
const FP = 'fingerprint-1'

function commit(overrides: Partial<WatchCompareResult> = {}): WatchCompareResult {
  return {
    fingerprint: FP,
    baseline: false,
    added: [],
    removed: [],
    keys: ['k1', 'k2'],
    savedCopy: [
      { text: 'item one' },
      { text: 'item two' },
    ],
    ...overrides,
  }
}

describe('mergeWatchCommit (task 3.1)', () => {
  test('a baseline commit records the new fingerprint and the baseline moment; old keys stay until eviction', () => {
    const previous = { fingerprint: 'old-fp', keys: ['old1'], savedCopy: [{ text: 'old' }], latestNewItems: [{ text: 'old new' }], latestNewAt: '2026-12-09T00:00:00.000Z' }
    const merged = mergeWatchCommit(previous, commit({ baseline: true, keys: ['k1', 'k2'] }), NOW)
    expect(merged.fingerprint).toBe(FP)
    // The old keys ACCUMULATE on purpose: a report-mode-only change keeps an
    // unchanged item "seen" (no re-report), and keys hashed under a changed
    // key scheme are inert (they can never match) and evict oldest-first
    // under cap pressure — they are not present in the new saved copy.
    expect(merged.keys).toEqual(['old1', 'k1', 'k2'])
    expect(merged.savedCopy.map((item) => item.text)).toEqual(['item one', 'item two'])
    expect(merged.baselineAt).toBe(NOW)
    // A new baseline clears the previous "latest new items" (they belonged
    // to the old watch).
    expect(merged.latestNewItems).toBeUndefined()
    expect(merged.lastCheckAt).toBe(NOW)
  })

  test('a check with additions records the latest new items (capped); a quiet check keeps them', () => {
    const added = Array.from({ length: LATEST_NEW_ITEMS_LIMIT + 5 }, (_, index) => ({ text: `new ${index + 1}` }))
    const merged = mergeWatchCommit(undefined, commit({ added }), NOW)
    expect(merged.latestNewItems).toHaveLength(LATEST_NEW_ITEMS_LIMIT)
    expect(merged.latestNewAt).toBe(NOW)

    // A later quiet check keeps the list (the row must not blank out).
    const quiet = mergeWatchCommit(merged, commit({ added: [], keys: ['k1', 'k2'] }), '2026-12-11T08:00:00.000Z')
    expect(quiet.latestNewItems).toEqual(merged.latestNewItems)
    expect(quiet.latestNewAt).toBe(NOW)
    expect(quiet.lastCheckAt).toBe('2026-12-11T08:00:00.000Z') // the check time moves
    expect(quiet.baselineAt).toBeUndefined() // no baseline ever committed
  })

  test('keys ACCUMULATE across checks (an item that returns never re-reports)', () => {
    const first = mergeWatchCommit(undefined, commit({ keys: ['k1', 'k2'] }), NOW)
    const second = mergeWatchCommit(first, commit({ keys: ['k2', 'k3'] }), NOW)
    expect(second.keys).toEqual(['k1', 'k2', 'k3']) // oldest first, k1 kept
  })

  test('overflow evicts NOT-present keys oldest first and never a present one', () => {
    const stale = Array.from({ length: MAX_WATCH_KEYS }, (_, index) => `stale-${index}`)
    const previous = { fingerprint: FP, keys: stale, savedCopy: [] }
    // The page has one item (present), the store is full of stale keys.
    const merged = mergeWatchCommit(previous, commit({ keys: ['fresh'] }), NOW)
    expect(merged.keys).toHaveLength(MAX_WATCH_KEYS)
    expect(merged.keys).toContain('fresh')
    expect(merged.keys.some((key) => key.startsWith('stale-0000'))).toBe(false) // the oldest stale went first
    expect(merged.keys.filter((key) => key.startsWith('stale-'))).toHaveLength(MAX_WATCH_KEYS - 1)
  })

  test('present keys survive even when they alone exceed the cap (the cap yields to them)', () => {
    const present = Array.from({ length: MAX_WATCH_KEYS + 10 }, (_, index) => `present-${index}`)
    const merged = mergeWatchCommit(undefined, commit({ keys: present }), NOW)
    expect(merged.keys).toEqual(present) // nothing evicted: every key is present
  })
})

describe('applyWatchCommitToStore (task 3.1)', () => {
  test('writes the merged entry under the workflow id and reports the change', () => {
    const store: WatchStoreMap = { other: { fingerprint: null, keys: [], savedCopy: [] } }
    const changed = applyWatchCommitToStore(store, { workflowId: 'wf', commit: commit(), at: NOW })
    expect(changed).toBe(true)
    expect(store.wf?.fingerprint).toBe(FP)
    expect(store.other).toBeDefined() // other workflows untouched
  })
})
