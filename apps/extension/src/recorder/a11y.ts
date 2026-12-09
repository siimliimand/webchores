/**
 * Per-element accessibility context for capture (task 2.4, design decision 4).
 *
 * Computed role, accessible name and nearby text for the elements involved —
 * NOT the full accessibility tree (recordings stay small). Pure DOM
 * functions, jsdom-testable, no chrome/WXT imports.
 *
 * Agreement with the resolver by construction:
 * - `computedRole` mirrors `packages/interpreter/src/locators.ts`'s
 *   non-exported `roleOf`/`implicitRole` (explicit `role` attribute's first
 *   token, else the same implicit table for the common elements). The two
 *   tables MUST be kept in sync by comment; unknown → null → the role is
 *   omitted from the context.
 * - The accessible name REUSES the interpreter's exported `accessibleName`
 *   (aria-label → aria-labelledby → alt → label[for] → wrapping label →
 *   fieldset legend → own text). One addition, applied only when that chain
 *   comes up empty: a field's current value (what the user sees inside an
 *   input, which `textContent` cannot see) — capture metadata only; the
 *   RESOLVER's comparisons are untouched.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { accessibleName, deepQueryAll } from '@bwa/interpreter'

export interface A11yContext {
  role?: string
  name?: string
  nearbyText?: string[]
}

/**
 * The parent in the composed tree (mirrors the interpreter locator library's
 * `composedParent`): crosses from a shadow-root child up to its host, so
 * ancestor walks and visibility-agnostic structure checks work for
 * shadow-internal targets too.
 */
export function composedParentElement(node: Element): Element | null {
  const parent = node.parentElement
  if (parent !== null) return parent
  const pn = node.parentNode
  if (pn !== null && 'host' in pn) return (pn as ShadowRoot).host
  return null
}

/** Ancestor walk, nearest first, crossing open shadow-root boundaries. */
export function composedAncestors(el: Element): Element[] {
  const out: Element[] = []
  let node: Element | null = composedParentElement(el)
  while (node !== null) {
    out.push(node)
    node = composedParentElement(node)
  }
  return out
}

/**
 * The implicit ARIA role for the common elements — MIRROR of the
 * interpreter locator library's non-exported `implicitRole` (keep in sync by
 * comment). Returns null when there is no implicit role in this table.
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

/** The explicit `role` attribute's first token, or the implicit role. Same rule as the resolver. */
export function computedRole(el: Element): string | null {
  const explicit = el.getAttribute('role')
  if (explicit !== null && explicit.trim() !== '') return explicit.trim().split(/\s+/)[0] ?? null
  return implicitRole(el)
}

/** Collapses whitespace and trims — how names and snippets compare. */
function norm(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/** Nearby-text snippets are capped at this length (keep recordings small). */
const SNIPPET_MAX_LENGTH = 80
/** Nearby text holds at most this many snippets (design decision 4: involved elements only). */
const NEARBY_TEXT_LIMIT = 5

/**
 * A sensitive field: a password input, or anything carrying a password
 * autocomplete token. The capture omits such a field's value entirely
 * (task 2.7) and this module must not leak it through the a11y context
 * either — `computeA11yContext` uses this to skip the field-value fallback.
 */
export function isSensitiveField(el: Element): boolean {
  if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'password') return true
  const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase()
  return autocomplete.split(/\s+/).some((token) => token === 'new-password' || token === 'current-password')
}

/** The query scope for label/labelledby lookups: the element's tree root (document or shadow root). */
function nameLookupRoot(el: Element): ParentNode {
  const root = el.getRootNode()
  if (root !== null && (root.nodeType === 9 /* document */ || root instanceof ShadowRoot)) return root as ParentNode
  return el.ownerDocument
}

function associatedLabelText(el: Element, root: ParentNode): string | null {
  const id = el.getAttribute('id')
  if (id !== null && id !== '') {
    for (const label of deepQueryAll(root, `label[for="${id.replace(/["\\]/g, '\\$&')}"]`)) {
      const text = norm(label.textContent)
      if (text !== '') return text
    }
  }
  for (const ancestor of composedAncestors(el)) {
    if (ancestor.tagName.toLowerCase() === 'label') return norm(ancestor.textContent) || null
  }
  return null
}

/**
 * Nearby text (task 2.4): up to 5 short snippets from the associated label,
 * the neighbouring siblings and, inside a row, the row's other cells.
 * Deduplicated, whitespace-normalized, empty pieces skipped.
 */
export function computeA11yContext(el: Element): A11yContext {
  const out: A11yContext = {}
  const role = computedRole(el)
  if (role !== null) out.role = role

  let name = accessibleName(el, nameLookupRoot(el))
  // Capture-only addition (see header): the value the user sees — but NEVER
  // for a sensitive field, whose value must not leave the page in any form.
  if (name === '' && !isSensitiveField(el) && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
    name = norm(el.value)
  }
  if (name !== '') out.name = name

  const snippets: string[] = []
  const push = (text: string | null): void => {
    if (text === null || text === '' || snippets.includes(text) || snippets.length >= NEARBY_TEXT_LIMIT) return
    snippets.push(text)
  }

  push(associatedLabelText(el, nameLookupRoot(el)))

  // Table context: the other cells of the row (the composed walk finds the
  // row even when the target sits inside a shadow-internal wrapper). Cells
  // CONTAINING the target are skipped — their text is the target's own.
  for (const ancestor of composedAncestors(el)) {
    const tag = ancestor.tagName.toLowerCase()
    if (tag === 'tr' || (ancestor.getAttribute('role') ?? '').toLowerCase() === 'row') {
      for (const cell of ancestor.children) {
        if (cell === el || cell.contains(el)) continue
        push(snippet(cell))
      }
      break
    }
  }

  // Siblings: the previous and next element neighbours (the parent in the
  // composed tree, so shadow-root children work too).
  const parentNode = el.parentNode
  if (parentNode !== null) {
    const siblings = Array.from(parentNode.children)
    const index = siblings.indexOf(el)
    if (index > 0) push(snippet(siblings[index - 1] ?? null))
    if (index >= 0 && index < siblings.length - 1) push(snippet(siblings[index + 1] ?? null))
  }

  if (snippets.length > 0) out.nearbyText = snippets
  return out
}

/** Normalized, length-capped text of an element, or null when it has none. */
function snippet(el: Element | null): string | null {
  const text = norm(el?.textContent)
  if (text === '') return null
  return text.length > SNIPPET_MAX_LENGTH ? text.slice(0, SNIPPET_MAX_LENGTH) : text
}
