/**
 * Two hints the device can give without the AI (add-ai-led-building 4.1):
 * which entries belong to one list, and which are controls of result pages.
 * They make lists visible to a weak model and add no page text: a number and
 * a flag per entry.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { isGeneratedClass } from './similarItems'

/** The kinds of entry that can be one of a list. */
const LISTED_ROLES: ReadonlySet<string> = new Set(['link', 'button', 'heading', 'checkbox', 'radio'])
/** Below this many, two alike controls are not a list worth naming. */
const MIN_GROUP = 3

/** The element's place among lookalikes: tags and lasting classes up to the body, never positions. */
function signatureOf(element: Element, role: string): string {
  const parts: string[] = [role]
  for (let node: Element | null = element; node !== null && node !== node.ownerDocument.body; node = node.parentElement) {
    const classes = [...node.classList].filter((name) => !isGeneratedClass(name)).sort()
    // A class only one of the items has ("active", "first") must not split the list above the element itself.
    parts.push(node === element ? `${node.tagName}.${classes.join('.')}` : node.tagName)
  }
  return parts.join('>')
}

const PAGER_NAME = /^(?:next|previous|prev|older|newer|next page|previous page|järgmine|eelmine|järgmised|edasi|tagasi|›|»|‹|«|→|←)$/i
const NUMBER = /^\d{1,3}$/

function textOf(element: Element): string {
  return (element.getAttribute('aria-label') ?? element.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/** A control of result pages: says next or previous, is one of several page numbers, or sits in a pager. */
export function looksLikePager(element: Element): boolean {
  if (element.getAttribute('rel') === 'next' || element.getAttribute('rel') === 'prev') return true
  if (element.closest('[class*="paginat" i], [class*="pager" i], [aria-label*="paginat" i]') !== null) return true
  const text = textOf(element)
  if (PAGER_NAME.test(text)) return true
  if (!NUMBER.test((element.textContent ?? '').trim())) return false
  for (let node = element.parentElement, level = 0; node !== null && level < 3; node = node.parentElement, level += 1) {
    const numbered = [...node.querySelectorAll('a, button, [role="link"], [role="button"]')].filter((other) => NUMBER.test((other.textContent ?? '').trim()))
    if (numbered.length >= 3) return true
  }
  return false
}

export interface Markable {
  entry: { role: string; group?: { n: number; of: number }; pager?: true }
  element: Element
}

/** Writes the marks into the entries; `pairs` are in document order within their list. */
export function markEntries(pairs: readonly Markable[]): void {
  const lists = new Map<string, Markable[]>()
  for (const pair of pairs) {
    if (!LISTED_ROLES.has(pair.entry.role)) continue
    if ((pair.entry.role === 'link' || pair.entry.role === 'button') && looksLikePager(pair.element)) {
      pair.entry.pager = true
      continue
    }
    const key = signatureOf(pair.element, pair.entry.role)
    const list = lists.get(key)
    if (list === undefined) lists.set(key, [pair])
    else list.push(pair)
  }
  for (const list of lists.values()) {
    if (list.length < MIN_GROUP) continue
    const ordered = [...list].sort((a, b) => (a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    ordered.forEach((pair, index) => {
      pair.entry.group = { n: index + 1, of: ordered.length }
    })
  }
}
