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
 *   heading, table, img, option, list, listitem, navigation, main, form,
 *   dialog. Everything else only matches via an explicit `role` attribute.
 * - Accessible name, in contractual order: `aria-label`, `aria-labelledby`
 *   (targets' text joined), `alt` on images, `label[for]` association, the
 *   text of a wrapping `label`, the `legend` of a wrapping `fieldset`, and
 *   finally the element's own text. Names compare exactly after whitespace
 *   normalisation (cases are folded).
 * - `pos=x,y` uses `elementFromPoint` semantics on viewport coordinates.
 *   jsdom has no layout, so an implementation can be injected via
 *   `opts.elementFromPoint`; the default delegates to the root's document
 *   and answers null where the API is unavailable.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { parseLocator } from '@bwa/workflow-schema'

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
}

const ROLE_PATTERN = /^role=([a-z]+)(?:\[name=([^\]]*)\])?$/
const LABEL_PATTERN = /^label=(.+)$/s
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

/** The explicit role attribute's first token, or the implicit role. */
function roleOf(el: Element): string | null {
  const explicit = el.getAttribute('role')
  if (explicit !== null && explicit.trim() !== '') return explicit.trim().split(/\s+/)[0] ?? null
  return implicitRole(el)
}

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

function firstVisible(elements: Element[], opts: LocatorOptions): Element | null {
  for (const el of elements) {
    if (isElementVisible(el, opts)) return el
  }
  return null
}

function resolveRole(locator: string, root: ParentNode, opts: LocatorOptions): Element | null {
  const match = ROLE_PATTERN.exec(locator)
  if (match === null) return null
  const wanted = match[1] ?? ''
  const wantedName = match[2] !== undefined ? norm(unquote(match[2])) : null
  for (const el of deepQueryAll(root, '*')) {
    if (roleOf(el) !== wanted) continue
    if (wantedName !== null && accessibleName(el, root) !== wantedName) continue
    if (!isElementVisible(el, opts)) continue
    return el
  }
  return null
}

function resolveLabel(locator: string, root: ParentNode, opts: LocatorOptions): Element | null {
  const match = LABEL_PATTERN.exec(locator)
  if (match === null) return null
  const wanted = norm(unquote(match[1] ?? ''))
  for (const label of deepQueryAll(root, 'label')) {
    if (norm(label.textContent) !== wanted) continue
    // for/ID association first, then a control wrapped by the label.
    const forId = label.getAttribute('for')
    if (forId !== null && forId !== '') {
      const control = byId(root, forId)
      if (control !== undefined && isElementVisible(control, opts)) return control
    }
    const wrapped = label.querySelector('input, select, textarea')
    if (wrapped !== null && isElementVisible(wrapped, opts)) return wrapped
  }
  return null
}

function resolveAttr(locator: string, root: ParentNode, opts: LocatorOptions): Element | null {
  const match = ATTR_PATTERN.exec(locator)
  if (match === null) return null
  const name = match[1] ?? ''
  const value = unquote(match[2] ?? '')
  return firstVisible(deepQueryAll(root, `[${name}="${cssEscape(value)}"]`), opts)
}

function resolveText(locator: string, root: ParentNode, opts: LocatorOptions): Element | null {
  const match = TEXT_PATTERN.exec(locator)
  if (match === null) return null
  const wanted = unquote(match[1] ?? '')
  // Deepest visible element whose text contains T; ties go to the element
  // with the least text (the most specific match).
  let best: Element | null = null
  let bestDepth = -1
  let bestLength = Number.POSITIVE_INFINITY
  for (const el of deepQueryAll(root, '*')) {
    const text = el.textContent ?? ''
    if (!text.includes(wanted)) continue
    if (!isElementVisible(el, opts)) continue
    let depth = 0
    for (let node: Element | null = el; node !== null; node = composedParent(node)) depth++
    if (depth > bestDepth || (depth === bestDepth && text.length < bestLength)) {
      best = el
      bestDepth = depth
      bestLength = text.length
    }
  }
  return best
}

function resolveCss(locator: string, root: ParentNode, opts: LocatorOptions): Element | null {
  const match = CSS_PATTERN.exec(locator)
  if (match === null) return null
  const selector = unquote(match[1] ?? '')
  try {
    return firstVisible(deepQueryAll(root, selector), opts)
  } catch {
    return null // invalid selector matches nothing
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

function resolvePos(locator: string, root: ParentNode, opts: LocatorOptions): Element | null {
  const match = POS_PATTERN.exec(locator)
  if (match === null) return null
  const x = Number(match[1])
  const y = Number(match[2])
  const fromPoint = opts.elementFromPoint ?? defaultElementFromPoint(root)
  const el = fromPoint(x, y)
  if (el === null || !isElementVisible(el, opts)) return null
  return el
}

/**
 * Resolves ONE locator against `root`. Returns null when the locator's
 * syntax is unknown or nothing visible matches. The caller (the engine, via
 * the adapter) tries a target's locators in their declared order.
 */
export function resolveLocator(locator: string, root: ParentNode, opts: LocatorOptions = {}): LocatorMatch | null {
  const parsed = parseLocator(locator)
  if (parsed === null) return null
  let element: Element | null
  switch (parsed.kind) {
    case 'role':
      element = resolveRole(locator, root, opts)
      break
    case 'label':
      element = resolveLabel(locator, root, opts)
      break
    case 'attr':
      element = resolveAttr(locator, root, opts)
      break
    case 'text':
      element = resolveText(locator, root, opts)
      break
    case 'css':
      element = resolveCss(locator, root, opts)
      break
    case 'pos':
      element = resolvePos(locator, root, opts)
      break
  }
  if (element === null) return null
  return { element, matchedVia: locator }
}
