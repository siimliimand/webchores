/**
 * The DOM-side locator library (task 3.4).
 *
 * This module resolves ONE locator string against a root element. It is the
 * library the REAL page adapter (task 4.7) wraps in `PageSession.read()` and
 * `waitFor()`; the engine itself never imports it (the pure core stays
 * DOM-free — design.md decision 2). It is tested directly in jsdom.
 *
 * Rules this module implements:
 * - Resolution order is the workflow's DECLARED order: the engine tries a
 *   target's locators one by one; this module resolves a single one.
 * - Match COUNTING (harden-run-correctness task 2.1): every locator reports
 *   HOW MANY visible elements it matches (`matchCount`). Zero matches answer
 *   null (the caller falls through to the next locator, as before); more
 *   than one is an AMBIGUITY the ENGINE turns into a step failure for
 *   uniqueness-bound targets (design decision 2) — the engine stays
 *   DOM-free, this module only counts.
 * - `within` scopes (harden-run-correctness task 2.3): `resolveWithin`
 *   resolves the scope to exactly ONE visible container (role + contained
 *   text); the target's locators then resolve against that container as the
 *   root, with the same counting.
 * - Deep queries pierce OPEN shadow roots, for every locator class.
 * - Visibility filter: elements that are hidden (the `hidden` attribute,
 *   `input[type=hidden]`, or `display:none` / `visibility:hidden` on the
 *   element or any composed ancestor) are NOT matched. Existence-style
 *   checks can opt out with `opts.includeHidden` — the adapter decides per
 *   wait which rule applies; the default is "match visible elements only".
 * - Log-safe: `matchedVia` is the locator string from the workflow document,
 *   never page content, so the run log can record it verbatim.
 *
 * Coverage notes (kept pragmatic for v1):
 * - `role=` supports an explicit `role` attribute and an implicit-role table
 *   for the common roles: button, link, textbox, combobox, checkbox, radio,
 *   heading, table, row, cell, columnheader, img, option, list, listitem,
 *   navigation, main, form, dialog. Everything else only matches via an
 *   explicit `role` attribute.
 * - Accessible name, in contractual order: `aria-label`, `aria-labelledby`
 *   (targets' text joined), `alt` on images, `label[for]` association, the
 *   text of a wrapping `label`, the `legend` of a wrapping `fieldset`, and
 *   finally the element's own text. Names compare exactly after whitespace
 *   normalisation (cases are folded).
 * - `pos=x,y` uses `elementFromPoint` semantics on viewport coordinates.
 *   jsdom has no layout, so an implementation can be injected via
 *   `opts.elementFromPoint`; the default delegates to the root's document
 *   and answers null where the API is unavailable.
 * - `text=` counts INDEPENDENT matches: an element whose (composed)
 *   descendant also contains the text is the same textual hit one level up,
 *   not a second candidate — otherwise every text= locator would be
 *   ambiguous with its own ancestors. The resolved element keeps the
 *   documented "deepest, ties least text" choice among the independents.
 * - `role=` resolves through the implicit-role table below; table parts are
 *   covered (`tr` → row, `td` → cell, `th` → columnheader) so a `within`
 *   scope can name "the row that contains …".
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { parseItemLocator, parseLocator } from '@bwa/workflow-schema'

export interface LocatorOptions {
  /** Match hidden elements too (existence-style checks). Default false. */
  includeHidden?: boolean
  /**
   * Positional resolution override (viewport coordinates). Defaults to
   * `root.ownerDocument.elementFromPoint`, which jsdom lacks.
   */
  elementFromPoint?(x: number, y: number): Element | null
}

export interface LocatorMatch {
  element: Element
  /** Log-safe: the locator string that matched (from the workflow document). */
  matchedVia: string
  /**
   * How many VISIBLE elements this locator matches (harden-run-correctness
   * task 2.1). 1 for a unique match; more than one is the ambiguity the
   * ENGINE reports for uniqueness-bound targets (design decision 2) —
   * this module only counts, it never picks among the candidates beyond
   * the documented first/most-specific choice.
   */
  matchCount: number
}

/** The `target.within` scope of the schema package (structural subset). */
export interface WithinScope {
  role: string
  containsText: string
}

/**
 * A target inside the current item of a list (add-point-first-building 6.3):
 * the container is the `position`-th element (from 1, in page order) of the
 * list the first of `items` that answers at all. The engine builds it from
 * the loop's own list locators and its current item number; the adapter and
 * the page never see the loop.
 */
export interface ItemScope {
  items: string[]
  position: number
}

/** What crosses the adapter boundary as a target's container scope. */
export type ScopeWire = WithinScope | ItemScope

export function isItemScope(scope: ScopeWire): scope is ItemScope {
  return 'items' in scope
}

/**
 * The `within` scope outcome (task 2.3): exactly one visible container with
 * the given role whose text contains the (engine-interpolated) text — or
 * the count that made the step fail (zero → `not-found`, several →
 * `ambiguous`).
 */
export type WithinResolution =
  | { ok: true; container: Element }
  | { ok: false; kind: 'not-found'; count: 0 }
  | { ok: false; kind: 'ambiguous'; count: number }

const ROLE_PATTERN = /^role=([a-z]+)(?:\[name=([^\]]*)\])?$/
const LABEL_PATTERN = /^label=(.+)$/s
const BESIDE_PATTERN = /^beside=(.+)$/s
const ATTR_PATTERN = /^attr:([A-Za-z_][A-Za-z0-9_-]*)=(.+)$/s
const TEXT_PATTERN = /^text=(.+)$/s
const CSS_PATTERN = /^css=(.+)$/s
const POS_PATTERN = /^pos=(\d+),(\d+)$/

/** Collapses whitespace and trims — how accessible names and label text compare. */
function norm(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1)
  return value
}

/** Escapes a value for use inside a quoted CSS attribute selector. */
function cssEscape(value: string): string {
  const css = (globalThis as { CSS?: { escape?: (v: string) => string } }).CSS
  if (typeof css?.escape === 'function') return css.escape(value)
  return value.replace(/["\\]/g, '\\$&')
}

/**
 * Depth-first query that pierces OPEN shadow roots: every element with a
 * `shadowRoot` is descended into. Document order within each tree.
 */
export function deepQueryAll(root: ParentNode, selector: string): Element[] {
  const out: Element[] = []
  const visit = (node: ParentNode): void => {
    out.push(...node.querySelectorAll(selector))
    for (const el of node.querySelectorAll('*')) {
      const shadow = (el as HTMLElement).shadowRoot
      if (shadow !== null) visit(shadow)
    }
  }
  visit(root)
  return out
}

/**
 * The parent in the composed tree: crosses from a shadow-root child up to
 * its host, so visibility checks see host-level hiding.
 */
function composedParent(node: Element): Element | null {
  const parent = node.parentElement
  if (parent !== null) return parent
  const pn = node.parentNode
  if (pn !== null && 'host' in pn) return (pn as ShadowRoot).host
  return null
}

/**
 * True when the element is hidden: the `hidden` attribute, a hidden input,
 * or `display:none` / `visibility:hidden` on the element or any composed
 * ancestor (jsdom does not cascade computed styles, hence the walk).
 */
export function isElementVisible(el: Element, opts: LocatorOptions = {}): boolean {
  if (opts.includeHidden === true) return true
  let node: Element | null = el
  while (node !== null) {
    if (node.hasAttribute('hidden')) return false
    if (node instanceof HTMLInputElement && node.type.toLowerCase() === 'hidden') return false
    const view = node.ownerDocument.defaultView
    if (view !== null) {
      try {
        const style = view.getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden') return false
      } catch {
        // A view without style resolution: treat as visible (the check is
        // best-effort; the real adapter decides its own rules).
      }
    }
    node = composedParent(node)
  }
  return true
}

/** First element with the given `id`, searching open shadow roots too. */
function byId(root: ParentNode, id: string): Element | undefined {
  return deepQueryAll(root, `[id="${cssEscape(id)}"]`)[0]
}

/**
 * The implicit ARIA role for the common elements (documented coverage; the
 * full mapping is out of v1 scope). Returns null when the element has no
 * implicit role in this table.
 */
function implicitRole(el: Element): string | null {
  const tag = el.tagName.toLowerCase()
  switch (tag) {
    case 'button':
      return 'button'
    case 'a':
    case 'area':
      return el.hasAttribute('href') ? 'link' : null
    case 'select':
      return 'combobox'
    case 'textarea':
      return 'textbox'
    case 'input': {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'hidden') return null
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button'
      return 'textbox'
    }
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading'
    case 'table':
      return 'table'
    case 'img':
      return 'img'
    case 'option':
      return 'option'
    case 'ul':
    case 'ol':
      return 'list'
    case 'li':
      return 'listitem'
    case 'tr':
      return 'row'
    case 'td':
      return 'cell'
    case 'th':
      return 'columnheader'
    case 'nav':
      return 'navigation'
    case 'main':
      return 'main'
    case 'form':
      return 'form'
    case 'dialog':
      return 'dialog'
    default:
      return null
  }
}

/**
 * The explicit role attribute's first token, or the implicit role — the
 * element's COMPUTED role in this library's documented table (add-repair-flow
 * task 1.1: exported under the `computedRole` name so the real page adapter
 * can fill `ReadResult.matchedRole` from the matched element — the same
 * semantics `apps/extension/src/recorder/a11y.ts` records with, so a
 * recorded role/name and a run-log role/name can never drift). Null when the
 * element carries no role in this table.
 */
export function computedRole(el: Element): string | null {
  const explicit = el.getAttribute('role')
  if (explicit !== null && explicit.trim() !== '') return explicit.trim().split(/\s+/)[0] ?? null
  return implicitRole(el)
}

/**
 * The roles whose accessible name may ride the run log as `matchedName`
 * (add-repair-flow task 1.1's privacy fix — regression 2). The pair travels
 * the step log AND the backend wire (`lib/backend.ts` `toWireLogEntry`), and
 * the step log must never carry page content. An accessible name is short
 * label text for CONTROLS — but a matched table ROW, list item, cell, table
 * or document names as its WHOLE text ("Notice #1Scheduled maintenance"),
 * which IS page content. So the name is logged only for these control-ish
 * roles — exactly what the repair gate compares (role+name of click targets,
 * add-repair-flow task 2.2) — while `matchedRole` stays for ALL elements (a
 * role string alone is not page content). The interpreter and the real page
 * side (`apps/extension/src/content/inpageCore.ts`) and the fake adapter
 * (`fakeAdapter.ts`) share this ONE set so package tests model reality.
 */
export const MATCHED_NAME_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'option',
  'textbox',
  'searchbox',
  'combobox',
  'treeitem',
])

/**
 * The length cap a logged accessible name may ride with (see
 * `MATCHED_NAME_ROLES`): controls have short names; a runaway aria-label
 * must not ride the wire either.
 */
export const MATCHED_NAME_MAX_LENGTH = 120

/**
 * The accessible name, in contractual order (see the module docs). Empty
 * string when the element has no name.
 */
export function accessibleName(el: Element, root: ParentNode): string {
  const ariaLabel = el.getAttribute('aria-label')
  if (ariaLabel !== null && norm(ariaLabel) !== '') return norm(ariaLabel)

  const labelledBy = el.getAttribute('aria-labelledby')
  if (labelledBy !== null && labelledBy.trim() !== '') {
    const parts: string[] = []
    for (const id of labelledBy.split(/\s+/)) {
      const target = byId(root, id)
      if (target !== undefined) parts.push(norm(target.textContent))
    }
    const joined = norm(parts.join(' '))
    if (joined !== '') return joined
  }

  if (el.tagName.toLowerCase() === 'img') {
    const alt = el.getAttribute('alt')
    if (alt !== null && norm(alt) !== '') return norm(alt)
  }

  const id = el.getAttribute('id')
  if (id !== null && id !== '') {
    for (const label of deepQueryAll(root, `label[for="${cssEscape(id)}"]`)) {
      const text = norm(label.textContent)
      if (text !== '') return text
    }
  }

  // A wrapping label (walk plain ancestors; labels cannot span a shadow boundary).
  let ancestor: Element | null = el.parentElement
  while (ancestor !== null) {
    if (ancestor.tagName.toLowerCase() === 'label') {
      const text = norm(ancestor.textContent)
      if (text !== '') return text
      break
    }
    ancestor = ancestor.parentElement
  }

  // A fieldset's legend names its controls.
  ancestor = el.parentElement
  while (ancestor !== null) {
    if (ancestor.tagName.toLowerCase() === 'fieldset') {
      const legend = ancestor.querySelector('legend')
      const text = norm(legend?.textContent)
      if (text !== '') return text
      break
    }
    ancestor = ancestor.parentElement
  }

  return norm(el.textContent)
}

function visibleAll(elements: Element[], opts: LocatorOptions): Element[] {
  return elements.filter((el) => isElementVisible(el, opts))
}

/**
 * True when `node` lies inside `ancestor` in the COMPOSED tree (crossing
 * shadow boundaries the same way the depth comparisons do).
 */
function composedContains(ancestor: Element, node: Element): boolean {
  for (let current: Element | null = node; current !== null; current = composedParent(current)) {
    if (current === ancestor) return true
  }
  return false
}

/** The element's depth in the composed tree (shadow boundaries crossed). */
function composedDepth(el: Element): number {
  let depth = 0
  for (let node: Element | null = el; node !== null; node = composedParent(node)) depth++
  return depth
}

function resolveRole(locator: string, root: ParentNode, opts: LocatorOptions): Element[] {
  const match = ROLE_PATTERN.exec(locator)
  if (match === null) return []
  const wanted = match[1] ?? ''
  const wantedName = match[2] !== undefined ? norm(unquote(match[2])) : null
  const out: Element[] = []
  for (const el of deepQueryAll(root, '*')) {
    if (computedRole(el) !== wanted) continue
    if (wantedName !== null && accessibleName(el, root) !== wantedName) continue
    if (!isElementVisible(el, opts)) continue
    out.push(el)
  }
  return out
}

function resolveLabel(locator: string, root: ParentNode, opts: LocatorOptions): Element[] {
  const match = LABEL_PATTERN.exec(locator)
  if (match === null) return []
  const wanted = norm(unquote(match[1] ?? ''))
  const out: Element[] = []
  for (const label of deepQueryAll(root, 'label')) {
    if (norm(label.textContent) !== wanted) continue
    // for/ID association first, then a control wrapped by the label — one
    // control per label either way.
    let resolved: Element | undefined
    const forId = label.getAttribute('for')
    if (forId !== null && forId !== '') {
      const control = byId(root, forId)
      if (control !== undefined && isElementVisible(control, opts)) resolved = control
    }
    if (resolved === undefined) {
      const wrapped = label.querySelector('input, select, textarea')
      if (wrapped !== null && isElementVisible(wrapped, opts)) resolved = wrapped
    }
    if (resolved !== undefined && !out.includes(resolved)) out.push(resolved)
  }
  return out
}

/** A caption and the element that holds its value (`beside=` locators, and the page outline's `caption` entries). */
export interface CaptionPair {
  caption: Element
  /** The caption's whole text, spaces collapsed. */
  captionText: string
  value: Element
}

/** Longest caption that counts; longer text is a sentence, not a caption. */
export const CAPTION_MAX_LENGTH = 60

const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
])
/** Elements that hold fields of their own, never a single value. */
const STRUCTURE_TAGS: ReadonlySet<string> = new Set(['dl', 'ul', 'ol', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'form'])
const NOT_CAPTION_TAGS: ReadonlySet<string> = new Set([
  'html', 'body', 'head', 'title', 'meta', 'link', 'base', 'script', 'style', 'noscript', 'template', 'option', 'select', 'textarea', 'input', 'button', 'label',
])

function nextElementWithText(el: Element, opts: LocatorOptions): Element | null {
  for (let next = el.nextElementSibling; next !== null; next = next.nextElementSibling) {
    if (norm(next.textContent) !== '' && isElementVisible(next, opts)) return next
  }
  return null
}

/** Two bullets of a list of three or more are two entries: the first is no caption of the second. */
function isNextBullet(first: Element, second: Element): boolean {
  if (first.tagName.toLowerCase() !== 'li' || second.tagName.toLowerCase() !== 'li') return false
  return Array.from(first.parentElement?.children ?? []).filter((child) => child.tagName.toLowerCase() === 'li').length >= 3
}

/** The element that holds the value of a caption, or null when the caption has none. */
function valueOfCaption(caption: Element, opts: LocatorOptions): Element | null {
  const tag = caption.tagName.toLowerCase()
  // 1. definition list and table row
  if (tag === 'dt') {
    for (let next = caption.nextElementSibling; next !== null; next = next.nextElementSibling) {
      if (next.tagName.toLowerCase() === 'dd') return norm(next.textContent) !== '' && isElementVisible(next, opts) ? next : null
      if (next.tagName.toLowerCase() === 'dt') return null
    }
    return null
  }
  if (tag === 'th') {
    const cell = caption.nextElementSibling
    return cell !== null && cell.tagName.toLowerCase() === 'td' && norm(cell.textContent) !== '' && isElementVisible(cell, opts)
      ? cell
      : null
  }
  // 2. the next sibling with text
  const sibling = nextElementWithText(caption, opts)
  if (sibling !== null) return isNextBullet(caption, sibling) ? null : sibling
  // 3. the same for the parent, when the caption is all the parent's text
  const parent = caption.parentElement
  if (parent !== null && norm(parent.textContent) === norm(caption.textContent)) {
    const next = nextElementWithText(parent, opts)
    return next !== null && !isNextBullet(parent, next) ? next : null
  }
  return null
}

/** The children that show text: icons and empty boxes are left out. */
function childrenWithText(el: Element): Element[] {
  return Array.from(el.children).filter((child) => !NOT_CAPTION_TAGS.has(child.tagName.toLowerCase()) && norm(child.textContent) !== '')
}

/** A wrapper around one field: a short caption and its value, and no text of its own. */
function isFieldRow(el: Element): boolean {
  const shown = childrenWithText(el)
  if (shown.length !== 2) return false
  const [caption] = shown
  if (caption === undefined || norm(caption.textContent).length > CAPTION_MAX_LENGTH || childrenWithText(caption).length > 1) return false
  return !Array.from(el.childNodes).some((node) => node.nodeType === 3 && norm(node.textContent) !== '')
}

/**
 * A box of fields: two or more field rows inside it. The heading above such a
 * box names the box, not one value. An address of several lines is one row.
 */
function holdsFieldsOfItsOwn(value: Element): boolean {
  let rows = 0
  for (const el of Array.from(value.querySelectorAll('*'))) {
    if (isFieldRow(el)) rows += 1
    if (rows === 2) return true
  }
  return false
}

/**
 * Every visible caption on the page with its value. One function for the
 * resolver and the outline: what the AI is shown is what a run finds.
 */
export function findCaptionPairs(root: ParentNode, opts: LocatorOptions = {}): CaptionPair[] {
  const pairs: CaptionPair[] = []
  // In document order: a value is not also the caption of the next field.
  const values: Element[] = []
  for (const el of deepQueryAll(root, '*')) {
    if (values.some((value) => value === el || value.contains(el))) continue
    if (NOT_CAPTION_TAGS.has(el.tagName.toLowerCase()) || el.closest('head') !== null) continue
    // cheap size check before the whitespace-collapsing one
    const raw = el.textContent ?? ''
    if (raw.length > CAPTION_MAX_LENGTH * 4) continue
    const text = norm(raw)
    if (text === '' || text.length > CAPTION_MAX_LENGTH) continue
    if (Array.from(el.children).some((child) => BLOCK_TAGS.has(child.tagName.toLowerCase()))) continue
    // A whole row ("Price" and "20 EUR") is no caption of the row below it.
    if (isFieldRow(el)) continue
    if (!isElementVisible(el, opts)) continue
    const value = valueOfCaption(el, opts)
    // A list or table of its own fields is not the value of the heading above it: the heading would take
    // every term inside it with it, and "Töö tüüp" would no longer name its value.
    if (value !== null && (STRUCTURE_TAGS.has(value.tagName.toLowerCase()) || holdsFieldsOfItsOwn(value))) continue
    if (value !== null && !value.contains(el) && !el.contains(value)) {
      pairs.push({ caption: el, captionText: text, value })
      values.push(value)
    }
  }
  return pairs
}

function resolveBeside(locator: string, root: ParentNode, opts: LocatorOptions): Element[] {
  const match = BESIDE_PATTERN.exec(locator)
  if (match === null) return []
  const wanted = norm(unquote(match[1] ?? '')).toLowerCase()
  if (wanted === '') return []
  const out: Element[] = []
  for (const pair of findCaptionPairs(root, opts)) {
    if (pair.captionText.toLowerCase() === wanted && !out.includes(pair.value)) out.push(pair.value)
  }
  return out
}

function resolveAttr(locator: string, root: ParentNode, opts: LocatorOptions): Element[] {
  const match = ATTR_PATTERN.exec(locator)
  if (match === null) return []
  const name = match[1] ?? ''
  const value = unquote(match[2] ?? '')
  return visibleAll(deepQueryAll(root, `[${name}="${cssEscape(value)}"]`), opts)
}

function resolveText(locator: string, root: ParentNode, opts: LocatorOptions): Element[] {
  const match = TEXT_PATTERN.exec(locator)
  if (match === null) return []
  const wanted = unquote(match[1] ?? '')
  const matches: Element[] = []
  for (const el of deepQueryAll(root, '*')) {
    const text = el.textContent ?? ''
    if (!text.includes(wanted)) continue
    if (!isElementVisible(el, opts)) continue
    matches.push(el)
  }
  // Independent candidates only: an element containing another match is the
  // same textual hit one level up (see the module docs). The resolved
  // element keeps the documented tie-break — deepest first, ties by least
  // text — which the previous best-match selection also followed.
  const independent = matches.filter(
    (el) => !matches.some((other) => other !== el && composedContains(el, other)),
  )
  return independent.sort((a, b) => {
    const depthDelta = composedDepth(b) - composedDepth(a)
    if (depthDelta !== 0) return depthDelta
    return (a.textContent ?? '').length - (b.textContent ?? '').length
  })
}

function resolveCss(locator: string, root: ParentNode, opts: LocatorOptions): Element[] {
  const match = CSS_PATTERN.exec(locator)
  if (match === null) return []
  const selector = unquote(match[1] ?? '')
  try {
    return visibleAll(deepQueryAll(root, selector), opts)
  } catch {
    return [] // invalid selector matches nothing
  }
}

function defaultElementFromPoint(root: ParentNode): (x: number, y: number) => Element | null {
  return (x: number, y: number): Element | null => {
    const doc = root.nodeType === 9 /* document */ ? (root as Document) : root.ownerDocument
    const fn = doc?.elementFromPoint?.bind(doc)
    if (typeof fn !== 'function') return null
    try {
      return fn(x, y)
    } catch {
      return null // jsdom: not implemented
    }
  }
}

function resolvePos(locator: string, root: ParentNode, opts: LocatorOptions): Element[] {
  const match = POS_PATTERN.exec(locator)
  if (match === null) return []
  const x = Number(match[1])
  const y = Number(match[2])
  const fromPoint = opts.elementFromPoint ?? defaultElementFromPoint(root)
  const el = fromPoint(x, y)
  if (el === null || !isElementVisible(el, opts)) return []
  return [el]
}

/**
 * EVERY visible element one locator answers, in resolution order
 * (add-watch-workflows: the real adapter's `readRows` needs the whole row
 * list, not just the first candidate). Same per-kind resolution and
 * visibility filtering `resolveLocator` applies — a null here is the empty
 * array there.
 */
export function resolveLocatorCandidates(locator: string, root: ParentNode, opts: LocatorOptions = {}): Element[] {
  // One item of a list: the n-th visible answer of the list's own locator,
  // in page order (text= answers come most specific first, not in order).
  const item = parseItemLocator(locator)
  if (item !== null) {
    const all = resolveLocatorCandidates(item.list, root, opts)
    const ordered = [...all].sort((a, b) => (a.compareDocumentPosition(b) & 2 /* b comes before a */ ? 1 : -1))
    const one = ordered[Number(item.position) - 1]
    return one === undefined ? [] : [one]
  }
  const parsed = parseLocator(locator)
  if (parsed === null) return []
  switch (parsed.kind) {
    case 'role':
      return resolveRole(locator, root, opts)
    case 'label':
      return resolveLabel(locator, root, opts)
    case 'beside':
      return resolveBeside(locator, root, opts)
    case 'attr':
      return resolveAttr(locator, root, opts)
    case 'text':
      return resolveText(locator, root, opts)
    case 'css':
      return resolveCss(locator, root, opts)
    case 'pos':
      return resolvePos(locator, root, opts)
  }
}

/**
 * Resolves ONE locator against `root`. Returns null when the locator's
 * syntax is unknown or nothing visible matches; a match carries the count
 * of visible candidates (`matchCount`) so the caller can tell 0 / 1 / N
 * apart (task 2.1). The caller (the engine, via the adapter) tries a
 * target's locators in their declared order and enforces the uniqueness
 * policy — this module stays policy-free.
 */
export function resolveLocator(locator: string, root: ParentNode, opts: LocatorOptions = {}): LocatorMatch | null {
  const candidates = resolveLocatorCandidates(locator, root, opts)
  const element = candidates[0]
  if (element === undefined) return null
  return { element, matchedVia: locator, matchCount: candidates.length }
}

/**
 * Resolves a `target.within` scope (task 2.3): the ONE visible element with
 * the given role whose text contains the (already engine-interpolated)
 * `containsText`. Zero candidates answer `not-found`, several answer
 * `ambiguous` with the count — both end the step (the engine names the
 * scope in the report). The caller then resolves the target's locators
 * against `container` as the root, with the same uniqueness counting.
 */
export function resolveWithin(within: ScopeWire, root: ParentNode, opts: LocatorOptions = {}): WithinResolution {
  if (isItemScope(within)) {
    // The first list locator with any visible answer is THE list; an item
    // number past its end is a missing item, never another list's item.
    for (const list of within.items) {
      const all = resolveLocatorCandidates(list, root, opts)
      if (all.length === 0) continue
      const ordered = [...all].sort((a, b) => (a.compareDocumentPosition(b) & 2 ? 1 : -1))
      const one = ordered[within.position - 1]
      return one === undefined ? { ok: false, kind: 'not-found', count: 0 } : { ok: true, container: one }
    }
    return { ok: false, kind: 'not-found', count: 0 }
  }
  const wanted = norm(within.containsText)
  const candidates: Element[] = []
  for (const el of deepQueryAll(root, '*')) {
    if (computedRole(el) !== within.role) continue
    if (!norm(el.textContent).includes(wanted)) continue
    if (!isElementVisible(el, opts)) continue
    candidates.push(el)
  }
  const container = candidates[0]
  if (container === undefined) return { ok: false, kind: 'not-found', count: 0 }
  if (candidates.length > 1) return { ok: false, kind: 'ambiguous', count: candidates.length }
  return { ok: true, container }
}
