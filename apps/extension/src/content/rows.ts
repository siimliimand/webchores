/**
 * The row a picked field sits in, and the locators that find the same field in
 * any row (add-point-first-building design decision 6). The row is the highest
 * ancestor of the picked element that holds no second member of the group the
 * element belongs to; the rows are then the group of that ancestor, so rows
 * without the field are in. Everything here stays on the device.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { resolveLocatorCandidates } from '@bwa/interpreter'
import { captionsAround } from './captions'
import { findGroup, isGeneratedClass } from './similarItems'

export type RowFailure =
  /** The element has no look-alikes, so there is no list of rows. */
  | 'no-group'
  /** No ancestor holds the element alone and has look-alikes of its own: the rows cannot be told apart. */
  | 'no-rows'
  /** The element is not inside any of the repeat's rows. */
  | 'not-in-row'
  /** Nothing inside the row finds this element alone. */
  | 'no-field'
  /** What finds the element inside its row finds two elements there (old and new price). */
  | 'several-in-row'

export interface RowFound {
  ok: true
  rows: { locator: string; count: number }
  /** The row's number among the rows, from 1, in page order. */
  position: number
  /** Locators, best first, that find the field alone inside any row. */
  fields: string[]
  /** In how many rows the first of them finds something. */
  presentIn: number
}

const ATTRIBUTES = ['data-testid', 'data-test', 'data-cy', 'data-qa', 'itemprop', 'name']
const MAX_ROWS_CHECKED = 300

const byPage = (a: Element, b: Element): number => (a.compareDocumentPosition(b) & 2 ? 1 : -1)

/** The element's own path below the row, by tag and position among its siblings of that tag. */
function pathBelow(row: Element, element: Element): string {
  const parts: string[] = []
  for (let node: Element | null = element; node !== null && node !== row; node = node.parentElement) {
    const same = node.parentElement === null ? [] : [...node.parentElement.children].filter((sibling) => sibling.tagName === node?.tagName)
    const tag = node.tagName.toLowerCase()
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag)
  }
  return parts.join(' > ')
}

/** Candidate locators for the field, most meaning first; each is checked against the row afterwards. */
function candidatesFor(doc: Document, row: Element, element: Element): string[] {
  const out: string[] = []
  const caption = captionsAround(doc, element).own?.caption
  if (caption !== undefined && caption !== '') out.push(`beside=${caption}`)
  for (const name of ATTRIBUTES) {
    const value = element.getAttribute(name)
    if (value !== null && value !== '' && !/\d{3,}/.test(value)) out.push(`attr:${name}=${value}`)
  }
  const tag = element.tagName.toLowerCase()
  for (const cls of [...element.classList].filter((name) => !isGeneratedClass(name))) {
    out.push(`css=${tag}.${CSS.escape(cls)}`, `css=.${CSS.escape(cls)}`)
  }
  const path = pathBelow(row, element)
  if (path !== '') out.push(`css=${path}`)
  return out
}

/**
 * The row of `element` and the locators for its field. With `rowsLocator` the
 * rows are the repeat's own (a further field of an open repeat); without it
 * the rows are worked out from the element.
 */
export function rowAround(doc: Document, element: Element, rowsLocator?: string): RowFound | { ok: false; reason: RowFailure } {
  let rowElements: Element[]
  let row: Element | undefined
  let rows: { locator: string; count: number }
  if (rowsLocator !== undefined) {
    rowElements = [...resolveLocatorCandidates(rowsLocator, doc)].sort(byPage)
    row = rowElements.find((candidate) => candidate.contains(element))
    if (row === undefined) return { ok: false, reason: 'not-in-row' }
    rows = { locator: rowsLocator, count: rowElements.length }
  } else {
    const group = findGroup(doc, { include: [element] })
    if (group === null || group.count < 2) return { ok: false, reason: 'no-group' }
    const members = group.elements
    let top: Element = element
    for (let parent = element.parentElement; parent !== null && parent !== doc.body && parent !== doc.documentElement; parent = parent.parentElement) {
      if (members.filter((member) => parent !== null && parent.contains(member)).length > 1) break
      top = parent
    }
    if (top === element) return { ok: false, reason: 'no-rows' }
    const found = findGroup(doc, { include: [top] })
    if (found === null || found.count < 2) return { ok: false, reason: 'no-rows' }
    rowElements = [...resolveLocatorCandidates(found.locator, doc)].sort(byPage)
    row = rowElements.find((candidate) => candidate === top)
    if (row === undefined) return { ok: false, reason: 'no-rows' }
    rows = { locator: found.locator, count: rowElements.length }
  }

  let several = false
  const fields: string[] = []
  for (const locator of candidatesFor(doc, row, element)) {
    const inside = resolveLocatorCandidates(locator, row)
    if (inside.length === 1 && (inside[0] === element || inside[0]?.contains(element) === true || element.contains(inside[0] ?? null))) {
      if (!fields.includes(locator)) fields.push(locator)
    } else if (inside.length > 1) several = true
  }
  // A locator that finds the field in one row only names that row (its own title, say), not the field.
  const presence = (locator: string): number => rowElements.slice(0, MAX_ROWS_CHECKED).filter((candidate) => resolveLocatorCandidates(locator, candidate).length === 1).length
  const general = fields.filter((locator) => presence(locator) >= Math.min(2, rows.count))
  if (general.length === 0) return { ok: false, reason: several ? 'several-in-row' : 'no-field' }
  const presentIn = presence(general[0] ?? '')
  return { ok: true, rows, position: rowElements.indexOf(row) + 1, fields: general, presentIn }
}
