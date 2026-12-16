/**
 * Pick mode (add-guided-builder task 2.4, design decision 5): while the user
 * is pointing from the panel, every pointer/keyboard event on the page is
 * captured and swallowed — the page NEVER receives the click — and the
 * element under the pointer becomes the selection the builder session picks
 * up (the recorder spec's "Pick mode selects without acting" requirement).
 *
 * Listener model (the store-review and interference story, design decision 5
 * and its risk table):
 * - Interception is registered ONLY while pick mode is on — created by
 *   `startPickMode`, removed by Esc, confirm, or `stop()` (the panel's
 *   "Stop pointing" button), always.
 * - The listeners sit on `window` with `{capture: true}` — the FIRST point of
 *   the event's propagation — and call `preventDefault()` and
 *   `stopImmediatePropagation()` on EVERY intercepted event, so no page
 *   handler (target, bubble or later capture) runs and no default action
 *   (navigation, focus, form submit) happens. Events inside shadow trees
 *   cross out through the host during capture natively, so interception and
 *   `composedPath()[0]` need no patching (same model as
 *   `recorder/captureContent.ts`, minus the passiveness — here stopping the
 *   page is the point).
 * - The intercepted set is exactly `pointerdown`, `mousedown`, `click` and
 *   `keydown`, plus `mouseover` (hover tracking) and `wheel` (widen/narrow),
 *   which are ours for the same reason while pointing.
 *
 * Selection model (documented choice, task 2.4): hover is tracked with
 * **`mouseover`** (NOT `pointerover`): it bubbles (so a window-capture
 * listener sees every element under real pointer movement), jsdom can
 * dispatch it in tests, Playwright's `mouse.move` fires it in real Chrome —
 * PointerEvent is the modern alternative but jsdom does not implement it.
 * The element under the pointer is the selection; a click (intercepted)
 * selects the clicked element AND confirms it (a click inside a widened
 * selection confirms the widened element); Arrow Up / wheel-up widens to the parent
 * (composed — crosses open shadow roots), Arrow Down / wheel-down narrows
 * back through a small stack of the elements widening walked over, Enter
 * confirms (`onPick(element)`), Esc cancels (`onCancel()` + full cleanup).
 *
 * Decoupled by contract: no imports from the outline modules (another
 * agent's files) and no imports at all — the overlay arrives as a structural
 * dependency, and the picked element's outline-id mapping is the builder
 * session's job (integration lands in a later task). Framework-free and
 * chrome-free, jsdom-testable; the e2e spec injects its transpiled source
 * (see overlay.ts's header).
 */

/// <reference lib="dom" />

/**
 * The overlay slice pick mode drives. Structural on purpose: the real
 * `createOverlay()` result from `overlay.ts` satisfies it, and pick mode
 * stays decoupled from that module.
 */
export interface PickModeOverlay {
  setPickHover(element: Element | null): void
  clear(): void
}

export interface PickModeDeps {
  /** The overlay whose pick-hover state mirrors the selection. */
  overlay: PickModeOverlay
  /** Enter (confirm) with the selected element. Pick mode has already stopped when this runs. */
  onPick(element: Element): void
  /** Esc. Pick mode has already stopped when this runs. */
  onCancel(): void
  /**
   * Keep pointing: a click reports the element through this callback and pick
   * mode STAYS ON (the page still gets nothing). Only Esc, Enter, a widened
   * confirm or `stop()` end it. Without it a click picks and ends, as before
   * (add-point-first-building 2.4).
   */
  onPointed?(element: Element): void
  /** Every selection change (hover, click, widen, narrow), and `null` when pick mode ends. */
  onHoverChange?(element: Element | null): void
  /** The document (default: the global `document`). */
  doc?: Document
  /** The window the capture listeners attach to (default: the document's view). */
  win?: Window & typeof globalThis
}

export interface PickModeHandle {
  /**
   * Ends pick mode at once: removes every listener, clears the hover
   * highlight. Idempotent. This is what the panel's "Stop pointing" button
   * calls — after it, events reach the page again untouched.
   */
  stop(): void
  /** Widen the selection to the parent element (Arrow Up / wheel-up). No-op at the root. */
  widen(): void
  /** Narrow back to the child widening walked over (Arrow Down / wheel-down). No-op with an empty stack. */
  narrow(): void
  /** Confirm the selection (Enter): stops pick mode, then `onPick(selected)`. No-op without a selection. */
  confirm(): void
  /** The current selection (test/e2e seam). */
  selected(): Element | null
}

/** The events whose delivery to the page pick mode swallows whole. */
const INTERCEPTED_TYPES = ['pointerdown', 'mousedown', 'click', 'keydown'] as const

export function startPickMode(deps: PickModeDeps): PickModeHandle {
  const doc = deps.doc ?? document
  const view = deps.win ?? (doc.defaultView as (Window & typeof globalThis) | null)
  if (view === undefined || view === null) {
    throw new Error('startPickMode: no window to attach the capture listeners to')
  }

  let stopped = false
  let selected: Element | null = null
  /** The elements widening walked over, most recent first — Arrow Down unwinds this. */
  const narrowedStack: Element[] = []

  /* -------------------------------------------------------------- */
  /* Selection                                                       */
  /* -------------------------------------------------------------- */

  function composedParentElement(el: Element): Element | null {
    const parent = el.parentElement
    if (parent !== null) return parent
    const parentNode = el.parentNode
    if (parentNode !== null && 'host' in parentNode) return (parentNode as ShadowRoot).host
    return null
  }

  /** True when `node` is `ancestor` or sits under it (crossing open shadow roots). */
  function composedContains(ancestor: Element, node: Element): boolean {
    let current: Element | null = node
    while (current !== null) {
      if (current === ancestor) return true
      current = composedParentElement(current)
    }
    return false
  }

  /** The real target of an event:`composedPath()[0]` when it is an element (shadow trees included). */
  function elementFromEvent(event: Event): Element | null {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : []
    for (const node of path) {
      if (node instanceof Element) return node
    }
    const target = event.target
    return target instanceof Element ? target : null
  }

  function select(element: Element): void {
    selected = element
    // A fresh hover/click is a new place: the widen walk's history is stale.
    narrowedStack.length = 0
    deps.overlay.setPickHover(element)
    deps.onHoverChange?.(element)
  }

  function widen(): void {
    if (stopped || selected === null) return
    const parent = composedParentElement(selected)
    if (parent === null) return
    narrowedStack.unshift(selected)
    selected = parent
    deps.overlay.setPickHover(parent)
    deps.onHoverChange?.(parent)
  }

  function narrow(): void {
    if (stopped) return
    const previous = narrowedStack.shift()
    if (previous === undefined) return
    selected = previous
    deps.overlay.setPickHover(previous)
    deps.onHoverChange?.(previous)
  }

  /* -------------------------------------------------------------- */
  /* The listeners                                                   */
  /* -------------------------------------------------------------- */

  /** The interceptor: swallow the event whole, then read it. */
  function intercept(event: Event): void {
    if (stopped) return
    // preventDefault FIRST: whatever the type, the page gets nothing — not
    // the handlers (stopImmediatePropagation, capture-phase window = first
    // in the propagation) and not the browser's default action either.
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.type === 'keydown') {
      handleKey(event as KeyboardEvent)
      return
    }
    if (event.type === 'click') {
      // A click SELECTS the element under the pointer (the recorder spec's
      // "Pointing at Delete" scenario) — it never reaches the page — and
      // CONFIRMS it: the panel tells the user to "click an element", so the
      // click is the pick (Enter stays as the keyboard path). A click inside
      // a selection the user widened keeps the widened element.
      const target = elementFromEvent(event)
      if (target === null) return
      if (selected === null || !composedContains(selected, target)) select(target)
      if (deps.onPointed !== undefined) {
        if (selected !== null) deps.onPointed(selected)
        return
      }
      confirm()
    }
  }

  function handleKey(event: KeyboardEvent): void {
    switch (event.key) {
      case 'ArrowUp':
        widen()
        return
      case 'ArrowDown':
        narrow()
        return
      case 'Enter':
        confirm()
        return
      case 'Escape':
        stop()
        deps.onCancel()
        return
      default:
        // Any other key stays swallowed (already prevented) but does nothing.
        return
    }
  }

  /** Hover tracking: `mouseover`, see the file header for the documented choice. */
  function onHover(event: Event): void {
    if (stopped) return
    event.preventDefault()
    event.stopImmediatePropagation()
    const target = elementFromEvent(event)
    if (target !== null && target !== selected) select(target)
  }

  /** Wheel: up widens, down narrows (the pointer resting on a deep element). */
  function onWheel(event: Event): void {
    if (stopped) return
    event.preventDefault()
    event.stopImmediatePropagation()
    const delta = (event as WheelEvent).deltaY
    if (delta < 0) widen()
    else if (delta > 0) narrow()
  }

  /* -------------------------------------------------------------- */
  /* Registration / teardown                                         */
  /* -------------------------------------------------------------- */

  const detachListeners: Array<() => void> = []

  // The interceptor: window, capture, NON-passive (preventDefault is the point).
  for (const type of INTERCEPTED_TYPES) {
    view.addEventListener(type, intercept, { capture: true })
    detachListeners.push(() => view.removeEventListener(type, intercept, { capture: true }))
  }
  view.addEventListener('mouseover', onHover, { capture: true })
  detachListeners.push(() => view.removeEventListener('mouseover', onHover, { capture: true }))
  view.addEventListener('wheel', onWheel, { capture: true })
  detachListeners.push(() => view.removeEventListener('wheel', onWheel, { capture: true }))

  function stop(): void {
    if (stopped) return
    stopped = true
    for (const detach of detachListeners) detach()
    detachListeners.length = 0
    selected = null
    narrowedStack.length = 0
    // Clear only pick mode's own visual — the overlay's other states (a
    // proposal, say) belong to the session, not to us.
    deps.overlay.setPickHover(null)
    deps.onHoverChange?.(null)
  }

  function confirm(): void {
    if (stopped || selected === null) return
    const picked = selected
    stop() // listeners off BEFORE onPick: the page is free again the moment the pick lands
    deps.onPick(picked)
  }

  return {
    stop,
    widen,
    narrow,
    confirm,
    selected: () => (stopped ? null : selected),
  }
}
