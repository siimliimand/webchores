/**
 * Every locator candidate class for a capture target, in ranked order
 * (task 2.3) plus the `within` scope proposal for ambiguous candidates
 * (task 2.3a, design decisions 3 and 3a).
 *
 * MATCHING SEMANTICS: the recorded candidates are only worth storing if
 * `matches` counts what the RUNNER's resolver (`packages/interpreter/src/locators.ts`)
 * will see at replay. That module exports `resolveLocator` (first match
 * only — no count), so this module REUSES its exported building blocks
 * (`deepQueryAll`, `isElementVisible`, `accessibleName`) and MIRRORS the
 * resolver's per-class filtering exactly:
 * - role: `deepQueryAll('*')`, explicit-else-implicit role via `computedRole`
 *   (a1y.ts's mirror of the resolver's `roleOf`/`implicitRole`), accessible
 *   name compared EXACTLY (whitespace-normalized, case-sensitive — the
 *   resolver's actual comparison), visible only.
 * - label: every `label` whose normalized text equals the candidate text,
 *   for/ID control first, then the wrapped control; only visible controls
 *   count (the resolver returns the first visible one).
 * - attr: `[name="value"]` via `deepQueryAll`, visible only.
 * - text: visible elements whose textContent CONTAINS the candidate; the
 *   resolver always returns ONE element (deepest, then least text), so the
 *   honest ambiguity count is the number of FINALISTS between which the
 *   resolver's tie-break cannot distinguish (same maximal depth AND same
 *   text length). A plain "contains" count would flag every ancestor.
 * - css: the selector via `deepQueryAll`, visible only.
 * - pos: `elementFromPoint(x, y)` hitting the target (or a descendant —
 *   the resolver returns whatever the point hits, and a descendant click
 *   bubbles to the target); exactly one element by construction.
 *
 * Known, documented limitation (mirrors the resolver, not a deviation):
 * `deepQueryAll` pierces OPEN shadow roots for element iteration, but
 * `accessibleName`'s labelledby/label lookups query the frame DOCUMENT, so
 * names that live inside a shadow tree resolve to '' for capture and for
 * replay alike — aria-label/own-text names still work. Candidate counts
 * tell the truth about exactly that behaviour.
 *
 * `pos` candidates are emitted with the viewport coordinates observed at
 * capture time (viewport-relative, like the resolver's
 * `elementFromPoint`); where layout is unavailable (jsdom, no
 * `elementFromPoint`) the candidate stays with an honest matches: 0.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { accessibleName, deepQueryAll, isElementVisible } from '@bwa/interpreter'
import { computedRole, composedAncestors, composedParentElement } from './a11y'

/** One locator candidate: the string, how many elements it matches NOW, and the scope proposal when ambiguous. */
export interface LocatorCandidate {
  locator: string
  matches: number
  within?: string
}

export interface ComputeLocatorOptions {
  /**
   * Positional check override (viewport coordinates). Defaults to the
   * document's own `elementFromPoint`, which jsdom lacks.
   */
  elementFromPoint?(x: number, y: number): Element | null
}

/** The recursion guard for `within` proposals of `within` scopes. */
const WITHIN_MAX_DEPTH = 2
/** Text candidates are emitted at most this long (still a substring → still matches). */
const TEXT_CANDIDATE_MAX_LENGTH = 200
/** CSS paths climb at most this many levels before stopping. */
const CSS_PATH_MAX_HOPS = 12
/** Attributes considered for `attr:` candidates, in emission order. */
const ATTR_ORDER = ['id', 'name', 'data-testid', 'data-test', 'data-cy', 'data-qa', 'href', 'src', 'placeholder', 'title'] as const

/** Collapses whitespace and trims — how the resolver compares names and label text. */
function norm(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/** Mirrors the resolver's `unquote`: strips one pair of wrapping double quotes. */
function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1)
  return value
}

/** Mirrors the resolver's selector-value escaping (CSS.escape when available). */
function cssEscape(value: string): string {
  const css = (globalThis as { CSS?: { escape?: (v: string) => string } }).CSS
  if (typeof css?.escape === 'function') return css.escape(value)
  return value.replace(/["\\]/g, '\\$&')
}

/** First `label` control target via for/ID (the resolver's `byId` semantics). */
function byId(doc: Document, id: string): Element | undefined {
  return deepQueryAll(doc, `[id="${cssEscape(id)}"]`)[0]
}

/** Composed-tree depth — the resolver's text tie-break metric. */
function composedDepth(el: Element): number {
  let depth = 0
  for (let node: Element | null = el; node !== null; node = composedParentElement(node)) depth++
  return depth
}

function elementFromPointOf(doc: Document, opts: ComputeLocatorOptions): ((x: number, y: number) => Element | null) | null {
  if (opts.elementFromPoint !== undefined) return opts.elementFromPoint
  const fn = doc.elementFromPoint?.bind(doc)
  return typeof fn === 'function' ? fn : null
}

/* ------------------------------------------------------------------ */
/* Per-class match counters (mirrors of the resolver's filters)        */
/* ------------------------------------------------------------------ */

/** Mirrors `resolveRole`: counts every visible element with the role (and name, when given). */
function countRoleMatches(doc: Document, role: string, name: string | null): number {
  let count = 0
  for (const el of deepQueryAll(doc, '*')) {
    if (computedRole(el) !== role) continue
    if (name !== null && accessibleName(el, doc) !== name) continue
    if (!isElementVisible(el)) continue
    count++
  }
  return count
}

/** Mirrors `resolveLabel`: counts the DISTINCT visible controls the candidate could resolve to. */
function countLabelMatches(doc: Document, labelText: string): number {
  const wanted = norm(unquote(labelText))
  const controls = new Set<Element>()
  for (const label of deepQueryAll(doc, 'label')) {
    if (norm(label.textContent) !== wanted) continue
    const forId = label.getAttribute('for')
    if (forId !== null && forId !== '') {
      const control = byId(doc, forId)
      if (control !== undefined && isElementVisible(control)) controls.add(control)
    }
    const wrapped = label.querySelector('input, select, textarea')
    if (wrapped !== null && isElementVisible(wrapped)) controls.add(wrapped)
  }
  return controls.size
}

/** Mirrors `resolveAttr`: counts visible `[name="value"]` hits. */
function countAttrMatches(doc: Document, name: string, value: string): number {
  const selector = `[${name}="${cssEscape(value)}"]`
  let count = 0
  for (const el of deepQueryAll(doc, selector)) {
    if (isElementVisible(el)) count++
  }
  return count
}

/**
 * Mirrors `resolveText`'s DECISION SPACE: deepest matches only, ties broken
 * by least text; the count is the number of elements the tie-break cannot
 * distinguish (the resolver picks the first of them in document order).
 */
function countTextMatches(doc: Document, wanted: string): number {
  let bestDepth = -1
  let bestLength = Number.POSITIVE_INFINITY
  let finalists = 0
  for (const el of deepQueryAll(doc, '*')) {
    const text = el.textContent ?? ''
    if (!text.includes(wanted)) continue
    if (!isElementVisible(el)) continue
    const depth = composedDepth(el)
    if (depth > bestDepth) {
      bestDepth = depth
      bestLength = text.length
      finalists = 1
      continue
    }
    if (depth === bestDepth) {
      if (text.length < bestLength) {
        bestLength = text.length
        finalists = 1
      } else if (text.length === bestLength) {
        finalists++
      }
    }
  }
  return finalists
}

/** Mirrors `resolveCss`: counts visible selector hits (invalid selector matches nothing). */
function countCssMatches(doc: Document, selector: string): number {
  try {
    let count = 0
    for (const el of deepQueryAll(doc, selector)) {
      if (isElementVisible(el)) count++
    }
    return count
  } catch {
    return 0
  }
}

/** Mirrors `resolvePos`: 1 when the point hits the target (or a descendant), else 0. */
function countPosMatches(doc: Document, x: number, y: number, target: Element, opts: ComputeLocatorOptions): number {
  const fromPoint = elementFromPointOf(doc, opts)
  if (fromPoint === null) return 0
  let hit: Element | null
  try {
    hit = fromPoint(x, y)
  } catch {
    return 0
  }
  if (hit === null) return 0
  return hit === target || target.contains(hit) ? 1 : 0
}

/* ------------------------------------------------------------------ */
/* Candidate construction                                              */
/* ------------------------------------------------------------------ */

/** The role candidate: `role=<role>` or `role=<role>[name=<accessible name>]`. */
function roleCandidate(doc: Document, target: Element): LocatorCandidate | null {
  const role = computedRole(target)
  if (role === null || !/^[a-z]+$/.test(role)) return null // non-lowercase explicit tokens cannot round-trip the resolver's pattern
  const name = norm(accessibleName(target, doc))
  // The bracket value may not contain `]` (the resolver's pattern stops there).
  const namePart = name !== '' && !name.includes(']') ? `[name=${name}]` : ''
  const locator = `role=${role}${namePart}`
  const bracket = /\[name=([^\]]*)\]$/.exec(locator)
  const wantedName = bracket !== null ? norm(unquote(bracket[1] ?? '')) : null
  return { locator, matches: countRoleMatches(doc, role, wantedName) }
}

/** The label candidates, one per label associated with the target. */
function labelCandidates(doc: Document, target: Element): LocatorCandidate[] {
  const candidates: LocatorCandidate[] = []
  const seen = new Set<string>()
  const labels: Element[] = []
  const id = target.getAttribute('id')
  if (id !== null && id !== '') labels.push(...deepQueryAll(doc, `label[for="${cssEscape(id)}"]`))
  for (const ancestor of composedAncestors(target)) {
    if (ancestor.tagName.toLowerCase() === 'label') {
      labels.push(ancestor)
      break
    }
  }
  for (const label of labels) {
    const text = norm(label.textContent)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    const locator = `label=${text}`
    candidates.push({ locator, matches: countLabelMatches(doc, locator.slice('label='.length)) })
  }
  return candidates
}

/** The attr candidates: identifying/test/aria attributes the target actually carries. */
function attrCandidates(doc: Document, target: Element): LocatorCandidate[] {
  const names = target
    .getAttributeNames()
    .filter((name) => ATTR_ORDER.includes(name as (typeof ATTR_ORDER)[number]) || name.startsWith('aria-') || name.startsWith('data-'))
  const rank = (name: string): number => {
    const index = ATTR_ORDER.indexOf(name as (typeof ATTR_ORDER)[number])
    if (index >= 0) return index
    return name.startsWith('aria-') ? 100 : 200
  }
  const ordered = names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  const candidates: LocatorCandidate[] = []
  for (const name of ordered) {
    const value = target.getAttribute(name)
    if (value === null || value === '' || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) continue
    // An identifying value the site makes anew on each load finds nothing the next time.
    if ((name === 'id' || name === 'name' || name.startsWith('data-')) && isGeneratedId(value)) continue
    const locator = `attr:${name}=${value}`
    // The resolver unquotes the value; a value that itself starts AND ends
    // with `"` round-trips to something else — the count below says so honestly.
    const effective = unquote(locator.slice(`attr:${name}=`.length))
    candidates.push({ locator, matches: countAttrMatches(doc, name, effective) })
  }
  return candidates
}

/** The text candidate: the target's own (trimmed, capped) text. */
function textCandidate(doc: Document, target: Element): LocatorCandidate | null {
  const own = (target.textContent ?? '').trim()
  if (own === '') return null
  const wanted = own.length > TEXT_CANDIDATE_MAX_LENGTH ? own.slice(0, TEXT_CANDIDATE_MAX_LENGTH) : own
  return { locator: `text=${wanted}`, matches: countTextMatches(doc, wanted) }
}

/**
 * An id the site makes anew on every page load (`jobs_list_6b223fdd36ae1`,
 * React's `:r1a:`): a path anchored at it finds nothing the next time. Told
 * by a part that is a long hex run with both letters and digits; a plain
 * number is usually a record's own, lasting id.
 */
export function isGeneratedId(id: string): boolean {
  if (/:r[0-9a-z]+:/.test(id)) return true
  return id.split(/[^A-Za-z0-9]+/).some((part) => /^[0-9a-f]{8,}$/i.test(part) && /\d/.test(part) && /[a-f]/i.test(part))
}

/**
 * The css candidate: a structural path. Climbs until a lasting id or the
 * root; `nth-of-type` disambiguates same-tag siblings. A shadow-internal
 * target yields a path RELATIVE TO ITS TREE (plain querySelectorAll cannot
 * cross shadow boundaries, so such a path matches within the shadow tree
 * wherever the pattern applies — the count tells the truth).
 */
export function cssPath(target: Element): string {
  const parts: string[] = []
  let node: Element | null = target
  let hops = 0
  while (node !== null && hops < CSS_PATH_MAX_HOPS) {
    const tag = node.tagName.toLowerCase()
    if (tag === 'html' || tag === 'body') break
    const id = node.getAttribute('id')
    if (id !== null && id !== '' && !isGeneratedId(id)) {
      parts.unshift(/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) ? `#${id}` : `[id="${cssEscape(id)}"]`)
      break
    }
    const parent: Element | null = node.parentElement
    if (parent === null) break
    let index = 1
    let sameTag = 0
    for (const sibling of parent.children) {
      if (sibling.tagName === node.tagName) {
        sameTag++
        if (sibling === node) index = sameTag
      }
    }
    // A unique tag among its siblings needs no positional qualifier.
    parts.unshift(sameTag === 1 ? tag : `${tag}:nth-of-type(${index})`)
    node = parent
    hops++
  }
  return parts.join(' > ')
}

function cssCandidate(doc: Document, target: Element): LocatorCandidate {
  const selector = cssPath(target)
  return { locator: `css=${selector}`, matches: selector === '' ? 0 : countCssMatches(doc, selector) }
}

function posCandidate(doc: Document, target: Element, opts: ComputeLocatorOptions): LocatorCandidate {
  const rect = target.getBoundingClientRect()
  const x = Math.max(0, Math.round(rect.left + rect.width / 2))
  const y = Math.max(0, Math.round(rect.top + rect.height / 2))
  return { locator: `pos=${x},${y}`, matches: countPosMatches(doc, x, y, target, opts) }
}

/* ------------------------------------------------------------------ */
/* The `within` scope proposal (task 2.3a)                             */
/* ------------------------------------------------------------------ */

/**
 * The closest row/list-item ancestor: `tr`, `li`, or `[role=row]`;
 * otherwise the nearest ancestor carrying a DISTINGUISHING attribute (its
 * id/data-testid/name locator matches exactly one element). Nearest-first
 * composed walk, so it works for shadow-internal targets too.
 */
function findScopeAncestor(doc: Document, target: Element): Element | null {
  for (const ancestor of composedAncestors(target)) {
    const tag = ancestor.tagName.toLowerCase()
    if (tag === 'tr' || tag === 'li') return ancestor
    if ((ancestor.getAttribute('role') ?? '').trim().toLowerCase() === 'row') return ancestor
  }
  for (const ancestor of composedAncestors(target)) {
    for (const name of ['id', 'data-testid', 'name'] as const) {
      const value = ancestor.getAttribute(name)
      if (value === null || value === '') continue
      if (countAttrMatches(doc, name, value) === 1) return ancestor
    }
  }
  return null
}

/**
 * The scoped locator string for `target`'s scope ancestor: the first of the
 * ancestor's own candidates that matches EXACTLY one element (most
 * specific), else the first that matches at all, else the css path. Null
 * when the target has no usable scope.
 */
function withinProposal(doc: Document, target: Element, depth: number, opts: ComputeLocatorOptions): string | null {
  if (depth > WITHIN_MAX_DEPTH) return null
  const scope = findScopeAncestor(doc, target)
  if (scope === null) return null
  const scopeCandidates = computeCandidates(doc, scope, opts, depth + 1)
  const unique = scopeCandidates.find((candidate) => candidate.matches === 1)
  if (unique !== undefined) return unique.locator
  const any = scopeCandidates.find((candidate) => candidate.matches > 0)
  return any !== undefined ? any.locator : `css=${cssPath(scope)}`
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

function computeCandidates(doc: Document, target: Element, opts: ComputeLocatorOptions, withinDepth: number): LocatorCandidate[] {
  const candidates: LocatorCandidate[] = []
  const role = roleCandidate(doc, target)
  if (role !== null) candidates.push(role)
  candidates.push(...labelCandidates(doc, target))
  candidates.push(...attrCandidates(doc, target))
  const text = textCandidate(doc, target)
  if (text !== null) candidates.push(text)
  candidates.push(cssCandidate(doc, target))
  candidates.push(posCandidate(doc, target, opts))

  const ambiguous = candidates.filter((candidate) => candidate.matches > 1)
  if (ambiguous.length > 0) {
    const within = withinProposal(doc, target, withinDepth, opts)
    if (within !== null) {
      for (const candidate of ambiguous) candidate.within = within
    }
  }
  return candidates
}

/**
 * Computes EVERY locator candidate class for `target` in ranked order
 * (role, label, attr, text, css, pos — the schema's LOCATOR_RANKS), each
 * with the number of elements it matches under the runner resolver's
 * semantics. Candidates matching more than one element carry a `within`
 * scope proposal (task 2.3a).
 */
export function computeLocatorCandidates(doc: Document, target: Element, opts: ComputeLocatorOptions = {}): LocatorCandidate[] {
  return computeCandidates(doc, target, opts, 0)
}
