/**
 * The caption an element sits under, and the other captions of the page with
 * their values (add-point-first-building design decisions 4 and 5). Captions
 * are found by the function the resolver uses for `beside=`, so what the
 * panel names is what a run finds. Everything here stays on the device.
 */

/// <reference lib="dom" />

import { findCaptionPairs, isElementVisible } from '@bwa/interpreter'

const VALUE_MAX_LENGTH = 80
/** Captions shorter than this are too common in words to tell anything. */
export const CAPTION_MIN_LENGTH = 3

function clean(text: string | null | undefined, max: number): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/** The text without any spaces: blocks side by side have none between them in `textContent`. */
const bare = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, '')

/** The heading of the column a table cell is in, or null. */
function columnHeading(element: Element): string | null {
  const cell = element.closest('td, th')
  const table = cell?.closest('table')
  const row = cell?.parentElement
  if (cell === null || cell === undefined || table === null || table === undefined || row === null || row === undefined) return null
  const index = [...row.children].indexOf(cell)
  if (cell.tagName.toLowerCase() === 'th') return null
  const headRow = table.querySelector('thead tr') ?? [...table.rows].find((candidate) => [...candidate.children].every((child) => child.tagName.toLowerCase() === 'th'))
  const heading = headRow?.children[index]
  const text = clean(heading?.textContent, 60)
  return text === '' ? null : text
}

export function captionsAround(doc: Document, element: Element): { own?: { caption: string; value: string }; others: Array<{ caption: string; value: string }> } {
  const pairs = findCaptionPairs(doc)
  // A cell of a table is named by its column heading, not by the cell beside it.
  const heading = columnHeading(element)
  if (heading !== null) {
    return { own: { caption: heading, value: clean(element.closest('td')?.textContent, VALUE_MAX_LENGTH) }, others: pairs.filter((pair) => pair.captionText.length >= CAPTION_MIN_LENGTH && !pair.caption.closest('td')).map((pair) => ({ caption: pair.captionText, value: clean(pair.value.textContent, VALUE_MAX_LENGTH) })) }
  }
  // The pair that is closest to the element: the element itself, else the smallest value or caption holding it
  // (a heading over a whole list is also a "caption" of everything below it, but it is no name for one value).
  const holding = pairs.filter((pair) => pair.caption === element || pair.value === element || pair.value.contains(element) || pair.caption.contains(element))
  const size = (pair: (typeof pairs)[number]): number => (pair.value === element || pair.caption === element ? 0 : pair.value.contains(element) ? (pair.value.textContent ?? '').length : (pair.caption.textContent ?? '').length)
  const own = [...holding].sort((a, b) => size(a) - size(b))[0]
  const others = pairs
    .filter((pair) => pair !== own && pair.captionText.length >= CAPTION_MIN_LENGTH)
    .map((pair) => ({ caption: pair.captionText, value: clean(pair.value.textContent, VALUE_MAX_LENGTH) }))
  return own !== undefined ? { own: { caption: own.captionText, value: clean(own.value.textContent, VALUE_MAX_LENGTH) }, others } : { others }
}

/**
 * The caption that finds this value again on another item, or null: the
 * element is the caption's whole value, and no other field has that caption.
 * Only a clear field counts (a list term, a table heading, or a wrapper with
 * just the two): a badge above a title is not the name of that title.
 */
export function captionOfValue(doc: Document, element: Element): string | null {
  const text = clean(element.textContent, Infinity)
  const pairs = findCaptionPairs(doc)
  const own =
    pairs.find((pair) => pair.value === element || (pair.value.contains(element) && clean(pair.value.textContent, Infinity) === text)) ??
    // The whole field was picked, caption and value together: nothing else is in it, so the caption names it too.
    pairs.find((pair) => element.contains(pair.caption) && element.contains(pair.value) && bare(element.textContent) === bare(pair.captionText) + bare(pair.value.textContent))
  if (own === undefined || text === '' || element.closest('h1, h2, h3, h4, h5, h6') !== null) return null
  const wrapper = own.caption.parentElement
  const isField = /^(DT|TH)$/.test(own.caption.tagName) || (wrapper !== null && wrapper === own.value.parentElement && [...wrapper.children].filter((child) => clean(child.textContent, 1) !== '').length === 2)
  if (!isField) return null
  const name = own.captionText.toLowerCase()
  return pairs.filter((pair) => pair.captionText.toLowerCase() === name).length === 1 ? own.captionText : null
}

/**
 * True when the element says exactly what the page's only main heading says: the title of an item. Its words are
 * another item's on the next page and its place may differ, but "the main heading" holds for all of them.
 */
export function isMainHeading(doc: ParentNode, element: Element): boolean {
  const headings = [...doc.querySelectorAll('h1')].filter((heading) => isElementVisible(heading))
  const text = clean(element.textContent, Infinity)
  return headings.length === 1 && text !== '' && clean(headings[0]?.textContent, Infinity) === text
}

/**
 * Which caption do the user's words name that is not the picked element's own?
 * Asked only when the words contain, as whole words, exactly one other caption
 * and not the picked element's own (design decision 5). Inflected forms are not
 * recognised; the AI is the second check. Pure, so the session and the tests
 * share it.
 */
export function namedOtherCaption(words: string, own: string, others: ReadonlyArray<{ caption: string; value: string }>): { caption: string; value: string } | null {
  const spaced = (text: string): string => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  const said = spaced(words)
  const named = (caption: string): boolean => caption.trim().length >= CAPTION_MIN_LENGTH && said.includes(spaced(caption))
  if (named(own)) return null
  const hits = others.filter((other) => named(other.caption))
  // A caption that is part of a longer named one ("Töö" in "Töö tüüp") is the same mention.
  const longest = hits.filter((hit) => !hits.some((other) => other !== hit && spaced(other.caption).includes(spaced(hit.caption))))
  return longest.length === 1 ? (longest[0] as { caption: string; value: string }) : null
}

/** Longest text that counts as what a field says; longer text is a description. */
export const FIELD_TEXT_MAX = 60
const MAX_FIELDS = 80

export interface PageFields {
  fields: Array<{ caption: string; value: string }>
  /** Fields with a longer text: which of the asked words are in it. The text itself is not here. */
  long: Array<{ caption: string; words: string[] }>
}

/** One entry per caption; a caption that stands at two different texts is left out. */
function byCaption(found: ReadonlyArray<{ caption: string; value: string }>): Array<{ caption: string; value: string }> {
  const out = new Map<string, { caption: string; value: string } | null>()
  for (const field of found) {
    const key = field.caption.toLowerCase()
    const seen = out.get(key)
    if (seen === undefined) out.set(key, field)
    else if (seen !== null && seen.value !== field.value) out.set(key, null)
  }
  return [...out.values()].filter((field) => field !== null).slice(0, MAX_FIELDS)
}

/**
 * The page's fields by caption: the short texts (add-ai-led-building design decision 12), and for the longer ones
 * only which of `words` they hold. The same function finds them as a run does. Form fields are left out.
 * A word counts anywhere in the text: tag lists are often written without anything between the tags.
 */
export function pageFields(doc: ParentNode, words: readonly string[] = []): PageFields {
  const short: Array<{ caption: string; value: string }> = []
  const long: Array<{ caption: string; value: string }> = []
  for (const pair of findCaptionPairs(doc)) {
    if (pair.value.matches('input, select, textarea') || pair.value.querySelector('input, select, textarea') !== null) continue
    const value = clean(pair.value.textContent, Infinity)
    if (pair.captionText.length < CAPTION_MIN_LENGTH || value === '') continue
    ;(value.length > FIELD_TEXT_MAX ? long : short).push({ caption: pair.captionText, value })
  }
  const holds = (text: string, word: string): boolean => {
    const wanted = clean(word, Infinity).toLowerCase()
    return wanted !== '' && text.toLowerCase().includes(wanted)
  }
  return {
    fields: byCaption(short),
    long: byCaption(long).map(({ caption, value }) => ({ caption, words: words.filter((word) => holds(value, word)) })),
  }
}
