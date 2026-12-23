/**
 * The page outline (add-guided-builder task 2.1, design decision 4): the
 * masked, bounded TEXT view of the live page the builder model reasons
 * over — not a screenshot, and never selectors. The model answers with an
 * entry id; `outlineIndex.ts` maps that id back to the element and hands it
 * to the recorder's locator machinery.
 *
 * Privacy rules (privacy-compliance spec, "Page outlines are masked and
 * bounded"):
 * - Visible elements only (`isElementVisible`, the resolver's own gate —
 *   no hidden text). No selectors anywhere in the output.
 * - Field values pass through `maskValue` (the recording path's classifier
 *   and namer): a filled search box "Acme Ltd" appears as `{{v1}}` and the
 *   raw value appears NOWHERE in the outline — values are replaced across
 *   every entry, because the spec scopes the promise to the whole outline,
 *   not just the field's own entry.
 * - A PASSWORD field (or any `isSensitiveField` match: password autocomplete
 *   tokens) gets NO entry at all.
 *
 * Bounds and shape:
 * - Viewport-first ordering (injectable — jsdom has no layout), then the
 *   rest of the document in walk order; capped at 400 entries / ~24k
 *   characters, whichever binds first. A truncated outline says so in
 *   `note` and the model may ask for `{"outline":"more","near":"<id>"}` or
 *   `{"outline":"region","landmark":"<role>"}` (`buildOutlineMore` /
 *   `buildOutlineRegion`).
 * - With `seen` (what was on the page before an action, `visibleElements`),
 *   what appeared since comes first. With `marks`, an outline that would be
 *   truncated first shortens each list of alike entries to its first few.
 * - Same-origin iframes and open shadow roots are walked with
 *   `deepQueryAll`; entries built inside a same-origin frame carry the
 *   frame's label in `frame`. A cross-origin iframe is listed as ONE entry
 *   `{role: "frame", name: <origin>}` — it needs the "show me" path, so we
 *   never descend.
 *
 * Ids (`e1`, `e2`, …) are stable for ONE outline only, assigned in final
 * (viewport-first) order so id order == outline order. The index returned
 * alongside the outline holds ALL entries — also the ones a truncation cut
 * — so "more" can serve what the cap dropped.
 *
 * jsdom-testable by construction: DOM access goes through the injected
 * root and the `deps` seams (viewport check, frame access), no chrome.*
 * APIs, no WXT imports.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { computedRole, deepQueryAll, findCaptionPairs, isElementVisible } from '@bwa/interpreter'
import type { InputType } from '@bwa/workflow-schema'
import { computeA11yContext, composedAncestors, isSensitiveField } from '../recorder/a11y'
import { isMainHeading } from './captions'
import { createPlaceholderNamer, maskValue, type PlaceholderNamer } from '../recorder/mask'
import { createOutlineIndex, type OutlineIndex } from './outlineIndex'
import { markEntries } from './outlineMarks'

/** One outline entry (design decision 4's exact shape). No selector fields, ever. */
export interface OutlineEntry {
  id: string
  role: string
  name: string
  nearby: string
  state?: string
  frame?: string
  /** Item n of a list of alike entries (only with `marks`). */
  group?: { n: number; of: number }
  /** A control of result pages (only with `marks`). */
  pager?: true
}

export interface PageOutline {
  entries: OutlineEntry[]
  truncated: boolean
  note?: string
}

/**
 * Injectable seams — all optional with real-page defaults:
 * - `isInViewport`: jsdom has no layout; the default reads
 *   `getBoundingClientRect` against the element's own view (an element in a
 *   same-origin frame is measured against the FRAME's viewport).
 * - `frameDocument`: returns the document of a same-origin iframe to walk,
 *   or null to list the frame cross-origin-style without descending. The
 *   default reads `contentDocument` (null/throwing for cross-origin).
 * - `frameLabel`: the label identifying a frame — rides on `frame` for
 *   frame-internal entries and names a cross-origin frame entry. The
 *   default prefers aria-label/title, then the frame origin.
 * - `maxEntries` / `maxCharacters`: the caps (tests shrink them).
 */
export interface OutlineDeps {
  isInViewport?(el: Element): boolean
  frameDocument?(iframe: Element): Document | null
  frameLabel?(iframe: Element): string
  maxEntries?: number
  maxCharacters?: number
  /** Mark lists and pagers (the AI-led building only: older prompts do not read them). */
  marks?: boolean
  /** The elements that were on the page before (`visibleElements`): the entries of all others come first. */
  seen?: WeakSet<Element>
}

/** What appeared on the page since it was marked (`seen`). */
export interface OutlineAppeared {
  /** Entries for elements that were not there, or not visible: all of them, also those the outline left out. */
  entries: number
  /** Some of them are in a dialog. */
  dialog: boolean
}

/**
 * One masked field value: the placeholder minted for it plus the mapping
 * the builder session persists DEVICE-SIDE (the same entry `maskValue`
 * returns for recordings). This is what lets the session act on a
 * `{{v1}}` the model referenced — and it must NEVER be serialized together
 * with the outline it was built from.
 */
export interface OutlineMasking {
  placeholderName: string
  type: InputType
  value: string
}

/** What `buildOutline` returns: the sendable outline plus its device-side companions. */
export interface OutlineBuild {
  outline: PageOutline
  /** id → element map over ALL collected entries, truncation included. */
  index: OutlineIndex
  /** Device-side placeholder mappings (never sent with the outline). */
  masking: OutlineMasking[]
  /** Only with `deps.seen`. */
  appeared?: OutlineAppeared
}

/** Hard caps (design decision 4): entries first, characters for token cost. */
const MAX_ENTRIES = 400
const MAX_CHARACTERS = 24_000
/** The window `buildOutlineMore` returns around a requested id. */
const MORE_WINDOW = 80
/** How many entries of a list stay when an outline with marks does not fit. */
const SHORT_LIST = 3

/** Per-field text caps — recordings use the same order of magnitude (a11y.ts snippets, log names). */
const NAME_MAX_LENGTH = 120
const NEARBY_MAX_LENGTH = 300
/** How many of a table's first visible rows ride a table entry's nearby. */
const TABLE_SAMPLE_ROWS = 3
const TABLE_SAMPLE_MAX_LENGTH = 300

/** Nearby pieces join with this separator (readable for the model, cheap in tokens). */
const NEARBY_SEPARATOR = ' | '

/**
 * The interactive roles the outline lists, expressed in the interpreter's
 * role table vocabulary (design decision 4's list; `tab`/`menuitem` and
 * friends arrive via explicit role attributes, which `computedRole`
 * honours). Selects appear once as `combobox` — their `option`s are not
 * listed separately.
 */
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'link',
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
])

/** Landmarks: structure the model needs to ask for a region or orient itself. */
const LANDMARK_ROLES: ReadonlySet<string> = new Set([
  'main',
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'search',
  'region',
  'form',
  'dialog',
])

/** Roles whose checked state is meaningful and short enough to state. */
const CHECKED_ROLES: ReadonlySet<string> = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'])

/**
 * Input types whose `value` is user-entered TEXT worth masking. Checkbox
 * inputs default their `value` to "on" — masking that would corrupt every
 * word containing "on" — so non-textual types never contribute a value.
 */
const TEXTUAL_INPUT_TYPES: ReadonlySet<string> = new Set([
  'text',
  'search',
  'email',
  'url',
  'tel',
  'number',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'range',
])

/** Collapses whitespace and trims — the same normalization every module here compares with. */
function norm(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/** The raw user-entered value of a textual field, trimmed, or null when it has none. */
function fieldRawValue(el: Element): string | null {
  if (el instanceof HTMLTextAreaElement) {
    const value = el.value.trim()
    return value === '' ? null : value
  }
  if (el instanceof HTMLInputElement) {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase()
    if (!TEXTUAL_INPUT_TYPES.has(type)) return null
    const value = el.value.trim()
    return value === '' ? null : value
  }
  return null // selects expose their options as page text — nothing extra to mask
}

/**
 * Why an element earns an entry: interactive, heading, landmark, table,
 * columnheader, or a row carrying an interactive element (design decision
 * 4's "row with a link"). Null → the element is not outlined at all.
 */
type EntryKind = 'interactive' | 'heading' | 'landmark' | 'table' | 'columnheader' | 'row'

function entryKind(el: Element, role: string): EntryKind | null {
  if (INTERACTIVE_ROLES.has(role)) return 'interactive'
  if (role === 'heading') return 'heading'
  if (LANDMARK_ROLES.has(role)) return 'landmark'
  if (role === 'table') return 'table'
  if (role === 'columnheader') return 'columnheader'
  if (role === 'row') {
    const carries = deepQueryAll(el, '*').some((inner) => {
      const innerRole = computedRole(inner)
      return innerRole !== null && INTERACTIVE_ROLES.has(innerRole)
    })
    if (carries) return 'row'
  }
  return null
}

/** The short state suffix: checked-ness for the checkable roles, disabled-ness for all. */
function stateOf(el: Element, role: string): string | undefined {
  const parts: string[] = []
  if (CHECKED_ROLES.has(role)) {
    const aria = el.getAttribute('aria-checked')
    if (aria === 'mixed') parts.push('mixed')
    else if (el instanceof HTMLInputElement && (el.type.toLowerCase() === 'checkbox' || el.type.toLowerCase() === 'radio')) {
      parts.push(el.checked ? 'checked' : 'unchecked')
    } else parts.push(aria === 'true' ? 'checked' : 'unchecked')
  }
  const ariaDisabled = el.getAttribute('aria-disabled') === 'true'
  const nativelyDisabled =
    (el instanceof HTMLButtonElement || el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) &&
    el.disabled
  if (ariaDisabled || nativelyDisabled) parts.push('disabled')
  return parts.length > 0 ? parts.join(', ') : undefined
}

/**
 * A table entry's nearby: the first visible rows' cell text — design
 * decision 4's "table headers with the first rows' cell text", so the
 * model sees what the table holds without one entry per data row.
 */
function tableSample(table: Element): string {
  const parts: string[] = []
  for (const row of table.querySelectorAll('tr')) {
    if (!isElementVisible(row)) continue
    const text = norm(row.textContent)
    if (text !== '') parts.push(text)
    if (parts.length >= TABLE_SAMPLE_ROWS) break
  }
  const joined = parts.join(NEARBY_SEPARATOR)
  return joined.length > TABLE_SAMPLE_MAX_LENGTH ? joined.slice(0, TABLE_SAMPLE_MAX_LENGTH) : joined
}

/** The default viewport check: rect intersecting the element's own view (jsdom: no layout → never true). */
function defaultIsInViewport(el: Element): boolean {
  const view = el.ownerDocument.defaultView
  if (view === null) return false
  const rect = el.getBoundingClientRect?.()
  if (rect === undefined) return false
  const height = typeof view.innerHeight === 'number' ? view.innerHeight : Number.POSITIVE_INFINITY
  const width = typeof view.innerWidth === 'number' ? view.innerWidth : Number.POSITIVE_INFINITY
  return rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width
}

/**
 * The default frame-document check. Same-origin: `contentDocument` is the
 * document. Cross-origin: null (or a throwing access in some engines) —
 * the caller lists the frame instead of descending.
 */
function defaultFrameDocument(iframe: Element): Document | null {
  try {
    const doc = (iframe as HTMLIFrameElement).contentDocument
    if (doc !== null) return doc
  } catch {
    // Cross-origin access throws in some engines: treated as cross-origin.
  }
  return null
}

/** The frame origin: the one attribute a cross-origin frame admits (its window's origin throws → the src's). */
function frameOriginOf(iframe: Element): string {
  try {
    const win = (iframe as HTMLIFrameElement).contentWindow as (Window & { origin?: string }) | null
    if (win !== null && typeof win.origin === 'string' && win.origin !== '') return win.origin
  } catch {
    // Cross-origin window access throws: fall through to the src attribute.
  }
  const src = iframe.getAttribute('src')
  if (src !== null && src !== '') {
    try {
      return new URL(src, iframe.ownerDocument?.URL ?? undefined).origin
    } catch {
      // Unparsable src: the unknown-origin label below.
    }
  }
  return '(unknown origin)'
}

function defaultFrameLabel(iframe: Element): string {
  const aria = norm(iframe.getAttribute('aria-label'))
  if (aria !== '') return aria
  const title = norm(iframe.getAttribute('title'))
  if (title !== '') return title
  return frameOriginOf(iframe)
}

/** A pair while building: the entry plus what masking and ordering still need from the element. */
interface BuiltPair {
  entry: OutlineEntry
  element: Element
  inViewport: boolean
  /** The field's own placeholder — appended to nearby if masking alone did not surface it. */
  forcedPlaceholder?: string
}

/** Most distinct captions the outline lists. */
const MAX_CAPTIONS = 100

/**
 * The captions that have a value next to them ("Töö tüüp" above "täistööaeg"),
 * one entry per distinct caption text. The entry names the caption and says a
 * value exists; the value itself is never in it. The index maps the entry to
 * the VALUE's element, so a pick or a read lands on what the caption names.
 * Fields (inputs, selects) are skipped: their values are masked elsewhere.
 */
function captionPairs(root: Document | DocumentFragment, inViewportOf: (el: Element) => boolean, isNew: (el: Element) => boolean): BuiltPair[] {
  const byText = new Map<string, { first: BuiltPair; places: number }>()
  for (const pair of findCaptionPairs(root)) {
    if (isSensitiveField(pair.value) || pair.value.querySelector('input, select, textarea') !== null) continue
    if (pair.value.matches('input, select, textarea')) continue
    // A control or a heading already has its own entry; a caption is plain text.
    const role = computedRole(pair.caption)
    if (role !== null && entryKind(pair.caption, role) !== null) continue
    // The page's title written a second time names the page, not the text below it.
    if (isMainHeading(root, pair.caption)) continue
    if (pair.caption.closest('a, button, label, [role="button"], [role="link"]') !== null) continue
    if (pair.caption.querySelector('a, button, input, select, textarea') !== null) continue
    const key = pair.captionText.toLowerCase()
    const seen = byText.get(key)
    if (seen !== undefined) {
      seen.places += 1
      // A caption that just appeared stands for its text, before one that was there already.
      if (isNew(pair.caption) && !isNew(seen.first.element)) {
        seen.first.element = pair.caption
        seen.first.inViewport = inViewportOf(pair.caption)
      }
      continue
    }
    byText.set(key, {
      places: 1,
      first: {
        entry: { id: '', role: 'caption', name: pair.captionText, nearby: '', state: 'has value' },
        element: pair.caption,
        inViewport: inViewportOf(pair.caption),
      },
    })
  }
  const out: BuiltPair[] = []
  for (const { first, places } of byText.values()) {
    if (places > 1) first.entry.state = `has value, ${places} places`
    out.push(first)
  }
  out.sort((a, b) => Number(isNew(b.element)) - Number(isNew(a.element)) || Number(b.inViewport) - Number(a.inViewport))
  return out.slice(0, MAX_CAPTIONS)
}

/**
 * Builds one outline entry from the element's a11y context (reusing
 * `computeA11yContext`, so names and nearby text match what recordings
 * capture), minting the placeholder for a textual field value on the way.
 */
function buildEntry(el: Element, role: string, frame: string | undefined, namer: PlaceholderNamer, masking: OutlineMasking[], placeholderByValue: Map<string, string>): BuiltPair {
  const ctx = computeA11yContext(el)
  const entry: OutlineEntry = {
    id: '', // assigned after the viewport-first sort, so id order == outline order
    role,
    name: ctx.name ?? '',
    nearby: (ctx.nearbyText ?? []).join(NEARBY_SEPARATOR),
  }
  if (role === 'table') {
    // Rows first: the sample IS the table's content (decision 4).
    const sample = tableSample(el)
    if (sample !== '') entry.nearby = entry.nearby === '' ? sample : `${sample}${NEARBY_SEPARATOR}${entry.nearby}`
  }
  const state = stateOf(el, role)
  if (state !== undefined) entry.state = state
  if (frame !== undefined) entry.frame = frame

  let forcedPlaceholder: string | undefined
  const raw = fieldRawValue(el)
  if (raw !== null) {
    let placeholder = placeholderByValue.get(raw)
    if (placeholder === undefined) {
      const masked = maskValue(raw, namer)
      if ('placeholderName' in masked) {
        placeholder = `{{${masked.placeholderName}}}`
        placeholderByValue.set(raw, placeholder)
        masking.push({ placeholderName: masked.placeholderName, type: masked.type, value: masked.mapping.value })
      }
    }
    forcedPlaceholder = placeholder
  }
  return { entry, element: el, inViewport: false, forcedPlaceholder }
}

/**
 * Replaces every known field value with its placeholder across all entries
 * — the privacy spec scopes "no raw value" to the WHOLE outline, so a
 * value that also shows up in a heading or a row's cell text is masked
 * there too (conservative; page text stays honest otherwise). Longest
 * values first, so one value that is a substring of another cannot leave
 * the longer one partially masked.
 */
function applyMasking(pairs: BuiltPair[], placeholderByValue: Map<string, string>): void {
  const replacements = [...placeholderByValue.entries()].sort((a, b) => b[0].length - a[0].length)
  for (const pair of pairs) {
    const { entry } = pair
    for (const [raw, placeholder] of replacements) {
      entry.name = entry.name.split(raw).join(placeholder)
      entry.nearby = entry.nearby.split(raw).join(placeholder)
    }
    if (entry.name.length > NAME_MAX_LENGTH) entry.name = entry.name.slice(0, NAME_MAX_LENGTH)
    if (entry.nearby.length > NEARBY_MAX_LENGTH) entry.nearby = entry.nearby.slice(0, NEARBY_MAX_LENGTH)
    // A label-named filled field carries no value in name/nearby — make the
    // placeholder explicit so the entry ALWAYS shows what the field holds.
    if (pair.forcedPlaceholder !== undefined && !entry.name.includes(pair.forcedPlaceholder) && !entry.nearby.includes(pair.forcedPlaceholder)) {
      entry.nearby = entry.nearby === '' ? pair.forcedPlaceholder : `${entry.nearby}${NEARBY_SEPARATOR}${pair.forcedPlaceholder}`
    }
  }
}

/** The shared cap: stops BEFORE the entry that would overflow either bound. */
function applyCaps(entries: OutlineEntry[], maxEntries: number, maxCharacters: number): { entries: OutlineEntry[]; truncated: boolean } {
  const kept: OutlineEntry[] = []
  let characters = 0
  let truncated = false
  for (const entry of entries) {
    if (kept.length >= maxEntries || characters + JSON.stringify(entry).length > maxCharacters) {
      truncated = true
      break
    }
    kept.push(entry)
    characters += JSON.stringify(entry).length
  }
  return { entries: kept, truncated }
}

/**
 * Every visible element of the page, open shadow roots and same-origin frames included: what was there before an
 * action. The same visibility rule as the outline's, so a hidden panel that opens later counts as new.
 */
export function visibleElements(root: Document | DocumentFragment, deps: Pick<OutlineDeps, 'frameDocument'> = {}): WeakSet<Element> {
  const seen = new WeakSet<Element>()
  const walk = (scopeRoot: Document | DocumentFragment): void => {
    for (const el of deepQueryAll(scopeRoot, '*')) {
      if (isElementVisible(el)) seen.add(el)
      if (el.tagName.toLowerCase() !== 'iframe') continue
      const frameDoc = deps.frameDocument !== undefined ? deps.frameDocument(el) : defaultFrameDocument(el)
      if (frameDoc !== null) walk(frameDoc)
    }
  }
  walk(root)
  return seen
}

const DIALOG = 'dialog, [role="dialog"], [aria-modal="true"]'

/**
 * Builds the outline for `root` (a document, a same-origin frame document,
 * or a shadow root) and the id → element index alongside it. Masks field
 * values, skips password fields entirely, orders viewport-first and caps
 * at `maxEntries` / `maxCharacters`.
 */
export function buildOutline(root: Document | DocumentFragment, deps: OutlineDeps = {}): OutlineBuild {
  const maxEntries = deps.maxEntries ?? MAX_ENTRIES
  const maxCharacters = deps.maxCharacters ?? MAX_CHARACTERS
  const namer = createPlaceholderNamer()
  const masking: OutlineMasking[] = []
  const placeholderByValue = new Map<string, string>()
  const pairs: BuiltPair[] = []

  const inViewportOf = (el: Element): boolean => (deps.isInViewport !== undefined ? deps.isInViewport(el) : defaultIsInViewport(el))
  const frameLabelOf = (iframe: Element): string => (deps.frameLabel !== undefined ? deps.frameLabel(iframe) : defaultFrameLabel(iframe))

  const walk = (scopeRoot: Document | DocumentFragment, frame: string | undefined): void => {
    for (const el of deepQueryAll(scopeRoot, '*')) {
      if (el.tagName.toLowerCase() === 'iframe') {
        const frameDoc = deps.frameDocument !== undefined ? deps.frameDocument(el) : defaultFrameDocument(el)
        if (frameDoc !== null) {
          // Same-origin: walk it; its entries carry the frame's label. The
          // iframe element itself earns no entry (the labels say where
          // things live).
          walk(frameDoc, frameLabelOf(el))
        } else {
          // Cross-origin: ONE listing entry (decision 4's "show me" path);
          // the index maps its id to the IFRAME element so the session can
          // act on the frame without ever having descended.
          pairs.push({
            entry: { id: '', role: 'frame', name: frameLabelOf(el), nearby: '' },
            element: el,
            inViewport: inViewportOf(el),
          })
        }
        continue
      }
      const role = computedRole(el)
      if (role === null) continue
      // A password field gets NO entry at all (privacy spec scenario) —
      // not even a redacted one: its existence is not the model's business.
      if (isSensitiveField(el)) continue
      // Visible elements only (the resolver's own gate): a hidden element's
      // text never rides the outline.
      if (!isElementVisible(el)) continue
      const kind = entryKind(el, role)
      if (kind === null) continue
      const pair = buildEntry(el, role, frame, namer, masking, placeholderByValue)
      pair.inViewport = inViewportOf(el)
      pairs.push(pair)
    }
  }

  walk(root, undefined)

  applyMasking(pairs, placeholderByValue)

  const isNew = (el: Element): boolean => deps.seen !== undefined && !deps.seen.has(el)
  // Stable sort: viewport entries keep their walk order ahead of the rest
  // (ES2019+ sorts are stable, so within-group document order survives).
  const listed = pairs.slice().sort((a, b) => (a.inViewport === b.inViewport ? 0 : a.inViewport ? -1 : 1))
  // Captions come last, so the size cap never pushes out a button or a link.
  listed.push(...captionPairs(root, inViewportOf, isNew))
  // What appeared comes first, in the same order among itself: an opened panel is what the next step is about.
  const appeared = listed.filter((pair) => isNew(pair.element))
  const sorted = [...appeared, ...listed.filter((pair) => !isNew(pair.element))]
  sorted.forEach((pair, index) => {
    pair.entry.id = `e${index + 1}`
  })
  // Before the caps, so a mark counts towards the size limit like any field.
  if (deps.marks === true) markEntries(sorted)

  const allEntries = sorted.map((pair) => pair.entry)
  let capped = applyCaps(allEntries, maxEntries, maxCharacters)
  // One long list must not be all there is room for: its count stays in "group". The index keeps every entry.
  let shortened = false
  if (deps.marks === true && capped.truncated) {
    const short = allEntries.filter((entry) => entry.group === undefined || entry.group.n <= SHORT_LIST)
    if (short.length < allEntries.length) {
      shortened = true
      capped = applyCaps(short, maxEntries, maxCharacters)
    }
  }
  const followUp = 'Ask for {"outline":"more","near":"<id>"} or {"outline":"region","landmark":"<role>"} for specific parts.'
  const counted = `${capped.entries.length} of ${allEntries.length} entries`
  const note = shortened
    ? `Lists of alike entries are shortened to their first ${SHORT_LIST} ("group" says how many each has)${capped.truncated ? ', and the outline is still truncated (size cap)' : ''}: ${counted} are shown. ${followUp}`
    : `Outline truncated to ${counted} (size cap). ${followUp}`
  const outline: PageOutline = capped.truncated || shortened ? { entries: capped.entries, truncated: true, note } : { entries: capped.entries, truncated: false }

  return {
    outline,
    index: createOutlineIndex(sorted.map((pair) => ({ entry: pair.entry, element: pair.element }))),
    masking,
    ...(deps.seen !== undefined
      ? { appeared: { entries: appeared.length, dialog: appeared.some(({ element }) => [element, ...composedAncestors(element)].some((node) => node.matches(DIALOG))) } }
      : {}),
  }
}

/**
 * The entry for an element the user POINTED at — any element is pickable and
 * the model decides what to do with it. An element the outline lists keeps
 * its entry; so does the control a click landed inside (text or icon in a
 * button). A plain element (a cell, a paragraph, a price) is registered in the
 * index under a fresh id (`e<n>`, past the outline's last — the model's id pattern), described like any entry (a11y name + nearby
 * text, field values masked with the outline's own placeholders). Password
 * fields are never pickable (null).
 */
export function entryForPick(build: OutlineBuild, element: Element): OutlineEntry | null {
  if (isSensitiveField(element)) return null
  const own = build.index.entryFor(element)
  if (own !== null) return own
  // A click inside a listed control picks the control — but never a landmark,
  // table, row or heading (a click on a cell or a line of text means that
  // element, not the whole region around it).
  let current: Element | null = element
  while (current !== null) {
    const entry = build.index.entryFor(current)
    if (entry !== null) {
      if (!LANDMARK_ROLES.has(entry.role) && !['table', 'row', 'frame', 'heading', 'columnheader'].includes(entry.role)) return entry
      break
    }
    const parentNode: Node | null = current.parentNode
    current = current.parentElement ?? (parentNode !== null && 'host' in parentNode ? (parentNode as ShadowRoot).host : null)
  }
  const ctx = computeA11yContext(element)
  const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX_LENGTH)
  const entry: OutlineEntry = {
    id: `e${build.index.pairs().reduce((max, pair) => Math.max(max, Number(pair.entry.id.slice(1)) || 0), 0) + 1}`,
    role: computedRole(element) ?? 'generic',
    name: ctx.name ?? text,
    nearby: (ctx.nearbyText ?? []).join(NEARBY_SEPARATOR),
  }
  if (entry.name === '' && text !== '') entry.name = text
  if (entry.nearby.length > NEARBY_MAX_LENGTH) entry.nearby = entry.nearby.slice(0, NEARBY_MAX_LENGTH)
  if (entry.name.length > NAME_MAX_LENGTH) entry.name = entry.name.slice(0, NAME_MAX_LENGTH)
  for (const m of [...build.masking].sort((a, b) => b.value.length - a.value.length)) {
    entry.name = entry.name.split(m.value).join(`{{${m.placeholderName}}}`)
    entry.nearby = entry.nearby.split(m.value).join(`{{${m.placeholderName}}}`)
  }
  build.index.register(entry, element)
  return entry
}

/**
 * The `{"outline":"more","near":"<id>"}` follow-up: a window of entries
 * around `nearId` from the FULL collection — including entries a
 * truncation dropped. Overlap with what the model already saw is fine; a
 * self-contained window reads better than a diff.
 */
export function buildOutlineMore(index: OutlineIndex, nearId: string): PageOutline {
  const all = index.pairs()
  const position = all.findIndex((pair) => pair.entry.id === nearId)
  if (position === -1) {
    return { entries: [], truncated: false, note: `Unknown outline id "${nearId}".` }
  }
  const half = Math.floor(MORE_WINDOW / 2)
  const start = Math.max(0, position - half)
  const window = all.slice(start, start + MORE_WINDOW).map((pair) => pair.entry)
  const capped = applyCaps(window, MAX_ENTRIES, MAX_CHARACTERS)
  return capped.truncated
    ? { entries: capped.entries, truncated: true, note: `Window around "${nearId}" truncated (size cap).` }
    : { entries: capped.entries, truncated: false }
}

/**
 * The `{"outline":"region","landmark":"<role>"}` follow-up: every entry
 * whose element IS the landmark or sits inside it (composed walk, so
 * shadow-internal entries count). The landmark element itself leads the
 * region — its name/label orients the model.
 */
export function buildOutlineRegion(index: OutlineIndex, landmark: string): PageOutline {
  const wanted = landmark.trim().toLowerCase()
  const matches = index
    .pairs()
    .filter(({ element }) => computedRole(element) === wanted || composedAncestors(element).some((ancestor) => computedRole(ancestor) === wanted))
    .map((pair) => pair.entry)
  if (matches.length === 0) {
    return { entries: [], truncated: false, note: `No "${landmark}" landmark on the page.` }
  }
  const capped = applyCaps(matches, MAX_ENTRIES, MAX_CHARACTERS)
  return capped.truncated
    ? { entries: capped.entries, truncated: true, note: `Region "${landmark}" truncated (size cap).` }
    : { entries: capped.entries, truncated: false }
}
