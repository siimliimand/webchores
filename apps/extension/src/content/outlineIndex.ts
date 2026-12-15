/**
 * The id → element map for one built outline (add-guided-builder task 2.2).
 *
 * The outline (`outline.ts`) never carries selectors — the model answers
 * with an entry id, and THIS module is the seam back to the DOM:
 *
 * - `resolve(id)` returns the still-connected element (unknown or stale id
 *   → null), so a live session whose DOM changed since the build cannot
 *   hand a detached node to the locator walk.
 * - `entryFor(element)` is the reverse lookup the pick mode needs (the
 *   user points at an element, the session tells the model which outline
 *   id it is).
 * - `locatorCandidatesFor(index, id, doc)` resolves the id and calls the
 *   recorder's `computeLocatorCandidates` — the exact candidate machinery
 *   a recording uses — so a guided session's steps produce the same
 *   candidates and the per-step uniqueness check (design decision 3)
 *   judges them identically.
 *
 * Direct element refs are fine here: an index lives for ONE outline inside
 * a live session — it is never persisted and never sent (that is the
 * outline's job, and it carries ids only).
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { computeLocatorCandidates, type ComputeLocatorOptions, type LocatorCandidate } from '../recorder/locators'
import type { OutlineEntry } from './outline'

/** An entry paired with the element it was built from, in outline (id) order. */
export interface OutlinePair {
  entry: OutlineEntry
  element: Element
}

export interface OutlineIndex {
  /** The element for an entry id — null for an unknown id or one whose element left the DOM. */
  resolve(id: string): Element | null
  /** The outline entry an element was built from — null for elements not in the outline. */
  entryFor(element: Element): OutlineEntry | null
  /** All pairs in outline order, truncation included (the "more"/"region" source). */
  pairs(): readonly OutlinePair[]
  /** Adds an element the outline did not list (a picked one) under `entry.id`. */
  register(entry: OutlineEntry, element: Element): void
}

/**
 * Indexes `pairs` (as `buildOutline` collected them: unique ids, one pair
 * per element). The element side is held directly; `resolve` re-checks
 * `isConnected` per call because the page can change between the build and
 * the model's answer.
 */
export function createOutlineIndex(pairs: readonly OutlinePair[]): OutlineIndex {
  const byId = new Map<string, OutlinePair>()
  const byElement = new WeakMap<Element, OutlinePair>()
  const all: OutlinePair[] = [...pairs]
  for (const pair of pairs) {
    byId.set(pair.entry.id, pair)
    byElement.set(pair.element, pair)
  }
  return {
    resolve(id: string): Element | null {
      const pair = byId.get(id)
      if (pair === undefined) return null
      if (!pair.element.isConnected) return null // stale: the element was removed since the build
      return pair.element
    },
    entryFor(element: Element): OutlineEntry | null {
      return byElement.get(element)?.entry ?? null
    },
    pairs: () => all,
    register(entry: OutlineEntry, element: Element): void {
      const pair = { entry, element }
      all.push(pair)
      byId.set(entry.id, pair)
      byElement.set(element, pair)
    },
  }
}

/**
 * Resolves `id` and returns the recorder's ranked locator candidates for
 * the element — the seam the builder session uses instead of selectors.
 * Null when the id is unknown or stale (no candidates exist to return;
 * `computeLocatorCandidates` itself always yields at least the css/pos
 * classes for a live element). `doc` is the fallback scope; an element
 * inside a same-origin frame is counted against its OWN document, so match
 * counts stay honest for frame-internal targets.
 */
export function locatorCandidatesFor(index: OutlineIndex, id: string, doc: Document, opts: ComputeLocatorOptions = {}): LocatorCandidate[] | null {
  const element = index.resolve(id)
  if (element === null) return null
  const scope = element.ownerDocument ?? doc
  return computeLocatorCandidates(scope, element, opts)
}
