/**
 * The capture controller core (task 2.2, design decision 2).
 *
 * Framework-free and chrome-free: constructed over an injectable
 * `doc: Document`, a `send(action)` seam and the observer feed seam, so
 * unit tests drive it in jsdom and the WXT entrypoint
 * (`entrypoints/recorder-capture.ts`) is thin glue around it. One instance
 * runs per frame, in the page's ISOLATED world.
 *
 * Listeners — ALL passive, capture-phase only. The controller NEVER calls
 * `preventDefault` and NEVER calls `stopPropagation` (design risk #1:
 * capture must not change page behaviour), so every listener is registered
 * with `{ capture: true, passive: true }`.
 *
 * Shadow DOM (task 2.2, documented choice): the `attachShadow` patch is
 * FORBIDDEN (it would touch page-visible APIs from the isolated world and
 * break pages that attach closed roots differently). Instead every listener
 * sits on `document` with `capture: true` — capture-phase events dispatched
 * inside a shadow tree propagate OUT through the host to the document, and
 * `event.composedPath()` crosses shadow boundaries NATIVELY, so the real
 * target is `composedPath()[0]` no matter how many open/closed roots the
 * page opens. No patching, no polling, no scanning of open roots needed.
 * Locator counting sees shadow content because the interpreter's
 * `deepQueryAll` pierces open roots.
 *
 * What is captured (and what is deliberately NOT):
 * - click on button-ish targets (button, link, button-like inputs,
 *   role=button/link/tab/menuitem, and label clicks resolved to their
 *   control, deduplicated against the browser's synthesized control click).
 *   NOT captured: clicks on text fields, selects, checkboxes and radios —
 *   their meaningful action is the type/select/check event below, and a
 *   click step would double-toggle on replay.
 * - typing: `input` marks a text-like field dirty; the action is finalized
 *   with the FINAL field value on Enter, blur (via `focusout`) or `change`
 *   — whichever lands first; the dirty map deduplicates the rest.
 * - select: `change` on a `<select>` → kind 'select' with the value.
 * - check: `change` on checkbox/radio → kind 'check', value 'true'/'false'.
 *
 * Sensitive fields (task 2.7, design decision 6): password inputs and
 * password-autocomplete fields set `sensitive: true` and the RAW value is
 * OMITTED from the action — the password never leaves the page; the
 * session drops sensitive actions whole. Password values can therefore
 * never reach `mask.ts`.
 *
 * Sign-in suspension (task 2.10, design decision 10): checked at start and
 * again on every capture; while a sign-in page is showing, nothing is
 * emitted and the suspension is reported once; the resume is reported when
 * a capture finds the page no longer a sign-in page (an SPA can leave the
 * sign-in flow without a navigation, so this cannot be navigation-driven
 * alone).
 *
 * Observation window (task 2.5): each finished action is held
 * `observationWindowMs` (default 1200, injectable), then `dataSent` is set
 * from the observer feed via `isDataSendWithin` and the action is sent.
 * `stop()` flushes pending actions immediately.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { paymentButtonName } from '../content/paymentButton'
import type { CapturedAction } from './captureTypes'
import { computeLocatorCandidates } from './locators'
import { computeA11yContext, isSensitiveField } from './a11y'
import { isSignInPage } from './signInDetect'
import { deepQueryAll } from '@bwa/interpreter'
import { isDataSendWithin, DATA_SENT_WINDOW_MS, type DataSentFeedEvent } from './dataSent'

/** Escapes an id for use inside a quoted CSS attribute selector (mirrors the resolver's `cssEscape`). */
function cssEscapeId(id: string): string {
  const css = (globalThis as { CSS?: { escape?: (v: string) => string } }).CSS
  if (typeof css?.escape === 'function') return css.escape(id)
  return id.replace(/["\\]/g, '\\$&')
}

/** Injectable timer (tests drive the clock; production uses the globals). */
export interface CaptureTimer {
  setTimeout(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const defaultTimer: CaptureTimer = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clear: (handle) => globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]),
}

export interface CaptureControllerOptions {
  doc: Document
  /** Receives every finished action (the entrypoint wires this to the service worker). */
  send(action: CapturedAction): void
  /** Capture suspended on a sign-in page (the entrypoint sends `recorder-suspended`). */
  onSuspend?(info: { url: string }): void
  /** Capture resumed after the sign-in flow (the entrypoint sends `recorder-resumed`). */
  onResume?(info: { url: string; title?: string }): void
  /** Observation window per action in ms (default 1200). */
  observationWindowMs?: number
  timer?: CaptureTimer
  /** Injectable ISO clock. */
  now?: () => Date
  /** Injectable frame URL (jsdom-created documents have no `location`). */
  urlOf?: (doc: Document) => string
  /** Injectable frame title (default: the document title, absent when empty). */
  titleOf?: (doc: Document) => string | undefined
  /** Injectable sign-in probe (tests flip it; production uses the runner's signals). */
  isSignInPage?: (doc: Document) => boolean
  /** Injectable main-frame answer (default: this document's view is its own top). */
  isMainFrame?: () => boolean
}

export interface CaptureController {
  /** Registers the listeners and runs the initial sign-in check. */
  start(): void
  /** Removes all listeners, flushes pending actions, ignores later events. Idempotent. */
  stop(): void
  /** The observer feed seam: the entrypoint feeds parsed `bwa-recorder-observe` messages. */
  noteObserverEvent(event: DataSentFeedEvent): void
  /** Whether capture is currently suspended on a sign-in page. */
  isSuspended(): boolean
}

/** Fields whose keystrokes form a type action (excludes button-ish and file inputs). */
function isTextLikeField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLInputElement) {
    const type = el.type.toLowerCase()
    return !['button', 'submit', 'reset', 'image', 'file', 'checkbox', 'radio', 'hidden', 'range', 'color'].includes(type)
  }
  return false
}

/** Button-ish click targets worth a click step. */
function isButtonLike(el: Element): boolean {
  const tag = el.tagName.toLowerCase()
  if (tag === 'button') return true
  if (tag === 'a' && el.getAttribute('href') !== null) return true
  if (el instanceof HTMLInputElement) {
    const type = el.type.toLowerCase()
    return ['button', 'submit', 'reset', 'image'].includes(type)
  }
  const role = (el.getAttribute('role') ?? '').trim().toLowerCase()
  return ['button', 'link', 'tab', 'menuitem'].includes(role)
}

/** The composed-path target: `composedPath()[0]` crosses shadow boundaries natively. */
function eventElement(event: Event): Element | null {
  const composed = typeof event.composedPath === 'function' ? event.composedPath() : []
  for (const entry of composed) {
    // nodeType 1 = ELEMENT_NODE — realm-agnostic (instanceof would bind to
    // one realm's constructor and misread elements from other realms).
    if ('nodeType' in entry && (entry as { nodeType: unknown }).nodeType === 1) return entry as Element
  }
  return event.target instanceof Element ? event.target : null
}

export function createCaptureController(options: CaptureControllerOptions): CaptureController {
  const doc = options.doc
  const send = options.send
  const timer = options.timer ?? defaultTimer
  const observationWindowMs = options.observationWindowMs ?? DATA_SENT_WINDOW_MS
  const now = options.now ?? (() => new Date())
  const isSignIn = options.isSignInPage ?? isSignInPage
  const urlOf = options.urlOf ?? ((d: Document) => d.defaultView?.location.href ?? '')
  const titleOf = options.titleOf ?? ((d: Document) => {
    const title = d.title.trim()
    return title === '' ? undefined : title
  })
  const isMainFrame = options.isMainFrame ?? (() => (doc.defaultView !== null ? doc.defaultView.parent === doc.defaultView : true))

  let started = false
  let stopped = false
  let suspended = false
  const listeners: Array<{ type: string; fn: EventListener }> = []
  /** Actions in their observation window: timer handle → action. */
  const pending = new Map<unknown, CapturedAction>()
  const feed: DataSentFeedEvent[] = []
  /** Text-like fields the user typed into since their last finalizer. */
  const dirty = new Set<Element>()
  /** Click dedupe: label clicks and the browser's synthesized control click land within ms. */
  let lastClick: { el: Element; atMs: number } | null = null

  const url = (): string => urlOf(doc)

  function addListener(type: string, fn: EventListener): void {
    // PASSIVE + CAPTURE everywhere: capture never changes page behaviour
    // (design risk #1). Capture phase is also what makes composed-path
    // shadow-DOM targets work without any attachShadow access.
    doc.addEventListener(type, fn, { capture: true, passive: true })
    listeners.push({ type, fn })
  }

  /* ---------------------------------------------------------------- */
  /* Suspension (task 2.10)                                            */
  /* ---------------------------------------------------------------- */

  /** Re-evaluates the sign-in probe, reports transitions, answers whether capture is suspended. */
  function checkSuspension(): boolean {
    const signIn = isSignIn(doc)
    if (signIn && !suspended) {
      suspended = true
      options.onSuspend?.({ url: url() })
    } else if (!signIn && suspended) {
      suspended = false
      const title = titleOf(doc)
      options.onResume?.({ url: url(), ...(title !== undefined ? { title } : {}) })
    }
    return suspended
  }

  /* ---------------------------------------------------------------- */
  /* Action assembly and the observation window (task 2.5)             */
  /* ---------------------------------------------------------------- */

  function buildAction(kind: CapturedAction['kind'], target: Element, value: string | undefined): CapturedAction {
    const sensitive = isSensitiveField(target)
    const title = titleOf(doc)
    const action: CapturedAction = {
      kind,
      url: url(),
      ...(title !== undefined ? { title } : {}),
      mainFrame: isMainFrame(),
      locators: computeLocatorCandidates(doc, target),
      a11y: computeA11yContext(target),
      ...(kind === 'click' ? { paymentButton: paymentButtonName(target) !== null } : {}),
      sensitive,
      dataSent: false,
      at: now().toISOString(),
    }
    // RAW value for the session to mask (task 2.7) — except from sensitive
    // fields, where NO value ever leaves the page.
    if (!sensitive && value !== undefined) action.value = value
    return action
  }

  function holdAndSend(action: CapturedAction): void {
    const handle = timer.setTimeout(() => {
      pending.delete(handle)
      if (stopped) return // stop() flushed this action already
      action.dataSent = isDataSendWithin(feed, action.at, observationWindowMs)
      send(action)
    }, observationWindowMs)
    pending.set(handle, action)
  }

  function capture(kind: CapturedAction['kind'], target: Element, value: string | undefined, nowMs: number): void {
    if (stopped || !started) return
    // Checked on init and on every capture: a capture ON a sign-in page is
    // dropped; a capture that ENDS the suspension resumes reporting.
    if (checkSuspension()) return
    if (kind === 'click') {
      if (lastClick !== null && lastClick.el === target && nowMs - lastClick.atMs < 100) return
      lastClick = { el: target, atMs: nowMs }
    }
    holdAndSend(buildAction(kind, target, value))
  }

  /* ---------------------------------------------------------------- */
  /* Listeners                                                         */
  /* ---------------------------------------------------------------- */

  function onClick(event: Event): void {
    const el = eventElement(event)
    if (el === null) return
    const target = resolveClickTarget(el)
    if (target === null) return
    capture('click', target, undefined, now().getTime())
  }

  /** Climbs to the actionable target for a click (label clicks → their control). */
  function resolveClickTarget(el: Element): Element | null {
    let node: Element | null = el
    while (node !== null) {
      if (isButtonLike(node)) return node
      const tag = node.tagName.toLowerCase()
      // A label click activates its control: capture the CONTROL (and let
      // the dedupe window swallow the browser's synthesized control click).
      if (tag === 'label') {
        const control = labelControl(node)
        return control
      }
      // Fields whose meaningful action is type/select/check: no click step.
      if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement) {
        return null
      }
      node = node.parentElement
    }
    return null
  }

  function labelControl(label: Element): Element | null {
    const forId = label.getAttribute('for')
    if (forId !== null && forId !== '') {
      // Same id lookup the resolver uses (pierces open shadow roots).
      const control = deepQueryAll(doc, `[id="${cssEscapeId(forId)}"]`)[0]
      if (control !== undefined) return control
    }
    return label.querySelector('input, select, textarea, button')
  }

  function onInput(event: Event): void {
    const el = eventElement(event)
    if (el === null || !isTextLikeField(el)) return
    dirty.add(el)
  }

  function onKeydown(event: Event): void {
    if (!(event instanceof KeyboardEvent) || event.key !== 'Enter') return
    const el = eventElement(event)
    if (el === null || !dirty.has(el)) return
    finalizeType(el)
  }

  function onFocusout(event: Event): void {
    const el = eventElement(event)
    if (el === null || !dirty.has(el)) return
    finalizeType(el)
  }

  function finalizeType(el: Element): void {
    if (!isTextLikeField(el)) return
    dirty.delete(el)
    const value = el.value
    // An empty final value means nothing was left typed (typed-then-cleared
    // included) — nothing to replay, nothing to mask; skip honestly.
    if (value === '') return
    capture('type', el, value, now().getTime())
  }

  function onChange(event: Event): void {
    const el = eventElement(event)
    if (el === null) return
    if (el instanceof HTMLSelectElement) {
      capture('select', el, el.value, now().getTime())
      return
    }
    if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type.toLowerCase())) {
      capture('check', el, String(el.checked), now().getTime())
      return
    }
    if (isTextLikeField(el) && dirty.has(el)) finalizeType(el)
  }

  /* ---------------------------------------------------------------- */
  /* Controller                                                        */
  /* ---------------------------------------------------------------- */

  return {
    start(): void {
      if (started || stopped) return
      started = true
      addListener('click', onClick)
      addListener('input', onInput)
      addListener('keydown', onKeydown)
      addListener('focusout', onFocusout)
      addListener('change', onChange)
      checkSuspension()
    },

    noteObserverEvent(event: DataSentFeedEvent): void {
      feed.push(event)
      // Bound the feed: a long recording with chatty pages must not grow
      // it unboundedly; the window only ever looks at the recent tail.
      if (feed.length > 500) feed.splice(0, feed.length - 500)
    },

    isSuspended(): boolean {
      return suspended
    },

    stop(): void {
      if (stopped) return
      stopped = true
      for (const { type, fn } of listeners) {
        doc.removeEventListener(type, fn, { capture: true })
      }
      listeners.length = 0
      dirty.clear()
      // Flush pending actions with the feed as it stands: an honest answer
      // (the observation window was cut short), never a lost action.
      for (const [handle, action] of [...pending]) {
        timer.clear(handle)
        action.dataSent = isDataSendWithin(feed, action.at, observationWindowMs)
        send(action)
      }
      pending.clear()
    },
  }
}
