/**
 * The in-page half of the real PageAdapter (task 4.7).
 *
 * Framework-free and `chrome.*`-free so it is testable in jsdom: the content
 * script (`content/inpage.ts`) receives `BackgroundToContent` commands and
 * answers them by calling into this module. It runs in the page's ISOLATED
 * world, one instance per frame, and never touches extension storage.
 *
 * Contract notes:
 * - Resolution uses the interpreter's locator library DIRECTLY (same ranking,
 *   same open-shadow-root piercing, same visibility rules as the engine
 *   tests' fake — engine tests and reality agree by construction).
 * - Events are UNTRUSTED synthetic events BY DESIGN (decision-log 001: ship
 *   without `debugger`). A site that ignores plain events fails its step's
 *   expected-result check later — the fixture portal's /trusted page
 *   documents that failure path.
 * - Waiting happens in the page with ONE MutationObserver; this module never
 *   polls in a loop and answers immediately when the deadline has already
 *   passed. The timer is injectable so tests can drive the clock.
 * - The captcha probe is an honest heuristic and reports WHAT matched (for
 *   the run log); it never solves anything (task 3.10).
 */

import { paymentButtonName, pressLabel } from './paymentButton'
import {
  MATCHED_NAME_MAX_LENGTH,
  MATCHED_NAME_ROLES,
  accessibleName,
  computedRole,
  deepQueryAll,
  isElementVisible,
  resolveLocator,
  resolveLocatorCandidates,
  resolveWithin,
} from '@bwa/interpreter'
import type { PlainEvent, ScopeWire, WaitCheck } from '@bwa/interpreter'

/* ------------------------------------------------------------------ */
/* Resolution                                                          */
/* ------------------------------------------------------------------ */

/**
 * The `within` scope as it crosses the messaging boundary (task 2.3 of
 * harden-run-correctness): the schema's structural subset, JSON-serialisable.
 */
export type WithinScopeWire = ScopeWire

export interface ResolveOk {
  ok: true
  matchedLocator: string
  /** 0-based index into the target's declared locator list. */
  locatorIndex: number
  /** Nearby text of the matched element (page content — never logged). */
  text: string
  tag: string
  /** The element's field value when it is a field (for `fieldEquals`). */
  value?: string
  /** This frame's own URL — the adapter maps it to a frame id. */
  frameUrl: string
  /**
   * How many VISIBLE elements the matched locator saw (task 2.1) — the
   * ENGINE decides what the count means (uniqueness vs expected
   * multiplicity); this frame only counts. OPTIONAL for hand-built
   * replies in older tests.
   */
  matchCount?: number
  /**
   * The matched element's computed role and accessible name — semantic
   * identity only, never page content (the run log records both; the
   * repair flow's self-apply compares them, add-repair-flow task 1.1).
   * OPTIONAL for hand-built replies in older tests. Regression-2 fix: the
   * NAME rides only for control-ish roles (`MATCHED_NAME_ROLES`) and capped
   * at `MATCHED_NAME_MAX_LENGTH` — a row/cell/list names as its whole text,
   * which is page content the step log must never carry; the role (not
   * page content) rides for every element, with or without the name.
   */
  matchedRole?: string
  matchedName?: string
}

export interface ResolveMiss {
  ok: false
  frameUrl: string
  /**
   * The `within` scope failed BEFORE any locator was tried (task 2.3):
   * `ambiguous` for several containers, `not-found` for none — carried so
   * the adapter's ReadResult reports it and the engine writes the failure.
   */
  scope?: { kind: 'ambiguous' | 'not-found'; count: number }
}

export type ResolveReply = ResolveOk | ResolveMiss

/** Field elements whose `.value` a read reports and a type/select sets. */
function isField(el: Element): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
}

function visibleText(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Tries the target's locators IN DECLARED ORDER against one frame's document
 * and reports the first match. `frameUrl` rides every reply so the adapter
 * can route a follow-up dispatch into exactly this frame.
 *
 * HARDEN-RUN-CORRECTNESS: resolution counts VISIBLE matches (task 2.1 —
 * `resolveLocator` returns the count; zero matches fall through to the next
 * locator as always), and a `within` scope (task 2.3) resolves to exactly
 * ONE visible container (role + contained text, `resolveWithin`) BEFORE any
 * locator is tried — zero or several containers end the resolution with the
 * scope outcome; the locators then resolve INSIDE that container.
 */
export function resolveInDocument(doc: Document, locators: readonly string[], within?: WithinScopeWire): ResolveReply {
  const frameUrl = doc.defaultView?.location.href ?? ''
  let root: ParentNode = doc
  if (within !== undefined) {
    const scope = resolveWithin(within, doc)
    if (!scope.ok) return { ok: false, frameUrl, scope: { kind: scope.kind, count: scope.count } }
    root = scope.container
  }
  for (let index = 0; index < locators.length; index++) {
    const locator = locators[index] ?? ''
    const match = resolveLocator(locator, root)
    if (match === null) continue
    const value = isField(match.element) ? match.element.value : undefined
    // add-repair-flow (task 1.1): the matched element's semantic identity —
    // computed role + accessible name from the SAME locator library that
    // resolved the match, so a run-log role/name can never drift from what
    // role=…[name=…] resolution matches with.
    // Regression-2 fix (task 1.1's privacy rule): `matchedName` is page
    // content when the element is a row/cell/list/document — its accessible
    // name is the WHOLE text. So the name rides only for control-ish roles
    // (`MATCHED_NAME_ROLES` — what the repair gate compares: click targets)
    // and capped at `MATCHED_NAME_MAX_LENGTH` (a runaway aria-label must not
    // ride the wire either); `matchedRole` stays for ALL elements.
    const role = computedRole(match.element)
    const name = accessibleName(match.element, root)
    const logName =
      role !== null && MATCHED_NAME_ROLES.has(role) && name !== ''
        ? name.slice(0, MATCHED_NAME_MAX_LENGTH)
        : undefined
    return {
      ok: true,
      matchedLocator: match.matchedVia,
      locatorIndex: index,
      text: visibleText(match.element),
      tag: match.element.tagName.toLowerCase(),
      ...(value !== undefined ? { value } : {}),
      matchCount: match.matchCount,
      ...(role !== null ? { matchedRole: role } : {}),
      ...(logName !== undefined ? { matchedName: logName } : {}),
      frameUrl,
    }
  }
  return { ok: false, frameUrl }
}

/* ------------------------------------------------------------------ */
/* Row reads (add-watch-workflows task 2.2)                             */
/* ------------------------------------------------------------------ */

/**
 * The column headers of the HTML table a row belongs to, by position: the
 * `thead` cells' texts when present, else the first row's `th` cells. Null
 * when no usable header row exists (the rows then carry no fields — the
 * compare judges them by their whole text, like a list).
 */
function tableHeadersFor(row: Element): string[] | null {
  const table = row.closest('table')
  if (table === null) return null
  const headerCells = table.querySelectorAll('thead th, thead td')
  const source = headerCells.length > 0 ? headerCells : table.querySelectorAll('tr:first-of-type th')
  const headers: string[] = []
  for (const cell of source) headers.push(visibleText(cell))
  return headers.some((header) => header !== '') ? headers : null
}

/**
 * One row's named fields (table mode): the row's cells keyed by the table's
 * column-header names, positioned. Rows with more cells than headers keep
 * their position-based names for the extras ("column 4"); a row outside any
 * real `<table>` carries no fields at all (a list item).
 */
function fieldsFor(row: Element, headers: string[] | null): Record<string, string> | undefined {
  if (headers === null) return undefined
  const cells = row.querySelectorAll(':scope td, :scope th')
  if (cells.length === 0) return undefined
  const fields: Record<string, string> = {}
  for (let index = 0; index < cells.length; index++) {
    const cell = cells[index]
    if (cell === undefined) break
    const header = headers[index]
    fields[header !== undefined && header !== '' ? header : `column ${index + 1}`] = visibleText(cell)
  }
  return fields
}

/**
 * A collect column as it crosses the messaging boundary (add-workflow-memory
 * task 3.4): the schema's structural subset, JSON-serialisable.
 */
export interface ColumnWire {
  name: string
  field?: string
  locators?: string[]
  read?: 'text' | 'link'
}

export interface RowReadWire {
  text: string
  fields?: Record<string, string>
  /** Cells of the requested locator columns, by column name; a column not found in this row has no key. */
  cells?: Record<string, string>
  /** Columns that matched several elements inside this row. */
  ambiguous?: string[]
}

export interface RowsReadOk {
  ok: true
  /** 0-based index into the target's declared locator list. */
  locatorIndex: number
  matchedLocator: string
  /** The rows, in page order; zero rows = an empty list (a valid answer). */
  rows: RowReadWire[]
  frameUrl: string
}

export interface RowsReadMiss {
  ok: false
  frameUrl: string
  /** The `within` scope outcome when the scope itself failed (task 2.3). */
  scope?: { kind: 'ambiguous' | 'not-found'; count: number }
}

export type RowsReply = RowsReadOk | RowsReadMiss

/**
 * The scoped multiplicity read (add-watch-workflows task 2.2): the SAME
 * scope resolution and ranked-locator fall-through as `resolveInDocument`,
 * but EVERY visible element inside the resolved container answering the
 * first locator with any match is a row — the rows keep page order and ZERO
 * rows is a valid answer (an empty list, which the compare judges against
 * `allowEmpty`). Rows nested inside an already-taken row (a locator matching
 * both `li` and its inner link) are skipped: the outermost element wins.
 * Table rows inside a real `<table>` carry their cells by column-header
 * name (`fields`), so a compare's `key` can select stable columns.
 */
/** The address of the element's link: its own `href`, the link around it, or the first link inside it. */
function linkAddress(element: Element): string | undefined {
  const anchor = element.closest('a[href]') ?? element.querySelector('a[href]')
  if (anchor instanceof HTMLAnchorElement) return anchor.href
  return undefined
}

/**
 * The cells of the requested locator columns INSIDE one row (add-workflow-
 * memory task 3.4): each column's locators are tried in declared order with
 * the row as their root; the first locator with any visible match wins, and
 * several visible matches (outermost kept) are an ambiguity — the same rule
 * as other targets. The element's text, or with `read: 'link'` its link
 * address. A column whose element is not in this row has no cell.
 */
function cellsFor(row: Element, columns: readonly ColumnWire[]): { cells: Record<string, string>; ambiguous: string[] } {
  const cells: Record<string, string> = {}
  const ambiguous: string[] = []
  for (const column of columns) {
    if (column.locators === undefined) continue
    for (const locator of column.locators) {
      const visible = resolveLocatorCandidates(locator, row).filter((candidate) => isElementVisible(candidate))
      const outermost = visible.filter((element) => !visible.some((other) => other !== element && other.contains(element)))
      if (outermost.length === 0) continue
      if (outermost.length > 1) ambiguous.push(column.name)
      const first = outermost[0]
      if (first === undefined) break
      const value = column.read === 'link' ? linkAddress(first) : visibleText(first)
      if (value !== undefined) cells[column.name] = value
      break
    }
  }
  return { cells, ambiguous }
}

/** How a repeat reaches its next result page (the interpreter's `NextPageSpec`, across the wire). */
export interface NextPageWire {
  by: 'link' | 'number'
  target: string[]
}

function controlDisabled(el: Element): boolean {
  if ((el as HTMLButtonElement).disabled === true) return true
  for (let node: Element | null = el; node !== null && node !== el.ownerDocument.body; node = node.parentElement) {
    if (node.getAttribute('aria-disabled') === 'true') return true
  }
  return false
}

/**
 * The control that leads to the next result page, found only through what is
 * visible (the head's `rel="next"` is never read). `link`: the first element
 * the target locators resolve to. `number`: the target is the pager's
 * container; the control is the visible link or button inside it whose whole
 * text is the current page number plus one. A disabled control (`disabled`,
 * `aria-disabled="true"` on it or around it) is no control.
 */
export function findNextPageControl(
  doc: Document,
  spec: NextPageWire,
  currentPage: number,
): { pagerSeen: boolean; control: Element | null } {
  for (const locator of spec.target) {
    const elements = resolveLocatorCandidates(locator, doc)
    const first = elements[0]
    if (first === undefined) continue
    if (spec.by === 'link') return { pagerSeen: true, control: controlDisabled(first) ? null : first }
    const wanted = String(currentPage + 1)
    const candidates = deepQueryAll(first, 'a, button, [role="link"], [role="button"]')
    const control = candidates.find((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim() === wanted && isElementVisible(el) && !controlDisabled(el))
    return { pagerSeen: true, control: control ?? null }
  }
  return { pagerSeen: false, control: null }
}

/**
 * What the user pointed at in a pager, worked out for a run. A control whose
 * whole text is a number belongs to a numbered pager: `by: 'number'` and the
 * container is the nearest ancestor that holds at least two numbered
 * controls. Any other link or button ("Next", "›") is the `link` form and is
 * its own target. Null when a numbered control sits in no such container.
 */
export function pagerOfControl(control: Element): { by: 'link' | 'number'; element: Element } | null {
  const own = control.closest('a, button, [role="link"], [role="button"]') ?? control
  const textOf = (el: Element): string => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  if (!/^\d{1,3}$/.test(textOf(own))) return { by: 'link', element: own }
  for (let node = own.parentElement; node !== null && node !== node.ownerDocument.body; node = node.parentElement) {
    const numbered = deepQueryAll(node, 'a, button, [role="link"], [role="button"]').filter((el) => /^\d{1,3}$/.test(textOf(el)))
    if (numbered.length >= 2) return { by: 'number', element: node }
  }
  return null
}

/**
 * What tells the items of a list apart (add-builder-conditions-and-paging
 * 9.1): the link of each (its own, or the first inside it), else its text.
 * The first locator that answers decides, like every other read; only
 * visible items count.
 */
export function readItemIdentitiesInDocument(doc: Document, locators: readonly string[]): { matched: boolean; items: Array<{ link?: string; text: string }> } {
  for (const locator of locators) {
    const found = resolveLocatorCandidates(locator, doc).filter((element) => isElementVisible(element))
    if (found.length === 0) continue
    return {
      matched: true,
      items: found.map((element) => {
        const anchor = element.closest('a[href]') ?? element.querySelector('a[href]')
        const link = anchor instanceof HTMLAnchorElement && anchor.href !== '' ? anchor.href : undefined
        return { ...(link !== undefined ? { link } : {}), text: (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) }
      }),
    }
  }
  return { matched: false, items: [] }
}

export function readRowsInDocument(
  doc: Document,
  locators: readonly string[],
  within?: WithinScopeWire,
  columns?: readonly ColumnWire[],
): RowsReply {
  const frameUrl = doc.defaultView?.location.href ?? ''
  let root: ParentNode = doc
  if (within !== undefined) {
    const scope = resolveWithin(within, doc)
    if (!scope.ok) return { ok: false, frameUrl, scope: { kind: scope.kind, count: scope.count } }
    root = scope.container
  }  for (let index = 0; index < locators.length; index++) {
    const locator = locators[index] ?? ''
    const candidates = resolveLocatorCandidates(locator, root)
    if (candidates.length === 0) continue
    const rows: RowReadWire[] = []
    const taken: Element[] = []
    for (const element of candidates) {
      if (!isElementVisible(element)) continue
      // Overlap filter: independent rows only — skip an element inside, or
      // containing, a row already taken (a locator matching both `li` and
      // its inner link takes the outer list item once).
      if (taken.some((row) => row.contains(element) || element.contains(row))) continue
      taken.push(element)
      const headers = tableHeadersFor(element)
      const fields = fieldsFor(element, headers)
      // A table row's text is its CELLS joined with spaces (textContent would
      // run the cells together); a list item keeps its whole text.
      const text = fields !== undefined ? Object.values(fields).join(' ') : visibleText(element)
      const read = columns !== undefined ? cellsFor(element, columns) : undefined
      rows.push({
        text,
        ...(fields !== undefined ? { fields } : {}),
        ...(read !== undefined ? { cells: read.cells } : {}),
        ...(read !== undefined && read.ambiguous.length > 0 ? { ambiguous: read.ambiguous } : {}),
      })
    }
    return { ok: true, locatorIndex: index, matchedLocator: locator, rows, frameUrl }
  }
  return { ok: false, frameUrl }
}

/* ------------------------------------------------------------------ */
/* Event application                                                   */
/* ------------------------------------------------------------------ */

export interface EventApplied {
  ok: boolean
  error?: string
  /** The element is a clear payment button of this name, so it was not clicked. */
  paymentButton?: string
  /** With `paymentButton`: the words it reads now, to ask about. */
  paymentLabel?: string
}

function dispatch(el: Element, event: Event): void {
  el.dispatchEvent(event)
}

/**
 * Applies one plain DOM event to the resolved element. Semantics mirror the
 * engine's fake adapter so engine tests and this page side agree:
 * - `click` → `el.click()` (an untrusted but otherwise ordinary click); a
 *   link that would open a new tab opens in the same tab instead.
 * - `input` → focus, set the value, dispatch `input` (what a keystroke leaves behind).
 * - `change` → set the value (or the checked state for checkbox/radio, where
 *   the page's "field value" IS the checked state), then dispatch `change`.
 * - `submit` → `form.requestSubmit()` when the element belongs to a form,
 *   else a bare `submit` event.
 */
export function applyEvent(el: Element, event: PlainEvent, allowed: { payment?: string } = {}): EventApplied {
  try {
    switch (event.kind) {
      case 'click': {
        // Every click of a run and of the builder comes through here: the name is
        // read at the last moment, so a button that changed its name is seen.
        // Only the builder passes `payment`, once, after the user said yes to this one payment (decision 064).
        // The yes is for the words the button had then: one that reads otherwise now is not the one the user allowed.
        if (allowed.payment !== undefined) {
          const label = pressLabel(el)
          if (label !== allowed.payment) {
            return { ok: false, error: 'the words on the button changed, so it was not pressed', paymentButton: paymentButtonName(el) ?? label, paymentLabel: label }
          }
        }
        const paymentButton = allowed.payment !== undefined ? null : paymentButtonName(el)
        if (paymentButton !== null) return { ok: false, error: `“${paymentButton}” is a payment button, so it was not pressed`, paymentButton, paymentLabel: pressLabel(el) }
        // A link that opens a NEW tab/window (target="_blank" or a named
        // target) would leave the automation tab behind — and Chrome blocks
        // an untrusted click's popup anyway. Open it in THIS tab: the target
        // is switched to _self for the one click and restored right after
        // (the navigation's target is fixed at click time).
        const anchor = el.closest('a[href]')
        const target = anchor?.getAttribute('target') ?? null
        const retarget = anchor !== null && anchor !== undefined && target !== null && !['', '_self', '_top', '_parent'].includes(target.toLowerCase())
        if (retarget) anchor.setAttribute('target', '_self')
        try {
          if (el instanceof HTMLElement) {
            el.click()
          } else {
            dispatch(el, new MouseEvent('click', { bubbles: true, cancelable: true }))
          }
        } finally {
          if (retarget && target !== null) anchor.setAttribute('target', target)
        }
        return { ok: true }
      }
      case 'input': {
        if (el instanceof HTMLElement) el.focus()
        if (isField(el)) el.value = event.text
        dispatch(el, new Event('input', { bubbles: true }))
        return { ok: true }
      }
      case 'change': {
        if (el instanceof HTMLInputElement && (el.type.toLowerCase() === 'checkbox' || el.type.toLowerCase() === 'radio')) {
          // A checkbox's page value is its checked state; the fake adapter
          // lands the plain event's value in the field value either way.
          el.checked = event.value !== '' && event.value !== 'false' && event.value !== '0'
        } else if (isField(el)) {
          el.value = event.value
        }
        dispatch(el, new Event('change', { bubbles: true }))
        return { ok: true }
      }
      case 'submit': {
        const form = el.closest('form')
        if (form !== null && typeof form.requestSubmit === 'function') {
          form.requestSubmit()
          return { ok: true }
        }
        dispatch(form ?? el, new Event('submit', { bubbles: true, cancelable: true }))
        return { ok: true }
      }
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/* ------------------------------------------------------------------ */
/* Waiting                                                             */
/* ------------------------------------------------------------------ */

/** Injectable timer so tests drive the deadline (jsdom has a real one too). */
export interface InpageTimer {
  setTimeout(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const globalTimer: InpageTimer = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clear: (handle) => globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]),
}

export interface InpageWaitResult {
  met: boolean
  /** Only on a deadline timeout: the page never satisfied the checks. */
  timedOut?: boolean
  /** The observed field value for `fieldEquals` checks (page content — never logged). */
  observed?: string
}

function firstFieldValue(doc: Document): string | undefined {
  for (const el of deepQueryAll(doc, 'input, select, textarea')) {
    if (isField(el) && isElementVisible(el)) return el.value
  }
  return undefined
}

/** Evaluates every declared check against the CURRENT document state. */
function evaluateCheck(doc: Document, check: WaitCheck): InpageWaitResult {
  if (check.textVisible !== undefined) {
    const wanted = check.textVisible
    let found = false
    for (const el of deepQueryAll(doc, '*')) {
      if (!isElementVisible(el)) continue
      if ((el.textContent ?? '').includes(wanted)) {
        found = true
        break
      }
    }
    if (!found) return { met: false }
  }
  if (check.fieldEquals !== undefined) {
    // Page-level check: SOME visible field carries the expected value.
    let matched: string | undefined
    let any: string | undefined
    for (const el of deepQueryAll(doc, 'input, select, textarea')) {
      if (!isField(el) || !isElementVisible(el)) continue
      any ??= el.value
      if (el.value === check.fieldEquals) {
        matched = el.value
        break
      }
    }
    if (matched === undefined) return { met: false, ...(any !== undefined ? { observed: any } : {}) }
    return { met: true, observed: matched }
  }
  if (check.elementPresent !== undefined) {
    // Existence-style: hidden elements count (the locator library's opt-out).
    if (resolveLocator(check.elementPresent, doc, { includeHidden: true }) === null) return { met: false }
  }
  return {
    met: true,
    ...(check.fieldEquals !== undefined ? { observed: firstFieldValue(doc) } : {}),
  }
}

/**
 * Waits IN THE PAGE until every declared condition holds or `deadlineMs`
 * passes: evaluate immediately, then re-evaluate on MutationObserver
 * notifications. NEVER polls; resolves `{met:false, timedOut:true}` at the
 * deadline. A non-positive deadline evaluates once and answers at once.
 */
export function waitForInDocument(
  doc: Document,
  check: WaitCheck,
  deadlineMs: number,
  timer: InpageTimer = globalTimer,
): Promise<InpageWaitResult> {
  const first = evaluateCheck(doc, check)
  if (first.met || deadlineMs <= 0) {
    return Promise.resolve(
      first.met
        ? first
        : {
            met: false,
            timedOut: true,
            ...(first.observed !== undefined ? { observed: first.observed } : {}),
          },
    )
  }
  return new Promise<InpageWaitResult>((resolve) => {
    let settled = false
    const finish = (result: InpageWaitResult): void => {
      if (settled) return
      settled = true
      observer.disconnect()
      timer.clear(handle)
      resolve(result)
    }
    const observer = new MutationObserver(() => {
      const result = evaluateCheck(doc, check)
      if (result.met) finish(result)
    })
    observer.observe(doc, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
    const handle = timer.setTimeout(() => {
      const result = evaluateCheck(doc, check)
      finish(
        result.met
          ? result
          : {
              met: false,
              timedOut: true,
              ...(result.observed !== undefined ? { observed: result.observed } : {}),
            },
      )
    }, deadlineMs)
  })
}

/* ------------------------------------------------------------------ */
/* Sign-in signal heuristic (task 6.1)                                 */
/* ------------------------------------------------------------------ */

/**
 * The wire shapes for the sign-in signal probe. They live here (not in
 * lib/protocol.ts) because the probe is an ADDITIVE command of the sign-in
 * flow, not part of the frozen adapter command set; the chrome adapter and
 * the content script import the types from this module.
 */
export interface SignInSignalProbe {
  present: boolean
  /** What matched (selectors/attributes — log-safe, never page content). */
  detail?: string
}

export type SignInProbeCommand = { type: 'has-sign-in-signal'; runId: string; stepId: string }

export type SignInProbeReply = {
  type: 'sign-in-signal-result'
  /** The replying frame's own URL (the adapter prefers the top frame's). */
  url: string
} & SignInSignalProbe

export function isSignInProbeCommand(value: unknown): value is SignInProbeCommand {
  if (typeof value !== 'object' || value === null) return false
  return (value as { type?: unknown }).type === 'has-sign-in-signal'
}

/** A visible password input is the strongest sign-in-form signal. */
function visiblePasswordField(doc: Document): Element | null {
  for (const el of deepQueryAll(doc, 'input[type="password"]')) {
    if (isElementVisible(el)) return el
  }
  return null
}

const SIGN_IN_AUTOCOMPLETE_HINTS = ['current-password', 'username', 'email'] as const
const SIGN_IN_FORM_NAME_RE = /login|signin|sign-in|log-in|logon|auth/i

/**
 * Does a form on the page LOOK like a sign-in form? Honest heuristic:
 * - a visible `input[type=password]`, or
 * - a visible username/email-ish field with a sign-in `autocomplete` hint
 *   (`current-password`, `username`, `email`), or
 * - any form whose action/id/name suggests sign-in (`login|signin|sign-in|auth`).
 *
 * Deliberately coarse — the design tunes it on the soak sites (decision 10).
 * A false signal costs one needless sign-in request; a missed signal fails
 * the run loudly with a broken-page report, so the bias is towards matching.
 */
export function hasSignInSignalInDocument(doc: Document): SignInSignalProbe {
  const password = visiblePasswordField(doc)
  if (password !== null) {
    return { present: true, detail: 'visible input[type=password]' }
  }

  for (const el of deepQueryAll(doc, 'input, textarea')) {
    if (!isElementVisible(el)) continue
    const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase()
    if (autocomplete === '' || autocomplete === 'off') continue
    if ((SIGN_IN_AUTOCOMPLETE_HINTS as readonly string[]).some((hint) => autocomplete.includes(hint))) {
      return { present: true, detail: `field with autocomplete="${autocomplete}"` }
    }
  }

  for (const form of deepQueryAll(doc, 'form')) {
    const action = form.getAttribute('action') ?? ''
    const id = form.getAttribute('id') ?? ''
    const name = form.getAttribute('name') ?? ''
    for (const [attr, value] of [
      ['action', action],
      ['id', id],
      ['name', name],
    ] as const) {
      if (value !== '' && SIGN_IN_FORM_NAME_RE.test(value)) {
        return { present: true, detail: `form ${attr} suggests sign-in` }
      }
    }
  }

  return { present: false }
}

/* ------------------------------------------------------------------ */
/* Captcha heuristic                                                   */
/* ------------------------------------------------------------------ */

export interface CaptchaProbe {
  present: boolean
  /** What matched (selectors/labels — safe for the run log). */
  matched: string[]
}

const CAPTCHA_SCRIPT_PATTERNS: ReadonlyArray<{ pattern: string; label: string }> = [
  { pattern: 'recaptcha', label: 'script[src*="recaptcha"] / iframe[src*="recaptcha"]' },
  { pattern: 'hcaptcha.com', label: 'script[src*="hcaptcha.com"] / iframe[src*="hcaptcha.com"]' },
  { pattern: 'challenges.cloudflare.com/turnstile', label: 'turnstile script/iframe' },
]

function attributeMentionsCaptcha(el: Element): string | null {
  const id = el.getAttribute('id') ?? ''
  if (id.toLowerCase().includes('captcha')) return `[id*="captcha"] → #${id}`
  const classNames = el.getAttribute('class') ?? ''
  for (const cls of classNames.split(/\s+/)) {
    if (cls.toLowerCase().includes('captcha')) return `[class*="captcha"] → .${cls}`
  }
  const label = el.getAttribute('aria-label') ?? ''
  if (label.toLowerCase().includes('captcha')) return `[aria-label*="captcha"]`
  const testId = el.getAttribute('data-testid') ?? ''
  if (testId.toLowerCase().includes('captcha')) return `[data-testid*="captcha"]`
  return null
}

function visibleRobotText(doc: Document): string | null {
  for (const el of deepQueryAll(doc, '*')) {
    if (!isElementVisible(el)) continue
    const text = (el.textContent ?? '').toLowerCase()
    if (text.includes("i'm not a robot") || text.includes('i’m not a robot')) {
      return 'text: "I\'m not a robot"'
    }
  }
  return null
}

/**
 * Honest captcha probe (task 3.10): provider script/iframe sources, elements
 * with `captcha` in id/class/aria-label/data-testid, or a visible
 * "I'm not a robot" label. Returns what matched so the run log can record
 * the reason; never solves or interacts with the challenge.
 */
export function isCaptchaPresentInDocument(doc: Document): CaptchaProbe {
  const matched: string[] = []
  for (const el of deepQueryAll(doc, 'script[src], iframe[src]')) {
    const src = el.getAttribute('src') ?? ''
    for (const { pattern, label } of CAPTCHA_SCRIPT_PATTERNS) {
      if (src.toLowerCase().includes(pattern) && !matched.includes(label)) matched.push(label)
    }
  }
  for (const el of deepQueryAll(doc, '[id], [class], [aria-label], [data-testid]')) {
    const hit = attributeMentionsCaptcha(el)
    if (hit !== null && !matched.includes(hit)) matched.push(hit)
  }
  const robot = visibleRobotText(doc)
  if (robot !== null) matched.push(robot)
  return { present: matched.length > 0, matched }
}

/* ------------------------------------------------------------------ */
/* Download commands (task group 7)                                    */
/*                                                                     */
/* Wire shapes for the download machinery. They live here (not in      */
/* lib/protocol.ts) following the sign-in probe precedent: additive    */
/* commands outside the frozen adapter command set, typed in the same  */
/* module as their page-side implementations; the chrome adapter adds  */
/* them to its internal command union.                                 */
/* ------------------------------------------------------------------ */

/** Resolve the download step's target content-side and classify it (task 7.4). */
export type DownloadCommand =
  | { type: 'resolve-download-target'; runId: string; stepId: string; locators: readonly string[] }
  /** Same-origin GET with the page's session; the bytes come back base64 (task 7.1). */
  | { type: 'fetch-download-url'; runId: string; stepId: string; url: string }
  /** Start forwarding MAIN-world blob captures tagged with this arm id (task 7.2). */
  | { type: 'arm-blob-catch'; runId: string; stepId: string; armId: string }
  /** Stop forwarding (the arm settled or lost the race). */
  | { type: 'disarm-blob-catch'; runId: string; stepId: string; armId: string }

export type DownloadReply =
  | {
      type: 'download-target-result'
      matched: boolean
      /**
       * True only for a PLAIN-LINK anchor (A[href] that is not
       * javascript:/# and whose path looks file-like, or carries a
       * `download` attribute) — the honest heuristic of task 7.1.
       */
      isPlainLink: boolean
      /** The absolute href, when the element carries one. */
      href?: string
      /** The anchor's `download` attribute or href basename, when known. */
      suggestedName?: string
      /** Log-safe heuristic reason (never page content). */
      detail?: string
      frameUrl?: string
    }
  | { type: 'download-fetch-result'; ok: true; bytesBase64: string; mime: string; byteLength: number }
  | { type: 'download-fetch-result'; ok: false; error: string; status?: number }
  | { type: 'download-blob-catch-result'; ok: boolean; error?: string }

export function isDownloadCommand(value: unknown): value is DownloadCommand {
  if (typeof value !== 'object' || value === null) return false
  const type = (value as { type?: unknown }).type
  return (
    type === 'resolve-download-target' ||
    type === 'fetch-download-url' ||
    type === 'arm-blob-catch' ||
    type === 'disarm-blob-catch'
  )
}

/** Spontaneous report: the isolated script forwards one MAIN-world blob capture (task 7.2). */
export interface BlobCapturedReport {
  type: 'download-blob-captured'
  armId: string
  bytesBase64: string
  mime: string
  byteLength: number
}

export function isBlobCapturedReport(value: unknown): value is BlobCapturedReport {
  if (typeof value !== 'object' || value === null) return false
  return (value as { type?: unknown }).type === 'download-blob-captured'
}

/* ------------------------------------------------------------------ */
/* An item's own address (a click step with `open: "address"`)         */
/* Additive command, like the download commands above.                 */
/* ------------------------------------------------------------------ */

export type LinkAddressCommand = { type: 'link-address'; runId: string; stepId: string; locator: string; within?: WithinScopeWire }
export type LinkAddressReply = { type: 'link-address-result'; address: string | null; frameUrl?: string }

export function isLinkAddressCommand(value: unknown): value is LinkAddressCommand {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'link-address'
}

/**
 * The web address of the link the element is in (its closest `a[href]`), else
 * of the only `a[href]` inside it. Null when there is none, when several links
 * are inside, or when the link loads no web page (`#`, `javascript:`, …).
 */
export function linkAddressOfElement(element: Element): string | null {
  let anchor: Element | null = element.closest('a[href]')
  if (anchor === null) {
    const inside = element.querySelectorAll('a[href]')
    anchor = inside.length === 1 ? (inside[0] ?? null) : null
  }
  if (!(anchor instanceof HTMLAnchorElement)) return null
  const written = (anchor.getAttribute('href') ?? '').trim()
  if (written === '' || written === '#') return null
  return anchor.protocol === 'https:' || anchor.protocol === 'http:' ? anchor.href : null
}

/** Finds the element exactly as `dispatch-event` does, and reads its link address. Nothing is clicked. */
export function readLinkAddressInDocument(doc: Document, locator: string, within?: WithinScopeWire): string | null {
  let root: ParentNode = doc
  if (within !== undefined) {
    const scope = resolveWithin(within, doc)
    if (!scope.ok) return null
    root = scope.container
  }
  const element = resolveLocator(locator, root)?.element
  return element === undefined || element === null ? null : linkAddressOfElement(element)
}

/* ------------------------------------------------------------------ */
/* fetch method (task 7.1)                                             */
/* ------------------------------------------------------------------ */

export type FetchInPageResult =
  { ok: true; bytesBase64: string; mime: string; byteLength: number } | { ok: false; error: string; status?: number }

/** Injectable fetch so jsdom tests need no network. */
export type FetchLike = (
  input: string,
  init?: { credentials?: RequestCredentials; redirect?: 'follow' },
) => Promise<Response>

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

/** The page's origin from the document base (jsdom-created docs have no defaultView; baseURI works in both worlds). */
function originOfBase(doc: Document): string | undefined {
  try {
    const origin = new URL(doc.baseURI).origin
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
}

/**
 * The fetch method's page-side half (task 7.1): a same-origin GET with
 * `credentials: 'include'`, riding the PAGE's session (its cookies), because
 * the service worker has neither the session nor the origin. Cross-origin
 * hrefs are refused here — the extension never becomes a cross-site proxy.
 */
export async function fetchUrlInPage(
  url: string,
  doFetch: FetchLike = globalThis.fetch.bind(globalThis),
  doc: Document = document,
): Promise<FetchInPageResult> {
  let parsed: URL
  try {
    parsed = new URL(url, doc.baseURI)
  } catch {
    return { ok: false, error: 'the href is not a parseable URL' }
  }
  const pageOrigin = originOfBase(doc)
  if (pageOrigin !== undefined && parsed.origin !== pageOrigin) {
    return {
      ok: false,
      error: `the href points at another origin (${parsed.origin}); the fetch method captures same-origin links only`,
    }
  }
  let response: Response
  try {
    response = await doFetch(parsed.href, { credentials: 'include', redirect: 'follow' })
  } catch (error) {
    return {
      ok: false,
      error: `the page fetch failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!response.ok) {
    return {
      ok: false,
      error: `the server answered ${response.status} ${response.statusText}`,
      status: response.status,
    }
  }
  try {
    const bytes = new Uint8Array(await response.arrayBuffer())
    return {
      ok: true,
      bytesBase64: bytesToBase64(bytes),
      mime: response.headers.get('content-type') ?? 'application/octet-stream',
      byteLength: bytes.length,
    }
  } catch (error) {
    return {
      ok: false,
      error: `reading the response body failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/* ------------------------------------------------------------------ */
/* save_page serialization (task 7.7)                                  */
/*                                                                     */
/* Wire shapes + the pure serializer for the save_page step. Like the  */
/* sign-in probe and the download commands, the command types live     */
/* here (additive, outside the frozen adapter command set); the        */
/* chrome adapter adds them to its internal command union and the      */
/* content script answers them below the protocol guard.               */
/* ------------------------------------------------------------------ */

/**
 * Images at or under this many bytes are inlined as data URIs (documented
 * constant, task 7.7); BIGGER images keep their original src and are counted
 * as skipped — a snapshot that base64-inlines multi-megabyte screenshots
 * would balloon past what messaging and the downloads stack tolerate.
 */
export const INLINE_IMAGE_MAX_BYTES = 256 * 1024

/** Counters for the run log (log-safe: numbers only, never page content). */
export interface PageCaptureStats {
  /** Same-origin stylesheets replaced by an inline `<style>`. */
  stylesheetsInlined: number
  /** Stylesheets left as links: cross-origin or unparseable href. */
  stylesheetsKept: number
  /** Same-origin stylesheet fetches that failed (link kept). */
  stylesheetsFailed: number
  /** `@import` rules inside fetched CSS — best-effort skipped, counted. */
  importsSkipped: number
  /** Images inlined as data URIs (same-origin, at or under the cap). */
  imagesInlined: number
  /** Images left as-is: over the cap, cross-origin, or a failed fetch. */
  imagesSkipped: number
  /**
   * For `html` saves: `<script>` elements removed (v1 runs are read-only
   * snapshots). For `text` saves (fix-save-page-visible-text task 1.3): the
   * script/style/noscript/template elements the visible-text copy left out.
   */
  scriptsRemoved: number
  /**
   * fix-save-page-visible-text (task 1.3, design decision 4): elements the
   * text copy skipped because the page does not render them — the `hidden`
   * attribute, computed `display: none` or `visibility: hidden`. The
   * TOP-MOST skipped element counts (its descendants are never visited, so
   * they cannot double-count). 0 for `html` saves: the snapshot keeps
   * everything.
   */
  hiddenSkipped: number
  /**
   * fix-save-page-visible-text (task 1.3, design decision 4): cross-origin
   * (or unparseable-src) iframes the text copy skipped — their
   * contentDocument is never read. 0 for `html` saves: the snapshot keeps
   * the frame elements as they are.
   */
  framesSkipped: number
}

export type SerializePageResult =
  | { ok: true; kind: 'html'; html: string; mime: string; stats: PageCaptureStats }
  | { ok: true; kind: 'text'; text: string; mime: string; stats: PageCaptureStats }
  | { ok: false; error: string }

export type SavePageCommand = { type: 'save-page'; runId: string; stepId: string; kind: 'html' | 'text' }

export type SavePageReply =
  | { type: 'save-page-result'; ok: true; kind: 'html'; html: string; mime: string; stats: PageCaptureStats }
  | { type: 'save-page-result'; ok: true; kind: 'text'; text: string; mime: string; stats: PageCaptureStats }
  | { type: 'save-page-result'; ok: false; error: string }

export function isSavePageCommand(value: unknown): value is SavePageCommand {
  if (typeof value !== 'object' || value === null) return false
  return (value as { type?: unknown }).type === 'save-page'
}

/* ------------------------------------------------------------------ */
/* Visible-text extraction (fix-save-page-visible-text tasks 1.2/1.3)   */
/*                                                                     */
/* The walker IS the specification (design decision 1): the same rules  */
/* run in Chrome (as the fallback around shadow roots and frames) and   */
/* in the jsdom unit tests. Chrome additionally takes `innerText` per   */
/* clean subtree — see the capability probe below.                      */
/* ------------------------------------------------------------------ */

/** Elements whose CONTENT is never visible page text; each counts in `scriptsRemoved`. */
const UNRENDERED_TAGS: ReadonlySet<string> = new Set(['script', 'style', 'noscript', 'template'])

/**
 * Block-level elements: a newline before AND after (design decision 1).
 * The pinned set from the design — inline elements (`span`, `strong`, `a`,
 * `br` handled separately) contribute no line breaks of their own, so a
 * paragraph's line stays one line.
 */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
])

/**
 * Rendered-text capability (task 1.3, design decision 1): Chrome implements
 * `Element.prototype.checkVisibility` (105+), jsdom does not. This is the
 * honest jsdom/Chrome switch, NOT a user option — when true, the walker
 * answers clean subtrees with one `innerText` call each (innerText also
 * handles CSS the walker cannot); when false, the walker's own rules decide
 * everything, which is what the unit tests pin.
 */
function renderedTextAvailable(doc: Document): boolean {
  return typeof doc.defaultView?.Element?.prototype?.checkVisibility === 'function'
}

/**
 * A subtree whose shadow-including descendants hold NO shadow hosts and NO
 * iframes ("clean"): in Chrome its rendered text is exactly one `innerText`
 * call. The element ITSELF is checked first — `querySelectorAll` cannot see
 * into shadow roots (or template content), so a light-empty shadow host
 * would otherwise look clean and innerText (which must not be trusted to
 * pierce roots) would silently drop the shadow's text. Shadow roots and
 * iframes are never inside a clean subtree by construction, so their
 * content arrives only through the structural recursion — no double-count
 * regardless of whether Chrome's innerText pierces shadow roots.
 */
function isCleanSubtree(el: Element): boolean {
  if (el.shadowRoot !== null) return false
  for (const inner of Array.from(el.querySelectorAll('*'))) {
    if (inner.tagName === 'IFRAME') return false
    if (inner.shadowRoot !== null) return false
  }
  return true
}

/**
 * An element the page does not render (design decision 1): the `hidden`
 * attribute, computed `display: none`, or computed `visibility: hidden`.
 * Without a view (jsdom documents created outside a browsing context answer
 * `''` for every computed value) only the attribute rule applies — the
 * fixture unit tests therefore build inside the live jsdom document, which
 * is exactly where a real page sits (its window always exists).
 */
function isNotRendered(el: Element, view: Window | null): boolean {
  if (el.hasAttribute('hidden')) return true
  if (view === null || typeof view.getComputedStyle !== 'function') return false
  const style = view.getComputedStyle(el)
  return style.display === 'none' || style.visibility === 'hidden'
}

/**
 * Same-origin check BY URL (design decision 1): resolve the `src` attribute
 * against the document base; an empty or `about:` src counts as same-origin
 * (about:blank inherits the parent origin), anything else must parse AND
 * match the page origin (the `originOfBase` pattern). Unparseable srcs
 * count as cross-origin — the walker never touches a contentDocument it
 * cannot vouch for.
 */
function isSameOriginFrame(frame: Element, doc: Document): boolean {
  const src = frame.getAttribute('src') ?? ''
  if (src === '' || src.startsWith('about:')) return true
  let absolute: URL
  try {
    absolute = new URL(src, doc.baseURI)
  } catch {
    return false
  }
  const pageOrigin = originOfBase(doc)
  return pageOrigin !== undefined && absolute.origin === pageOrigin
}

/**
 * The final pipeline on the assembled raw string (design decision 1):
 * collapse whitespace runs EXCLUDING newlines, strip spaces around
 * newlines, collapse runs of 3+ newlines to two (adjacent block markers
 * become ONE blank line between blocks), trim.
 */
function finishVisibleText(raw: string): string {
  return raw
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[^\S\n]*\n[^\S\n]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface VisibleTextExtraction {
  text: string
  stats: PageCaptureStats
}

/**
 * The visible-text walker (fix-save-page-visible-text task 1.2, design
 * decision 1) — the SPECIFICATION for `kind: 'text'` saves:
 *
 * - skip `script`/`style`/`noscript`/`template` → `scriptsRemoved`;
 * - skip elements the page does not render (the `hidden` attribute,
 *   computed `display: none` or `visibility: hidden`) → `hiddenSkipped`,
 *   TOP-MOST only (no recursion, so descendants cannot double-count);
 * - `br` → one newline; block-level elements (`BLOCK_TAGS`) → a newline
 *   before AND after;
 * - text nodes → their raw text (the pipeline handles whitespace);
 * - open shadow roots → the shadow's children are visited IN PLACE at the
 *   element, before the element's light-DOM children;
 * - same-origin iframes → treated as a block and their contentDocument's
 *   body children are visited; cross-origin (or unparseable-src) iframes →
 *   `framesSkipped`, never read.
 *
 * In Chrome (capability probe true) the walker changes ONE thing: a subtree
 * with no shadow hosts and no iframes answers with a single `innerText`
 * call instead of descending into text nodes — for a fully clean body that
 * is literally `body.innerText`. Chrome's innerText emits one newline per
 * rendered line, the walker a blank line between blocks: same content
 * lines, different rhythm — "identical in meaning" (design decision 1).
 * The result carries the document title (then a blank line) before the
 * body text; no body means an empty body.
 */
export function extractVisibleText(doc: Document): VisibleTextExtraction {
  const stats: PageCaptureStats = {
    stylesheetsInlined: 0,
    stylesheetsKept: 0,
    stylesheetsFailed: 0,
    importsSkipped: 0,
    imagesInlined: 0,
    imagesSkipped: 0,
    scriptsRemoved: 0,
    hiddenSkipped: 0,
    framesSkipped: 0,
  }
  const parts: string[] = []
  const innerTextWorld = renderedTextAvailable(doc)
  const visit = (parent: ParentNode, view: Window | null): void => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === node.TEXT_NODE) {
        parts.push(node.nodeValue ?? '')
        continue
      }
      if (node.nodeType !== node.ELEMENT_NODE) continue
      const el = node as Element
      const tag = el.tagName.toLowerCase()
      // Exclusion checks BEFORE the fast path, exactly as in the walker.
      if (UNRENDERED_TAGS.has(tag)) {
        stats.scriptsRemoved++
        continue
      }
      if (isNotRendered(el, view)) {
        stats.hiddenSkipped++
        continue
      }
      if (tag === 'br') {
        parts.push('\n')
        continue
      }
      const block = BLOCK_TAGS.has(tag)
      if (block) parts.push('\n')
      if (tag === 'iframe') {
        // Design decision 2: frames are appended in document order, as a
        // block. Cross-origin content is never read.
        if (isSameOriginFrame(el, doc)) {
          const frameDoc = (el as HTMLIFrameElement).contentDocument
          if (frameDoc !== null && frameDoc.body !== null) {
            visit(frameDoc.body, frameDoc.defaultView ?? view)
          } else if (frameDoc === null) {
            // Same-origin by its src, but its document is unreadable (it
            // navigated to another origin, or it is sandboxed): left out,
            // and counted like any other frame the copy could not include.
            stats.framesSkipped++
          }
        } else {
          stats.framesSkipped++
        }
      } else if (innerTextWorld && isCleanSubtree(el)) {
        // Chrome fast path (task 1.3): one rendered-text call for a clean
        // subtree — it also sees CSS-driven visibility the walker cannot.
        parts.push((el as HTMLElement).innerText ?? '')
      } else {
        const shadowRoot = el.shadowRoot
        if (shadowRoot !== null) visit(shadowRoot, view)
        visit(el, view)
      }
      if (block) parts.push('\n')
    }
  }
  const body = doc.body
  if (body !== null) {
    if (innerTextWorld && isCleanSubtree(body)) {
      // Whole-document fast path (task 1.3): a body with no shadow hosts
      // and no iframes is one innerText call for the entire page.
      parts.push(body.innerText)
    } else {
      visit(body, doc.defaultView)
    }
  }
  const title = (doc.title ?? '').trim()
  const text = finishVisibleText(parts.join(''))
  return { text: title === '' ? text : `${title}\n\n${text}`, stats }
}

export interface SerializePageOptions {
  /** Injectable fetch (same shape as `fetchUrlInPage`'s); jsdom tests inject a fake. */
  fetch?: FetchLike
  /** Inline-image cap override (tests shrink the documented constant). */
  imageCapBytes?: number
}

/**
 * Same-origin check against the page's own origin (jsdom-created docs have
 * no defaultView; baseURI works in both worlds). `undefined` = no origin
 * (about:blank-style) → nothing is inlined, everything is counted honestly.
 */
function isSameOrigin(absolute: URL, pageOrigin: string | undefined): boolean {
  return pageOrigin !== undefined && absolute.origin === pageOrigin
}

/**
 * The save_page serializer (task 7.7, CLEAN-ROOM: written for this project,
 * no third-party page-downloader code). Runs in the page's ISOLATED world on
 * a CLONE of the live document — the page itself is never mutated.
 *
 * - `html`: a styled single-file snapshot. Every same-origin
 *   `<link rel="stylesheet">` is fetched (credentials included) and replaced
 *   by an inline `<style>`; `@import` rules inside fetched CSS are
 *   best-effort SKIPPED and counted (resolving them recursively is not worth
 *   the round-trips). `<img src>` is inlined as a data URI only at or under
 *   INLINE_IMAGE_MAX_BYTES — bigger images keep their original src (counted
 *   as skipped), as do cross-origin and unfetchable images. `<script>`
 *   elements are REMOVED: v1 runs are read-only snapshots, and a saved page
 *   must not execute code when reopened. Everything else stays intact.
 * - `text`: the page's VISIBLE text (fix-save-page-visible-text, design
 *   decision 1) — the title, then the rendered body text with line breaks
 *   at block boundaries. Script/style/noscript/template contents and
 *   elements the page does not render are left out (counted in `stats`);
 *   open shadow roots and same-origin iframes are included in document
 *   order, cross-origin frames skipped and counted. Two worlds, one
 *   meaning: in Chrome the walker answers clean subtrees with `innerText`
 *   (one newline per rendered line), in jsdom tests its own DOM-walk rules
 *   emit a blank line between blocks — same content lines, different
 *   rhythm. See `extractVisibleText` for the full rule set.
 */
export async function serializePageInDocument(
  doc: Document,
  kind: 'html' | 'text',
  opts: SerializePageOptions = {},
): Promise<SerializePageResult> {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis)
  const cap = opts.imageCapBytes ?? INLINE_IMAGE_MAX_BYTES

  if (kind === 'text') {
    const { text, stats } = extractVisibleText(doc)
    return { ok: true, kind: 'text', text, mime: 'text/plain', stats }
  }

  const pageOrigin = originOfBase(doc)
  const stats: PageCaptureStats = {
    stylesheetsInlined: 0,
    stylesheetsKept: 0,
    stylesheetsFailed: 0,
    importsSkipped: 0,
    imagesInlined: 0,
    imagesSkipped: 0,
    scriptsRemoved: 0,
    // fix-save-page-visible-text (task 1.3): the html snapshot keeps every
    // element, so nothing is hidden-skipped or frame-skipped — the zeros
    // ride every capture so the step log has one stats shape for both kinds.
    hiddenSkipped: 0,
    framesSkipped: 0,
  }
  try {
    const root = doc.documentElement.cloneNode(true) as HTMLElement

    // Scripts off: a saved snapshot must not run code when reopened.
    for (const script of Array.from(root.querySelectorAll('script'))) {
      script.remove()
      stats.scriptsRemoved++
    }

    // Stylesheets: same-origin links become inline <style> blocks.
    for (const link of Array.from(root.querySelectorAll('link[rel~="stylesheet"][href]'))) {
      let absolute: URL | null = null
      try {
        absolute = new URL(link.getAttribute('href') ?? '', doc.baseURI)
      } catch {
        absolute = null
      }
      if (absolute === null || !isSameOrigin(absolute, pageOrigin)) {
        stats.stylesheetsKept++
        continue
      }
      try {
        const response = await doFetch(absolute.href, {
          credentials: 'include',
          redirect: 'follow',
        })
        if (!response.ok) {
          stats.stylesheetsFailed++
          continue
        }
        const css = await response.text()
        stats.importsSkipped += (css.match(/@import\b/g) ?? []).length
        const style = doc.createElement('style')
        style.textContent = css
        link.replaceWith(style)
        stats.stylesheetsInlined++
      } catch {
        stats.stylesheetsFailed++
      }
    }

    // Images: same-origin and at or under the cap become data URIs.
    for (const img of Array.from(root.querySelectorAll('img[src]'))) {
      let absolute: URL | null = null
      try {
        absolute = new URL(img.getAttribute('src') ?? '', doc.baseURI)
      } catch {
        absolute = null
      }
      // Already self-contained srcs (data:) stay untouched, uncounted.
      if (absolute === null || absolute.protocol === 'data:') continue
      if (!isSameOrigin(absolute, pageOrigin)) {
        stats.imagesSkipped++
        continue
      }
      try {
        const response = await doFetch(absolute.href, {
          credentials: 'include',
          redirect: 'follow',
        })
        if (!response.ok) {
          stats.imagesSkipped++
          continue
        }
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (bytes.length > cap) {
          stats.imagesSkipped++
          continue
        }
        const mime = response.headers.get('content-type') ?? 'application/octet-stream'
        img.setAttribute('src', `data:${mime};base64,${bytesToBase64(bytes)}`)
        stats.imagesInlined++
      } catch {
        stats.imagesSkipped++
      }
    }

    const doctype = doc.doctype !== null ? `<!DOCTYPE html>\n` : ''
    return {
      ok: true,
      kind: 'html',
      html: `${doctype}${root.outerHTML}`,
      mime: 'text/html',
      stats,
    }
  } catch (error) {
    return {
      ok: false,
      error: `serializing the page failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/* ------------------------------------------------------------------ */
/* Download-target classification (task 7.4)                           */
/* ------------------------------------------------------------------ */

export interface DownloadTargetResolution {
  matched: boolean
  isPlainLink: boolean
  href?: string
  suggestedName?: string
  detail?: string
}

/** Path looks file-like: a short alphanumeric extension after a dot. */
const FILE_LIKE_PATH = /\.(?:[A-Za-z0-9]{1,8})$/

/**
 * The arm-time method selection's page half (task 7.4): resolve the target
 * and answer whether it is a PLAIN LINK — an anchor with an href that is not
 * `javascript:`/`#`-based and whose path looks file-like, or that carries an
 * explicit `download` attribute. Honest heuristic: a link to an HTML page
 * that the server attaches via Content-Disposition is NOT detected (the
 * client cannot see the header) — such targets arm blob-catch + watch, and
 * the watcher catches the transfer. The `detail` names what matched (safe
 * for the run log).
 */
export function resolveDownloadTargetInDocument(doc: Document, locators: readonly string[]): DownloadTargetResolution {
  for (const locator of locators) {
    const match = resolveLocator(locator, doc)
    if (match === null) continue
    const el = match.element
    const base: DownloadTargetResolution = { matched: true, isPlainLink: false }
    if (el instanceof HTMLAnchorElement) {
      const raw = el.getAttribute('href') ?? ''
      if (raw === '' || raw.startsWith('#') || raw.toLowerCase().startsWith('javascript:')) {
        return {
          ...base,
          detail:
            raw === ''
              ? 'anchor without an href'
              : `anchor href (${raw.startsWith('#') ? 'fragment' : 'javascript:'}) is not a download link`,
        }
      }
      let absolute: URL
      try {
        absolute = new URL(raw, doc.baseURI)
      } catch {
        return { ...base, detail: 'anchor href is not a parseable URL' }
      }
      const downloadAttr = el.getAttribute('download')
      const fileLike = FILE_LIKE_PATH.test(absolute.pathname)
      if (downloadAttr !== null || fileLike) {
        const suggested = downloadAttr !== null && downloadAttr !== '' ? downloadAttr : absolute.pathname.split('/').pop()
        return {
          matched: true,
          isPlainLink: true,
          href: absolute.href,
          ...(suggested !== undefined && suggested !== '' ? { suggestedName: suggested } : {}),
          detail: downloadAttr !== null ? 'anchor with a download attribute' : 'anchor whose path looks file-like',
        }
      }
      return {
        ...base,
        href: absolute.href,
        detail: 'anchor, but the path does not look file-like and no download attribute is set',
      }
    }
    return { ...base, detail: `target is a <${el.tagName.toLowerCase()}>, not a plain link` }
  }
  return { matched: false, isPlainLink: false }
}
