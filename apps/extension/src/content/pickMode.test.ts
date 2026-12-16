// @vitest-environment jsdom
/**
 * Pick mode tests (add-guided-builder task 2.4, design decision 5).
 *
 * The core promise, each pinned in a real dispatch: while pick mode is on,
 * a click, a press or a key on the page selects the element under the
 * pointer and NEVER reaches the page — not its listeners, not the browser's
 * default action. Plus the keyboard walk (widen/narrow stack), Enter →
 * onPick, Esc → onCancel + cleanup, and stop() → events reach the page
 * again. jsdom dispatches plain `Event`s for pointer/wheel types (it has no
 * PointerEvent) — the listeners do not care, which is the point of the
 * type-string-based registration.
 */

import { afterEach, describe, expect, test } from 'vitest'

import { startPickMode, type PickModeDeps, type PickModeHandle, type PickModeOverlay } from './pickMode'

interface Harness {
  handle: PickModeHandle
  /** The elements pick mode asked the overlay to show as pick-hover, in order. */
  hoverCalls: Array<Element | null>
  picked: Element[]
  cancelled: number
  hoverChanges: Array<Element | null>
  /** A listener the PAGE registered (bubble phase on the target) — counts everything that got through. */
  addPageListener(element: Element, type: string): void
  pageHits(type: string): number
  overlay: PickModeOverlay
}

function harness(deps: Partial<PickModeDeps> = {}): Harness {
  const hoverCalls: Array<Element | null> = []
  const overlay: PickModeOverlay = {
    setPickHover(element) {
      hoverCalls.push(element)
    },
    clear() {
      hoverCalls.push(null)
    },
  }
  const picked: Element[] = []
  let cancelled = 0
  const hoverChanges: Array<Element | null> = []
  const pageHitsByType = new Map<string, number>()

  const handle = startPickMode({
    overlay,
    onPick: (element) => picked.push(element),
    onCancel: () => {
      cancelled += 1
    },
    onHoverChange: (element) => hoverChanges.push(element),
    ...deps,
  })
  return {
    handle,
    hoverCalls,
    picked,
    get cancelled() {
      return cancelled
    },
    hoverChanges,
    overlay,
    addPageListener(element, type) {
      element.addEventListener(type, () => {
        pageHitsByType.set(type, (pageHitsByType.get(type) ?? 0) + 1)
      })
    },
    pageHits(type) {
      return pageHitsByType.get(type) ?? 0
    },
  }
}

/** Dispatches a bubbling, cancelable, COMPOSED pointer/mouse-style event on the element.
 * Real mouseover/click/wheel UIEvents are composed, so a synthetic dispatch inside a shadow tree
 * crosses the boundary the same way real input does. */
function fire(element: Element, type: string): boolean {
  return element.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, composed: true }))
}

/** Dispatches a keydown (KeyboardEvent — jsdom implements it) with the given key. Keyboard events are composed, like real input. */
function fireKey(element: Element, key: string): boolean {
  return element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true }))
}

/** Dispatches a wheel event with a deltaY (plain Event + the property: jsdom's WheelEvent coverage varies). */
function fireWheel(element: Element, deltaY: number): boolean {
  const event = new Event('wheel', { bubbles: true, cancelable: true, composed: true })
  Object.defineProperty(event, 'deltaY', { value: deltaY })
  return element.dispatchEvent(event)
}

/** The deepest element a bubbling dispatch from `element` selects. */
function hover(element: Element): void {
  fire(element, 'mouseover')
}

const cleanup: Array<() => void> = []

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
})

/* ------------------------------------------------------------------ */
/* Interception: the page never receives the click                     */
/* ------------------------------------------------------------------ */

describe('interception', () => {
  test('a page click never fires the page listener, is preventDefault-ed, and picks the clicked element', () => {
    const button = document.createElement('button')
    button.textContent = 'Delete'
    document.body.appendChild(button)
    const h = harness()
    cleanup.push(() => h.handle.stop())
    h.addPageListener(button, 'click')

    const notCanceled = fire(button, 'click')

    expect(notCanceled).toBe(false) // preventDefault ran
    expect(h.pageHits('click')).toBe(0) // the page received nothing
    expect(h.hoverCalls).toContain(button) // the click SELECTED it…
    expect(h.picked).toEqual([button]) // …and confirmed it: the click is the pick
    expect(h.handle.selected()).toBe(null) // pick mode has stopped
    expect(h.hoverChanges.at(-1)).toBe(null)
  })

  test('pointerdown, mousedown and keydown are swallowed the same way', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    const h = harness()
    cleanup.push(() => h.handle.stop())
    for (const type of ['pointerdown', 'mousedown', 'keydown']) h.addPageListener(button, type)

    fire(button, 'pointerdown')
    fire(button, 'mousedown')
    fireKey(button, 'x')

    expect(h.pageHits('pointerdown')).toBe(0)
    expect(h.pageHits('mousedown')).toBe(0)
    expect(h.pageHits('keydown')).toBe(0)
    expect(h.picked.length).toBe(0)
    expect(h.cancelled).toBe(0)
  })

  test('a click outside the current selection picks the clicked element', () => {
    const list = document.createElement('ul')
    const item = document.createElement('li')
    const inner = document.createElement('span')
    const other = document.createElement('p')
    list.append(item)
    item.append(inner)
    document.body.append(list, other)
    const h = harness()
    cleanup.push(() => h.handle.stop())

    hover(inner)
    h.handle.widen() // selection: item
    fire(other, 'click') // elsewhere: the clicked element wins
    expect(h.picked).toEqual([other])
  })

  test('a click inside a widened selection picks the widened element', () => {
    const list = document.createElement('ul')
    const item = document.createElement('li')
    const inner = document.createElement('span')
    list.append(item)
    item.append(inner)
    document.body.appendChild(list)
    const h = harness()
    cleanup.push(() => h.handle.stop())

    hover(inner)
    h.handle.widen() // selection: item, stack: [inner]
    expect(h.handle.selected()).toBe(item)

    fire(inner, 'click') // the click lands inside the widened item
    expect(h.picked).toEqual([item])
  })

  test('hover tracks the element under the pointer (mouseover, composedPath target)', () => {
    const item = document.createElement('li')
    const inner = document.createElement('span')
    item.append(inner)
    document.body.appendChild(item)
    const h = harness()
    cleanup.push(() => h.handle.stop())

    fire(inner, 'mouseover')
    expect(h.handle.selected()).toBe(inner)
    fire(inner, 'mouseover') // deduplicated: no new selection for the same element
    expect(h.hoverChanges.filter((element) => element === inner).length).toBe(1)
  })
})

/* ------------------------------------------------------------------ */
/* Widen / narrow (the stack)                                          */
/* ------------------------------------------------------------------ */

describe('widen and narrow', () => {
  function deepDom(): { list: HTMLUListElement; item: HTMLLIElement; inner: HTMLSpanElement } {
    const list = document.createElement('ul')
    const item = document.createElement('li')
    const inner = document.createElement('span')
    list.append(item)
    item.append(inner)
    document.body.appendChild(list)
    return { list, item, inner }
  }

  test('Arrow Up / wheel-up widen to the parent, Arrow Down / wheel-down narrow back (the stack)', () => {
    const { list, item, inner } = deepDom()
    const h = harness()
    cleanup.push(() => h.handle.stop())

    hover(inner)
    fireKey(document.body, 'ArrowUp')
    expect(h.handle.selected()).toBe(item)
    fireKey(document.body, 'ArrowUp')
    expect(h.handle.selected()).toBe(list)
    // The overlay followed every step.
    expect(h.hoverCalls.at(-1)).toBe(list)

    fireKey(document.body, 'ArrowDown')
    expect(h.handle.selected()).toBe(item)
    fireKey(document.body, 'ArrowDown')
    expect(h.handle.selected()).toBe(inner) // re-entered the child
    fireKey(document.body, 'ArrowDown')
    expect(h.handle.selected()).toBe(inner) // empty stack: no-op

    // Wheel: up widens, down narrows.
    hover(inner)
    fireWheel(document.body, -120)
    expect(h.handle.selected()).toBe(item)
    fireWheel(document.body, 120)
    expect(h.handle.selected()).toBe(inner)
  })

  test('widen stops at the documentElement and never throws without a selection', () => {
    const { list, item } = deepDom()
    const h = harness()
    cleanup.push(() => h.handle.stop())

    // No hover yet: widen/narrow are no-ops.
    h.handle.widen()
    h.handle.narrow()
    expect(h.handle.selected()).toBeNull()

    hover(item)
    h.handle.widen() // list
    h.handle.widen() // body
    h.handle.widen() // html
    const root = h.handle.selected()
    expect(['HTML', 'html']).toContain(root?.tagName)
    h.handle.widen() // html.parentElement is null: stays
    expect(h.handle.selected()).toBe(root)
    expect(h.handle.selected()).not.toBe(list)

    void list
  })

  test('widen crosses an open shadow root to its host (composed parent)', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const shadowRoot = host.attachShadow({ mode: 'open' })
    shadowRoot.innerHTML = '<div id="inner"><button>Pick me</button></div>'
    const innerButton = shadowRoot.querySelector('button')
    if (innerButton === null) throw new Error('fixture broken')

    const h = harness()
    cleanup.push(() => h.handle.stop())
    hover(innerButton)
    h.handle.widen()
    expect(h.handle.selected()).toBe(shadowRoot.getElementById('inner'))
    h.handle.widen()
    expect(h.handle.selected()).toBe(host)
  })
})

/* ------------------------------------------------------------------ */
/* Enter, Esc, stop                                                    */
/* ------------------------------------------------------------------ */

describe('confirm, cancel and stop', () => {
  test('Enter stops pick mode and hands the SELECTED element to onPick; events flow again', () => {
    const { item, inner } = { item: document.createElement('li'), inner: document.createElement('span') }
    item.append(inner)
    document.body.appendChild(item)
    const h = harness()
    h.addPageListener(inner, 'click')

    hover(inner)
    h.handle.widen()
    h.handle.narrow() // selection: inner
    fireKey(document.body, 'Enter')

    expect(h.picked).toEqual([inner])
    expect(h.cancelled).toBe(0)
    expect(h.handle.selected()).toBeNull() // stopped
    // The page is free again the moment the pick landed.
    fire(inner, 'click')
    expect(h.pageHits('click')).toBe(1)
    expect(h.hoverChanges.at(-1)).toBeNull() // hover cleared on stop
  })

  test('Esc calls onCancel, removes the listeners and clears the hover; nothing was picked', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    const h = harness()
    h.addPageListener(button, 'click')

    hover(button)
    fireKey(document.body, 'Escape')

    expect(h.cancelled).toBe(1)
    expect(h.picked.length).toBe(0)
    expect(h.handle.selected()).toBeNull()
    expect(h.hoverCalls.at(-1)).toBeNull() // hover highlight cleared
    // Listeners removed: the next click REACHES the page.
    fire(button, 'click')
    expect(h.pageHits('click')).toBe(1)
  })

  test('stop() removes the listeners — a dispatch after stop reaches the page', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    const h = harness()
    h.addPageListener(button, 'click')
    h.addPageListener(button, 'keydown')

    hover(button)
    h.handle.stop()
    h.handle.stop() // idempotent

    fire(button, 'click')
    fireKey(button, 'Enter')
    expect(h.pageHits('click')).toBe(1)
    expect(h.pageHits('keydown')).toBe(1)
    expect(h.picked.length).toBe(0) // the post-stop Enter is the PAGE's Enter, not ours
    expect(h.cancelled).toBe(0)
    expect(h.hoverCalls.at(-1)).toBeNull()
    expect(h.hoverChanges.at(-1)).toBeNull()
  })

  test('confirm without a selection is a no-op and pick mode stays armed', () => {
    const h = harness()
    cleanup.push(() => h.handle.stop())
    h.handle.confirm()
    expect(h.picked.length).toBe(0)
    expect(h.handle.selected()).toBeNull()
    // Still armed: a keydown is still swallowed.
    fireKey(document.body, 'Enter')
    expect(h.picked.length).toBe(0)
    expect(h.cancelled).toBe(0)
  })

  test('onHoverChange gets null when pick mode ends (stop and Esc)', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    const h = harness()
    cleanup.push(() => h.handle.stop())
    hover(button)
    h.handle.stop()
    expect(h.hoverChanges.at(-1)).toBeNull()
  })

  test('Esc while nothing is hovered still cancels and cleans up', () => {
    const h = harness()
    fireKey(document.body, 'Escape')
    expect(h.cancelled).toBe(1)
    expect(h.hoverChanges.at(-1)).toBeNull()
  })
})

describe('keep pointing (onPointed)', () => {
  test('a click reports the element, pick mode stays on and the page still gets nothing', () => {
    const first = document.createElement('button')
    const second = document.createElement('button')
    document.body.append(first, second)
    const pointed: Element[] = []
    const h = harness({ onPointed: (element) => pointed.push(element) })
    cleanup.push(() => h.handle.stop())
    h.addPageListener(first, 'click')
    h.addPageListener(second, 'click')
    fire(first, 'click')
    fire(second, 'click')
    expect(pointed).toEqual([first, second])
    expect(h.pageHits('click')).toBe(0)
    expect(h.picked).toEqual([])
  })

  test('Esc and stop() end it at once', () => {
    const button = document.createElement('button')
    document.body.append(button)
    const pointed: Element[] = []
    const h = harness({ onPointed: (element) => pointed.push(element) })
    h.addPageListener(button, 'click')
    fire(button, 'click')
    fireKey(button, 'Escape')
    expect(h.cancelled).toBe(1)
    fire(button, 'click')
    expect(h.pageHits('click')).toBe(1)
    expect(pointed).toHaveLength(1)
  })
})
