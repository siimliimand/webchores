/**
 * A group of similar elements ("the title link of every card", "the View link
 * of every row") and the rule that finds it. The user points at one element
 * and corrects the group by clicking more (included) or fewer (excluded)
 * elements; the rule must fit every click.
 *
 * Candidates, in order of kind (add-point-first-building, design decision 2):
 * 1. the same role and name, or a shared test attribute;
 * 2. the list's structure above the first element: the nearest repeated
 *    ancestor whose siblings hold an element at the same inner path;
 * 3. for two or more included elements: the path to their nearest common
 *    ancestor, a tag's position kept only where all of them share it;
 * 4. candidates 2 and 3 narrowed by one class every included element (or its
 *    ancestor on the path) has — never a class that looks generated.
 *
 * A candidate must find every included and no excluded element. Counting uses
 * the run's own resolver, so `count` is what a run will see. With nothing
 * excluded and one element the answer is the one with the most matches, as
 * before; otherwise the one that changes the shown group least.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { accessibleName, resolveLocatorCandidates } from '@bwa/interpreter'
import { parseLocator } from '@bwa/workflow-schema'
import { paymentButtonName } from './paymentButton'
import { computeLocatorCandidates, cssPath, isGeneratedId } from '../recorder/locators'

export interface SimilarItems {
  /** Answers every item, in any order; a run takes the n-th one on the page. */
  locator: string
  count: number
  /** The items' names, in page order (capped in number and length). */
  names: string[]
  /** The names of the items that are clear payment buttons (links to a web address are none): no step may click them. */
  paymentButtons?: string[]
  /** Every item has a web address of its own, different from the others' and from the open page's. */
  linked?: true
}

/** A found group, with the elements the rule answers on this page (never sent as a message). */
export interface Group extends SimilarItems {
  paymentButtons: string[]
  elements: Element[]
}

export interface GroupQuery {
  /** The picked element first, then the ones the user added. */
  include: readonly Element[]
  exclude?: readonly Element[]
  /** The group shown now: the rule that changes it least wins. */
  previous?: readonly Element[]
  /** Leave out links that lead elsewhere than nearly all others do: for a list the AI names, never one the user points at. */
  skipOdd?: true
}

const MAX_NAMES = 200
const NAME_MAX_LENGTH = 80
const MAX_PAYMENT_NAMES = 5
/** How far up from the element a repeated ancestor is looked for. */
const MAX_LEVELS = 10
const SHARED_ATTRIBUTES = ['data-testid', 'data-test', 'data-cy', 'data-qa']
/** Design risk "very large pages": at most this many candidates and this long per click. */
const MAX_CANDIDATES = 60
const TIME_BUDGET_MS = 200

/** The element's tag, with its position only when its parent has several of that tag. Never an id: ids differ per item. */
function segmentOf(element: Element): string {
  const tag = element.tagName.toLowerCase()
  const alike = [...(element.parentElement?.children ?? [])].filter((sibling) => sibling.tagName === element.tagName)
  return alike.length > 1 ? `${tag}:nth-of-type(${alike.indexOf(element) + 1})` : tag
}

/** A rule as pieces, so that a class can be added to one piece: `above > segments[0] > segments[1] …`. */
interface Path {
  above: string
  segments: string[]
  /** The first included element's node for each segment, to read classes from. */
  nodes: Element[]
}

function pathLocator(path: Path): string {
  return `css=${[path.above, ...path.segments].filter((part) => part !== '').join(' > ')}`
}

function structuralPaths(target: Element): Path[] {
  const paths: Path[] = []
  const inner: string[] = []
  const innerNodes: Element[] = []
  let node: Element = target
  for (let level = 0; level < MAX_LEVELS; level += 1) {
    const parent = node.parentElement
    const tag = node.tagName.toLowerCase()
    if (parent === null || tag === 'body' || tag === 'html') break
    const siblings = [...parent.children].filter((sibling) => sibling.tagName === node.tagName)
    if (siblings.length > 1) {
      const above = parent.tagName.toLowerCase() === 'body' ? 'body' : cssPath(parent)
      if (above !== '') paths.push({ above, segments: [tag, ...inner], nodes: [node, ...innerNodes] })
    }
    inner.unshift(segmentOf(node))
    innerNodes.unshift(node)
    node = parent
  }
  return paths
}

/** The chain from `ancestor` (excluded) down to `element`. */
function chainBelow(ancestor: Element, element: Element): Element[] {
  const chain: Element[] = []
  for (let node: Element | null = element; node !== null && node !== ancestor; node = node.parentElement) chain.unshift(node)
  return chain
}

/** Candidate 3: the path to the nearest common ancestor, positions only where all included elements share one. */
function commonAncestorPaths(include: readonly Element[]): Path[] {
  const first = include[0]
  if (first === undefined || include.length < 2) return []
  let ancestor: Element | null = first.parentElement
  while (ancestor !== null && !include.every((element) => ancestor?.contains(element) === true && element !== ancestor)) ancestor = ancestor.parentElement
  if (ancestor === null) return []
  const chains = include.map((element) => chainBelow(ancestor as Element, element))
  const length = chains[0]?.length ?? 0
  if (length === 0 || chains.some((chain) => chain.length !== length)) return []
  const kept: string[] = []
  const bare: string[] = []
  for (let level = 0; level < length; level += 1) {
    const nodes = chains.map((chain) => chain[level] as Element)
    const tag = (nodes[0] as Element).tagName
    if (nodes.some((node) => node.tagName !== tag)) return []
    const positions = nodes.map(segmentOf)
    kept.push(positions.every((segment) => segment === positions[0]) ? (positions[0] as string) : tag.toLowerCase())
    bare.push(tag.toLowerCase())
  }
  const tagName = ancestor.tagName.toLowerCase()
  const above = tagName === 'body' ? 'body' : cssPath(ancestor)
  if (above === '') return []
  // Two clicks may share a position by chance (the first item of two sections),
  // so the path without positions is tried too; the resolver decides.
  const paths: Path[] = [{ above, segments: kept, nodes: chains[0] as Element[] }]
  if (bare.join('>') !== kept.join('>')) paths.push({ above, segments: bare, nodes: chains[0] as Element[] })
  return paths
}

/** Class names that look made for one build ("css-1x2y3z", "sc-bdnxRM", a hash part) say nothing lasting. */
export function isGeneratedClass(name: string): boolean {
  if (isGeneratedId(name)) return true
  if (/^(css|sc|jsx|emotion|svelte|astro|_?ng)-/i.test(name) && /[0-9]|[a-z][A-Z]/.test(name)) return true
  if (/^_[A-Za-z0-9]{5,}$/.test(name)) return true
  return name.split(/[-_]+/).some((part) => part.length >= 5 && /[0-9]/.test(part) && /[a-z]/i.test(part) && /[a-z][A-Z]|[0-9][a-z]|[a-z][0-9]/.test(part) && (part.match(/[0-9]/g) ?? []).length >= 2)
}

function usableClasses(element: Element): string[] {
  return [...element.classList].filter((name) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) && !isGeneratedClass(name))
}

/** Candidate 4: a path with one class added to one of its segments, the class the included elements share there. */
function narrowedPaths(path: Path, include: readonly Element[]): string[] {
  const locators: string[] = []
  path.nodes.forEach((node, index) => {
    for (const name of usableClasses(node)) {
      const segments = path.segments.map((segment, at) => (at === index ? `${segment}.${name}` : segment))
      locators.push(pathLocator({ ...path, segments }))
    }
  })
  return include.length > 0 ? locators : []
}

function sharedNameLocators(doc: Document, target: Element): string[] {
  return computeLocatorCandidates(doc, target)
    .filter((candidate) => candidate.matches > 1)
    .map((candidate) => candidate.locator)
    .filter((locator) => /^role=[a-z]+\[name=/.test(locator) || SHARED_ATTRIBUTES.some((name) => locator.startsWith(`attr:${name}=`)))
}

function namesOf(doc: Document, elements: readonly Element[]): string[] {
  return elements.slice(0, MAX_NAMES).map((element) => {
    const name = accessibleName(element, doc) || (element.textContent ?? '')
    return name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX_LENGTH)
  })
}

/** Every item is checked, also those past the named ones; a few names are enough to say which. */
function paymentButtonsOf(elements: readonly Element[]): string[] {
  const found: string[] = []
  for (const element of elements) {
    const name = paymentButtonName(element)
    if (name !== null) found.push(name.slice(0, NAME_MAX_LENGTH))
    if (found.length >= MAX_PAYMENT_NAMES) break
  }
  return found
}

function distance(found: readonly Element[], previous: readonly Element[]): number {
  const before = new Set(previous)
  const now = new Set(found)
  let differing = 0
  for (const element of now) if (!before.has(element)) differing += 1
  for (const element of before) if (!now.has(element)) differing += 1
  return differing
}

/**
 * The address an item is opened by: that of the link the element is in (or is), else of the only link inside it.
 * Null when there is no such link or its address is no web address.
 */
export function itemAddress(element: Element): string | null {
  let link = element.closest('a[href]')
  if (link === null) {
    const inside = element.querySelectorAll('a[href]')
    link = inside.length === 1 ? (inside[0] as Element) : null
  }
  // By property, not `instanceof`: a link of a same-origin frame is of the frame's own class.
  const href = (link as HTMLAnchorElement | null)?.href
  return typeof href === 'string' && /^https?:\/\//i.test(href) ? href : null
}

const withoutFragment = (url: string): string => url.split('#')[0] ?? ''

/**
 * True when every element has an item address and the addresses tell the items apart (fragments aside): no two the
 * same and none the open page's. A long list may hold a few entries that break this ("view all", an advertised item
 * shown twice): one odd entry in 20 leading to the open page, one repeated address in 10.
 */
export function allLinked(elements: readonly Element[], pageUrl: string): boolean {
  const addresses: string[] = []
  for (const element of elements) {
    const address = itemAddress(element)
    if (address === null) return false
    addresses.push(withoutFragment(address))
  }
  const own = addresses.filter((address) => address !== withoutFragment(pageUrl))
  if (own.length === 0 || addresses.length - own.length > Math.floor(addresses.length / 20)) return false
  return own.length - new Set(own).size <= Math.floor(own.length / 10)
}

/** A list shorter than this is too short to say which of its links is the odd one. */
const MIN_ITEMS_FOR_ODD = 20

/** The first folder of a link to a page inside a folder of this site, as written in the page: "/jobs/". */
function folderOf(element: Element): string | null {
  if (element.tagName !== 'A') return null
  const written = element.getAttribute('href') ?? ''
  const link = element as HTMLAnchorElement
  if (link.origin !== element.ownerDocument.location.origin) return null
  const start = written.startsWith(link.origin) ? link.origin : ''
  const folder = /^\/[A-Za-z0-9._~%-]+\/(?=[^?#])/.exec(written.slice(start.length))?.[0]
  return folder === undefined ? null : `${start}${folder}`
}

/**
 * The same list without its odd entries (an advert, "view all"): when 19 links in 20 or more lead into one folder of
 * the site and the rest elsewhere, the rule asks for that folder. Null when no such folder stands out, when an entry
 * the user chose is outside it, or when the narrower rule would not find exactly those links.
 */
function withoutOddLinks(doc: Document, locator: string, elements: readonly Element[], include: readonly Element[]): { locator: string; elements: Element[] } | null {
  if (elements.length < MIN_ITEMS_FOR_ODD || !locator.startsWith('css=')) return null
  const folders = elements.map(folderOf)
  const counts = new Map<string, number>()
  for (const folder of folders) if (folder !== null) counts.set(folder, (counts.get(folder) ?? 0) + 1)
  const [folder, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ['', 0]
  if (count === elements.length || elements.length - count > Math.floor(elements.length / 20)) return null
  const kept = elements.filter((_, index) => folders[index] === folder)
  if (!include.every((element) => kept.includes(element))) return null
  const narrower = `${locator}[href^="${folder}"]`
  if (parseLocator(narrower) === null) return null
  const found = resolveLocatorCandidates(narrower, doc)
  return found.length === kept.length && kept.every((element) => found.includes(element)) ? { locator: narrower, elements: found } : null
}

/**
 * The group the included elements belong to, or null when no rule fits all
 * of them (and none of the excluded). One included element and nothing
 * excluded is "is this one of several?": at least two elements are needed.
 */
export function findGroup(doc: Document, query: GroupQuery, now: () => number = () => Date.now()): Group | null {
  const include = query.include
  const exclude = query.exclude ?? []
  const first = include[0]
  if (first === undefined) return null
  const single = include.length === 1 && exclude.length === 0
  const started = now()

  const candidates: string[] = []
  const add = (locator: string): void => {
    if (!candidates.includes(locator)) candidates.push(locator)
  }
  // Shared names first: on a tie they outlive a change of the page's layout.
  for (const locator of sharedNameLocators(doc, first)) add(locator)
  const paths = structuralPaths(first)
  for (const path of paths) add(pathLocator(path))
  const common = commonAncestorPaths(include)
  for (const path of common) add(pathLocator(path))
  if (!single) {
    for (const path of [...paths, ...common]) for (const locator of narrowedPaths(path, include)) add(locator)
  }

  let best: { locator: string; elements: Element[]; distance: number } | null = null
  for (const locator of candidates.slice(0, MAX_CANDIDATES)) {
    if (best !== null && now() - started > TIME_BUDGET_MS) break
    if (parseLocator(locator) === null) continue
    const elements = resolveLocatorCandidates(locator, doc)
    if (single ? elements.length < 2 : elements.length < 1) continue
    if (!include.every((element) => elements.includes(element)) || exclude.some((element) => elements.includes(element))) continue
    const away = query.previous !== undefined ? distance(elements, query.previous) : -elements.length
    if (best === null || away < best.distance) best = { locator, elements, distance: away }
  }
  if (best === null) return null
  const narrowed = query.skipOdd === true ? withoutOddLinks(doc, best.locator, best.elements, include) : null
  if (narrowed !== null) best = { ...best, ...narrowed }
  return { locator: best.locator, count: best.elements.length, names: namesOf(doc, best.elements), paymentButtons: paymentButtonsOf(best.elements), elements: best.elements }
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
    const list = item !== undefined ? findGroup(doc, { include: [item] }) : null
    if (list !== null) return { locator: list.locator, count: list.count, names: list.names }
  }
  return null
}
