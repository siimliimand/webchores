/**
 * "For each item" (guided builder): from ONE element the AI or the user
 * chose, the locator that answers the same element in every item of its list
 * — the title link of every card, the "View" link of every row.
 *
 * Two ways lead there, and the one that answers more elements wins:
 * - the list's structure: the nearest repeated ancestor (`li`, `tr`, a card)
 *   whose siblings hold an element at the same inner path;
 * - a name every item shares: the same role and name ("View invoice") or the
 *   same test attribute.
 *
 * Counting uses the run's own resolver, so `count` is what a run will see.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { accessibleName, resolveLocatorCandidates } from '@bwa/interpreter'
import { parseLocator } from '@bwa/workflow-schema'
import { computeLocatorCandidates, cssPath } from '../recorder/locators'

export interface SimilarItems {
  /** Answers every item, in any order; a run takes the n-th one on the page. */
  locator: string
  count: number
  /** The items' names, in page order (capped in number and length). */
  names: string[]
}

const MAX_NAMES = 200
const NAME_MAX_LENGTH = 80
/** How far up from the element a repeated ancestor is looked for. */
const MAX_LEVELS = 10
const SHARED_ATTRIBUTES = ['data-testid', 'data-test', 'data-cy', 'data-qa']

/** The element's tag, with its position only when its parent has several of that tag. Never an id: ids differ per item. */
function segmentOf(element: Element): string {
  const tag = element.tagName.toLowerCase()
  const alike = [...(element.parentElement?.children ?? [])].filter((sibling) => sibling.tagName === element.tagName)
  return alike.length > 1 ? `${tag}:nth-of-type(${alike.indexOf(element) + 1})` : tag
}

function structuralLocators(target: Element): string[] {
  const locators: string[] = []
  const inner: string[] = []
  let node: Element = target
  for (let level = 0; level < MAX_LEVELS; level += 1) {
    const parent = node.parentElement
    const tag = node.tagName.toLowerCase()
    if (parent === null || tag === 'body' || tag === 'html') break
    const siblings = [...parent.children].filter((sibling) => sibling.tagName === node.tagName)
    if (siblings.length > 1) {
      const above = parent.tagName.toLowerCase() === 'body' ? 'body' : cssPath(parent)
      if (above !== '') locators.push(`css=${[above, tag, ...inner].join(' > ')}`)
    }
    inner.unshift(segmentOf(node))
    node = parent
  }
  return locators
}

function sharedNameLocators(doc: Document, target: Element): string[] {
  return computeLocatorCandidates(doc, target)
    .filter((candidate) => candidate.matches > 1)
    .map((candidate) => candidate.locator)
    .filter((locator) => /^role=[a-z]+\[name=/.test(locator) || SHARED_ATTRIBUTES.some((name) => locator.startsWith(`attr:${name}=`)))
}

/** The items like `target`, or null when it is not one of several. */
export function findSimilarItems(doc: Document, target: Element): SimilarItems | null {
  let best: { locator: string; elements: Element[] } | null = null
  // Shared names first: on a tie they outlive a change of the page's layout.
  for (const locator of [...sharedNameLocators(doc, target), ...structuralLocators(target)]) {
    if (parseLocator(locator) === null) continue
    const elements = resolveLocatorCandidates(locator, doc)
    if (elements.length < 2 || !elements.includes(target)) continue
    if (best === null || elements.length > best.elements.length) best = { locator, elements }
  }
  if (best === null) return null
  const names = best.elements.slice(0, MAX_NAMES).map((element) => {
    const name = accessibleName(element, doc) || (element.textContent ?? '')
    return name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX_LENGTH)
  })
  return { locator: best.locator, count: best.elements.length, names }
}

/**
 * The list one known item stands in, for a list whose own locator stopped
 * answering (an id the site makes anew on every load). Only what names that
 * very item counts — its address, its test attribute, its role and name: a
 * place on the page could lead to another list.
 */
export function findListAgain(doc: Document, itemLocators: readonly string[]): SimilarItems | null {
  const naming = [
    ...itemLocators.filter((locator) => locator.startsWith('attr:')),
    ...itemLocators.filter((locator) => /^role=[a-z]+\[name=/.test(locator)),
  ]
  for (const locator of naming) {
    if (parseLocator(locator) === null) continue
    const elements = resolveLocatorCandidates(locator, doc)
    const item = elements.length === 1 ? elements[0] : undefined
    const list = item !== undefined ? findSimilarItems(doc, item) : null
    if (list !== null) return list
  }
  return null
}
