/**
 * The guided builder's overlay layer (add-guided-builder task 2.3, design
 * decision 5).
 *
 * ONE overlay host per frame: a fixed-position element with a CLOSED shadow
 * root (`attachShadow({mode: 'closed'})`) and `pointer-events: none` on the
 * host AND on everything drawn inside the shadow root. Every highlight is a
 * box drawn in the overlay layer from the target's `getBoundingClientRect()`
 * — the page's own elements are never touched: no inline styles, no classes,
 * no outline/box-shadow on the page element, nothing (the store-review and
 * "page layout unchanged" requirements; pinned by overlay.test.ts).
 *
 * Four states (a small state machine — each setter replaces the previous
 * state):
 *
 * 1. Pick hover  — 2px blue outline plus a label with role and name
 *                  ("button Reports").
 * 2. Proposal    — 3px amber outline, badge "Step N: <kind>", target scrolled
 *                  into view.
 * 3. Matches     — every match outlined and numbered, "N matches" label.
 * 4. Group       — the picked element in a solid outline, the others of its
 *                  group dashed, all numbered, "N similar" label; only what is
 *                  in the viewport is drawn (add-point-first-building 2.3).
 *
 * The host is a manual popover, shown again on every redraw that draws
 * something: a page's modal `<dialog>` and popovers are painted in the
 * browser's top layer, above any z-index, and the last one shown is on top.
 *
 * The layer redraws on scroll, resize and DOM mutation, throttled to
 * animation frames (requestAnimationFrame coalescing: at most one redraw
 * pending at a time).
 *
 * Framework-free and chrome-free (no `chrome.*`, no WXT imports): the
 * integration (builder session / content-script entrypoint) lands in a later
 * task and only ever calls this module's factory. jsdom-testable: jsdom has
 * no layout, so every box coordinate comes from the injectable `getRect`
 * (default `el.getBoundingClientRect()`; jsdom returns zeros) and the frame
 * scheduler is injectable so tests drive redraws synchronously.
 *
 * This module has ZERO imports by design: the e2e spec
 * (`e2e/tests/extension-pick-mode.spec.ts`) injects its transpiled source
 * into the page while the content-script wiring does not exist yet. Keep it
 * that way (pickMode.ts likewise).
 */

/// <reference lib="dom" />

/**
 * The box shape the overlay positions from. Structurally compatible with
 * DOMRect (real browsers) and with plain objects (jsdom has no DOMRect
 * layout; tests stub the source).
 */
export interface OverlayRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

/** The proposal state's label: the badge reads `Step ${step}: ${kind}`. */
export interface ProposalLabel {
  step: number
  kind: string
}

export interface OverlayDeps {
  /** The document the overlay lives in (default: the global `document`). */
  doc?: Document
  /**
   * Where a target's box comes from. Default `el.getBoundingClientRect()`.
   * jsdom returns zeros — tests inject a stub here.
   */
  getRect?: (element: Element) => OverlayRect
  /**
   * Frame scheduler: run the callback on a future animation frame and return
   * its cancel function. Default requestAnimationFrame with a `setTimeout`
   * fallback (jsdom without `pretendToBeVisual` has no rAF). Redraws are
   * coalesced through this — at most one pending redraw at a time.
   */
  scheduleFrame?: (fn: () => void) => () => void
  /**
   * How the proposal state brings its target into view. Default
   * `el.scrollIntoView({block: 'nearest'})`, guarded (jsdom has no
   * scrollIntoView); tests inject a recorder.
   */
  scrollIntoView?: (element: Element) => void
}

export interface Overlay {
  /** The one host element this overlay added to the document's body. */
  readonly host: HTMLElement
  /** Pick-mode hover: 2px blue outline + "role name" label. `null` clears just this state. */
  setPickHover(element: Element | null): void
  /** The AI's proposed target: 3px amber outline + "Step N: kind" badge, scrolled into view. */
  setProposal(element: Element, label: ProposalLabel): void
  /** Ambiguous target: every match outlined and numbered, "N matches" label. */
  setMultipleMatches(matches: Element[]): void
  /** The group being chosen: `picked` solid, `others` dashed, numbered in page order, one "N similar" label. */
  setGroup(picked: Element, others: readonly Element[], hover?: Element | null): void
  /** The element of the step being changed: a grey dashed ring that stays under every other state until `clear`. */
  setOld(element: Element | null): void
  /** Removes every visual (all states). */
  clear(): void
  /** Removes the host, the listeners and the observer. The document is overlay-free afterwards. Idempotent. */
  destroy(): void
  /**
   * Test/e2e seam: the CLOSED shadow root holding every visual node. A closed
   * root is unreachable from the page (`host.shadowRoot === null`), so the
   * factory keeps the reference for tests and the e2e spec.
   */
  debugShadowRoot(): ShadowRoot | null
}

/** Ring and label colours — distinct per state (recorder spec's overlay table). */
const PICK_HOVER_COLOR = '#1d4ed8' // blue
const PROPOSAL_COLOR = '#b45309' // amber
const GROUP_COLOR = '#0f766e' // teal: the group the user is choosing
const OLD_COLOR = '#4b5563' // grey: the element of the step being changed
const PICK_HOVER_BORDER_PX = 2
const PROPOSAL_BORDER_PX = 3

/** Above everything a page may reasonably stack. */
const OVERLAY_Z_INDEX = '2147483647'

const LABEL_FONT = 'system-ui, sans-serif'

/** Host/layer attribute — how tests and the e2e spec find OUR elements. */
export const OVERLAY_HOST_ATTRIBUTE = 'data-bwa-overlay-host'

/**
 * The implicit ARIA role for the overlay labels — compact MIRROR of
 * `recorder/a11y.ts`'s table (which itself mirrors the interpreter's role
 * table; keep the three in sync by comment). The overlay needs only the
 * hover/proposal label's role, not the full capture context, and must stay
 * import-free (see file header), hence the local table.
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
    case 'label':
      return null
    default:
      return null
  }
}

/** The explicit `role` attribute's first token, else the implicit role. */
function computedRole(el: Element): string | null {
  const explicit = el.getAttribute('role')
  if (explicit !== null && explicit.trim() !== '') return explicit.trim().split(/\s+/)[0] ?? null
  return implicitRole(el)
}

/** Collapses whitespace and trims — how names and labels compare. */
function norm(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/** A sensitive field: never surface its VALUE as the overlay's label (the recorder's rule, mirrored locally). */
function isSensitiveField(el: Element): boolean {
  if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'password') return true
  const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase()
  return autocomplete.split(/\s+/).some((token) => token === 'new-password' || token === 'current-password')
}

/** Label text cap (an overlay label, not a data store). */
const LABEL_MAX_LENGTH = 60

/**
 * The visible identity the overlay labels an element with: `role` (explicit
 * attribute's first token, else the implicit table) and `name` (aria-label →
 * aria-labelledby → alt → the control's current value unless sensitive →
 * own text). This is DISPLAY text the user compares against the page they
 * are looking at — the capture-side context (nearby text, masking semantics)
 * remains `recorder/a11y.ts`'s job.
 */
export function describeForOverlayLabel(el: Element): { role: string | null; name: string } {
  const role = computedRole(el)

  let name = el.getAttribute('aria-label') ?? ''
  if (name === '') {
    const labelledBy = el.getAttribute('aria-labelledby')
    if (labelledBy !== null) {
      for (const id of labelledBy.split(/\s+/)) {
        const referenced = id === '' ? null : el.ownerDocument.getElementById(id)
        if (referenced !== null) {
          name = norm(referenced.textContent)
          if (name !== '') break
        }
      }
    }
  }
  if (name === '' && el.tagName.toLowerCase() === 'img') name = el.getAttribute('alt') ?? ''
  if (
    name === '' &&
    !isSensitiveField(el) &&
    (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
  ) {
    name = norm(el.value)
  }
  if (name === '') name = norm(el.textContent)
  if (name.length > LABEL_MAX_LENGTH) name = `${name.slice(0, LABEL_MAX_LENGTH)}…`
  return { role, name }
}

/** The hover label's full text: "button Reports" (role first, name after). */
function hoverLabelText(el: Element): string {
  const { role, name } = describeForOverlayLabel(el)
  const roleText = role ?? el.tagName.toLowerCase()
  return name === '' ? roleText : `${roleText} ${name}`
}

/** Default frame scheduler: rAF, with a setTimeout fallback for jsdom. */
function defaultScheduleFrame(fn: () => void): () => void {
  const view = globalThis as { requestAnimationFrame?: (cb: () => void) => number }
  if (typeof view.requestAnimationFrame === 'function') {
    const handle = view.requestAnimationFrame(fn)
    return () => {
      ;(globalThis as { cancelAnimationFrame?: (handle: number) => void }).cancelAnimationFrame?.(handle)
    }
  }
  const timer = setTimeout(fn, 16)
  return () => clearTimeout(timer)
}

type OverlayState =
  | { kind: 'hover'; element: Element }
  | { kind: 'proposal'; element: Element; label: ProposalLabel }
  | { kind: 'matches'; elements: Element[] }
  | { kind: 'group'; picked: Element; others: Element[]; hover: Element | null }
  | null

export function createOverlay(deps: OverlayDeps = {}): Overlay {
  const doc = deps.doc ?? document

  // ONE overlay host per frame (design decision 5): refuse a second overlay
  // on the same document — the caller destroys the old one first. Our host
  // is findable in the light DOM by its attribute.
  const existing = doc.querySelectorAll(`[${OVERLAY_HOST_ATTRIBUTE}]`)
  if (existing.length > 0) {
    throw new Error(
      `createOverlay: this document already carries an overlay host (${existing.length} found); destroy the old overlay first — one overlay host per frame`,
    )
  }

  const getRect = deps.getRect ?? ((element: Element) => element.getBoundingClientRect() as unknown as OverlayRect)
  const scheduleFrame = deps.scheduleFrame ?? defaultScheduleFrame
  const scrollTargetIntoView =
    deps.scrollIntoView ??
    ((element: Element): void => {
      // jsdom has no scrollIntoView; a real browser always does.
      if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'nearest' })
    })

  const view = doc.defaultView
  if (view === null) throw new Error('createOverlay: the document has no view (window) to draw in')
  // Non-nullable alias for the hoisted helper functions (their bodies are
  // analyzed before the narrowing above reaches them).
  const win: Window = view

  /* -------------------------------------------------------------- */
  /* The host + the closed shadow root                               */
  /* -------------------------------------------------------------- */

  const host = doc.createElement('div')
  host.setAttribute(OVERLAY_HOST_ATTRIBUTE, '')
  const hostStyle = host.style
  // The host is ours; it never intercepts a pointer and never paints.
  hostStyle.setProperty('position', 'fixed')
  hostStyle.setProperty('left', '0')
  hostStyle.setProperty('top', '0')
  hostStyle.setProperty('width', '100%')
  hostStyle.setProperty('height', '100%')
  hostStyle.setProperty('margin', '0')
  hostStyle.setProperty('padding', '0')
  hostStyle.setProperty('border', 'none')
  hostStyle.setProperty('background', 'transparent')
  hostStyle.setProperty('pointer-events', 'none')
  hostStyle.setProperty('z-index', OVERLAY_Z_INDEX)
  // The browser's own popover style clips and recolours; ours must not.
  hostStyle.setProperty('overflow', 'visible')

  const shadowRoot: ShadowRoot = host.attachShadow({ mode: 'closed' })
  const layer = doc.createElement('div')
  layer.setAttribute('data-bwa-overlay-layer', '')
  const layerStyle = layer.style
  layerStyle.setProperty('position', 'fixed')
  layerStyle.setProperty('left', '0')
  layerStyle.setProperty('top', '0')
  layerStyle.setProperty('pointer-events', 'none')
  layerStyle.setProperty('font-family', LABEL_FONT)
  shadowRoot.appendChild(layer)

  ;(doc.body ?? doc.documentElement).appendChild(host)

  // No popover support (jsdom): the attribute stays off, or the host would be hidden.
  const topLayer = typeof host.showPopover === 'function'
  if (topLayer) host.setAttribute('popover', 'manual')
  let shown = false

  /** Puts the host above whatever the page has put in the top layer by now. */
  function raise(): void {
    if (!topLayer || !host.isConnected) return
    if (shown) host.hidePopover()
    host.showPopover()
    shown = true
  }

  /* -------------------------------------------------------------- */
  /* State + redraw (rAF-coalesced)                                  */
  /* -------------------------------------------------------------- */

  let state: OverlayState = null
  let old: Element | null = null
  let cancelPendingRedraw: (() => void) | null = null

  function requestRedraw(): void {
    if (cancelPendingRedraw !== null) return // one redraw per frame, whatever happened
    cancelPendingRedraw = scheduleFrame(() => {
      cancelPendingRedraw = null
      redraw()
    })
  }

  function redraw(): void {
    layer.textContent = '' // every visual node lives (only) here
    if (state !== null || old !== null) raise()
    if (old !== null && old.isConnected) {
      const rect = getRect(old)
      const ring = ringElement(rect, PROPOSAL_BORDER_PX, OLD_COLOR)
      ring.style.setProperty('border-style', 'dashed')
      ring.setAttribute('data-bwa-old', '')
      layer.appendChild(ring)
      layer.appendChild(labelElement('Used now', rect, OLD_COLOR))
    }
    if (state === null) return
    if (state.kind === 'hover') {
      drawSingleBox(state.element, PICK_HOVER_BORDER_PX, PICK_HOVER_COLOR, hoverLabelText(state.element))
    } else if (state.kind === 'proposal') {
      scrollTargetIntoView(state.element)
      drawSingleBox(
        state.element,
        PROPOSAL_BORDER_PX,
        PROPOSAL_COLOR,
        `Step ${state.label.step}: ${state.label.kind}`,
      )
    } else if (state.kind === 'group') {
      drawGroup(state.picked, state.others)
      if (state.hover !== null && isVisible(getRect(state.hover))) drawSingleBox(state.hover, PICK_HOVER_BORDER_PX, PICK_HOVER_COLOR, hoverLabelText(state.hover))
    } else {
      drawMatches(state.elements)
    }
  }

  /** True when any part of the box is in the viewport: a list of thousands draws only what is seen. */
  function isVisible(rect: OverlayRect): boolean {
    const height = typeof win.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : Infinity
    const width = typeof win.innerWidth === 'number' && win.innerWidth > 0 ? win.innerWidth : Infinity
    return rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width
  }

  /** The group: solid ring for the picked element, dashed for the rest, a number on each, one label. */
  function drawGroup(picked: Element, others: readonly Element[]): void {
    const all = [picked, ...others]
    let labelled = false
    all.forEach((element, index) => {
      const rect = getRect(element)
      if (!isVisible(rect)) return
      const ring = ringElement(rect, PROPOSAL_BORDER_PX, GROUP_COLOR)
      if (element !== picked) ring.style.setProperty('border-style', 'dashed')
      ring.setAttribute('data-bwa-group', element === picked ? 'picked' : 'other')
      layer.appendChild(ring)
      layer.appendChild(badgeElement(String(index + 1), rect, GROUP_COLOR))
      if (!labelled) {
        layer.appendChild(labelElement(`${all.length} similar`, rect, GROUP_COLOR))
        labelled = true
      }
    })
  }

  /** One ring + one label (the hover and proposal states' look). */
  function drawSingleBox(element: Element, borderPx: number, color: string, label: string): void {
    const rect = getRect(element)
    layer.appendChild(ringElement(rect, borderPx, color))
    layer.appendChild(labelElement(label, rect, color))
  }

  /** Every match ringed and numbered, one shared "N matches" label (the matches state). */
  function drawMatches(elements: Element[]): void {
    elements.forEach((element, index) => {
      const rect = getRect(element)
      layer.appendChild(ringElement(rect, PROPOSAL_BORDER_PX, PROPOSAL_COLOR))
      layer.appendChild(badgeElement(String(index + 1), rect, PROPOSAL_COLOR))
    })
    const first = elements[0]
    if (first !== undefined) {
      layer.appendChild(labelElement(`${elements.length} matches`, getRect(first), PROPOSAL_COLOR))
    }
  }

  /** A ring drawn STRICTLY OUTSIDE the target's rect (content-box border) — never on the page element. */
  function ringElement(rect: OverlayRect, borderPx: number, color: string): HTMLElement {
    const box = doc.createElement('div')
    box.setAttribute('data-bwa-box', '')
    const style = box.style
    // Longhand declarations (cssstyle, jsdom's CSS engine, does not expand
    // every shorthand — and tests assert on these).
    style.setProperty('position', 'fixed')
    style.setProperty('pointer-events', 'none')
    style.setProperty('box-sizing', 'content-box')
    style.setProperty('background-color', 'transparent')
    style.setProperty('border-width', `${borderPx}px`)
    style.setProperty('border-style', 'solid')
    style.setProperty('border-color', color)
    style.setProperty('border-radius', '2px')
    style.setProperty('left', `${rect.left - borderPx}px`)
    style.setProperty('top', `${rect.top - borderPx}px`)
    style.setProperty('width', `${rect.width}px`)
    style.setProperty('height', `${rect.height}px`)
    return box
  }

  /** The state's text label, under the ring (or above it when the viewport ends). */
  function labelElement(text: string, rect: OverlayRect, color: string): HTMLElement {
    const label = doc.createElement('div')
    label.setAttribute('data-bwa-label', '')
    label.textContent = text
    const style = label.style
    style.setProperty('position', 'fixed')
    style.setProperty('pointer-events', 'none')
    style.setProperty('background-color', color)
    style.setProperty('color', '#ffffff')
    style.setProperty('font-size', '12px')
    style.setProperty('line-height', '16px')
    style.setProperty('padding', '1px 6px')
    style.setProperty('white-space', 'nowrap')
    style.setProperty('max-width', '40em')
    style.setProperty('overflow', 'hidden')
    style.setProperty('text-overflow', 'ellipsis')
    const belowTop = rect.bottom + 4
    const labelHeight = 18 // font-size + padding, close enough for a clamp
    const viewportHeight = typeof win.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : null
    const top =
      viewportHeight !== null && belowTop + labelHeight > viewportHeight
        ? Math.max(0, rect.top - labelHeight - 4)
        : belowTop
    style.setProperty('left', `${Math.max(0, rect.left)}px`)
    style.setProperty('top', `${top}px`)
    return label
  }

  /** A small numbered badge for the matches state, at the ring's top-left corner. */
  function badgeElement(text: string, rect: OverlayRect, color: string): HTMLElement {
    const badge = doc.createElement('div')
    badge.setAttribute('data-bwa-badge', '')
    badge.textContent = text
    const style = badge.style
    style.setProperty('position', 'fixed')
    style.setProperty('pointer-events', 'none')
    style.setProperty('background-color', color)
    style.setProperty('color', '#ffffff')
    style.setProperty('font-size', '11px')
    style.setProperty('line-height', '14px')
    style.setProperty('min-width', '14px')
    style.setProperty('text-align', 'center')
    style.setProperty('padding', '0 3px')
    style.setProperty('left', `${Math.max(0, rect.left)}px`)
    style.setProperty('top', `${Math.max(0, rect.top - 18)}px`)
    return badge
  }

  /* -------------------------------------------------------------- */
  /* Redraw triggers: scroll, resize, DOM mutation                    */
  /* -------------------------------------------------------------- */

  // Scroll does not bubble, but CAPTURE-phase window listeners see every
  // inner scrollable's scroll event — the same trick captureContent.ts uses.
  const onScroll = (): void => requestRedraw()
  const onResize = (): void => requestRedraw()
  const observer = new MutationObserver(() => requestRedraw())

  view.addEventListener('scroll', onScroll, { capture: true, passive: true })
  view.addEventListener('resize', onResize)
  // Shadow-tree mutations (our own layer's) do NOT reach a document observer;
  // no feedback loop. Attributes included: pages move targets around that way.
  observer.observe(doc.documentElement ?? doc, { childList: true, subtree: true, attributes: true })

  /* -------------------------------------------------------------- */
  /* The public state machine                                        */
  /* -------------------------------------------------------------- */

  return {
    host,
    setPickHover(element: Element | null): void {
      state = element === null ? null : { kind: 'hover', element }
      requestRedraw()
    },
    setProposal(element: Element, label: ProposalLabel): void {
      state = { kind: 'proposal', element, label }
      requestRedraw()
    },
    setMultipleMatches(matches: Element[]): void {
      state = { kind: 'matches', elements: [...matches] }
      requestRedraw()
    },
    setGroup(picked: Element, others: readonly Element[], hover: Element | null = null): void {
      state = { kind: 'group', picked, others: [...others], hover }
      requestRedraw()
    },
    setOld(element: Element | null): void {
      old = element
      if (element !== null) scrollTargetIntoView(element)
      requestRedraw()
    },
    clear(): void {
      state = null
      old = null
      requestRedraw()
    },
    destroy(): void {
      view.removeEventListener('scroll', onScroll, { capture: true })
      view.removeEventListener('resize', onResize)
      observer.disconnect()
      if (cancelPendingRedraw !== null) {
        cancelPendingRedraw()
        cancelPendingRedraw = null
      }
      state = null
      host.remove()
    },
    debugShadowRoot(): ShadowRoot | null {
      return shadowRoot
    },
  }
}
