// @vitest-environment jsdom
/**
 * Overlay layer tests (add-guided-builder task 2.3, design decision 5).
 *
 * jsdom has no layout: every box coordinate comes through the injectable
 * `getRect` stub, redraws through the injectable frame scheduler (flushed by
 * hand), so the geometry assertions are exact. The headline test is the
 * store-review promise: highlighting an element changes NOTHING on the page
 * element itself (no inline style, no attributes, no computed-style change,
 * no rect change) and every visual node lives inside the overlay's CLOSED
 * shadow root.
 */

import { afterEach, describe, expect, test } from 'vitest'

import {
  OVERLAY_HOST_ATTRIBUTE,
  createOverlay,
  describeForOverlayLabel,
  type Overlay,
  type OverlayRect,
} from './overlay'

/** A plain rect (DOMRect-shaped; jsdom has no DOMRect layout). */
function rect(left: number, top: number, width: number, height: number): OverlayRect {
  return { left, top, right: left + width, bottom: top + height, width, height }
}

/** A manual frame scheduler: redraws only run when the test flushes them. */
function manualScheduler(): {
  scheduleFrame: (fn: () => void) => () => void
  flush(): void
  pendingCount(): number
} {
  const pending: Array<{ fn: () => void; cancelled: boolean }> = []
  return {
    scheduleFrame(fn) {
      const entry = { fn, cancelled: false }
      pending.push(entry)
      return () => {
        entry.cancelled = true
      }
    },
    pendingCount: () => pending.filter((entry) => !entry.cancelled).length,
    flush() {
      for (const entry of pending.splice(0)) {
        if (!entry.cancelled) entry.fn()
      }
    },
  }
}

interface Fixture {
  overlay: Overlay
  scheduler: ReturnType<typeof manualScheduler>
  rects: Map<Element, OverlayRect>
  rectReads(): number
  button: HTMLButtonElement
}

/** One overlay over the global jsdom document, with stubbed geometry. */
function fixture(): Fixture {
  const button = document.createElement('button')
  button.textContent = 'Reports'
  document.body.appendChild(button)
  const rects = new Map<Element, OverlayRect>([[button, rect(10, 20, 100, 40)]])
  let reads = 0
  const scheduler = manualScheduler()
  const overlay = createOverlay({
    doc: document,
    getRect(el) {
      reads += 1
      const found = rects.get(el)
      if (found === undefined) throw new Error('no stubbed rect for element')
      return found
    },
    scheduleFrame: scheduler.scheduleFrame,
  })
  return { overlay, scheduler, rects, rectReads: () => reads, button }
}

/* Typed views into the closed shadow root (querySelector returns plain Element). */
function boxAt(overlay: Overlay, index = 0): HTMLElement | null {
  const found = overlay.debugShadowRoot()?.querySelectorAll('[data-bwa-box]')[index]
  return found instanceof HTMLElement ? found : null
}
function boxCount(overlay: Overlay): number {
  return overlay.debugShadowRoot()?.querySelectorAll('[data-bwa-box]').length ?? -1
}
function labelAt(overlay: Overlay): HTMLElement | null {
  const found = overlay.debugShadowRoot()?.querySelector('[data-bwa-label]')
  return found instanceof HTMLElement ? found : null
}
function layerOf(overlay: Overlay): HTMLElement | null {
  const found = overlay.debugShadowRoot()?.querySelector('[data-bwa-overlay-layer]')
  return found instanceof HTMLElement ? found : null
}
function badgeTexts(overlay: Overlay): string[] {
  return [...(overlay.debugShadowRoot()?.querySelectorAll('[data-bwa-badge]') ?? [])].map(
    (badge) => badge.textContent ?? '',
  )
}

const built: Overlay[] = []

afterEach(() => {
  for (const overlay of built.splice(0)) overlay.destroy()
})

/* ------------------------------------------------------------------ */
/* The host: one per frame, closed shadow root, pointer-events none    */
/* ------------------------------------------------------------------ */

describe('overlay host', () => {
  test('adds exactly one host to the body, with a CLOSED shadow root and pointer-events: none', () => {
    const { overlay } = fixture()
    built.push(overlay)
    const hosts = document.querySelectorAll(`[${OVERLAY_HOST_ATTRIBUTE}]`)
    expect(hosts.length).toBe(1)
    const host = hosts[0]
    expect(host).toBe(overlay.host)
    // Closed: the page cannot reach the visuals through the host.
    expect(host?.shadowRoot).toBeNull()
    expect(overlay.debugShadowRoot()).not.toBeNull()
    const hostStyle = host instanceof HTMLElement ? host.style : null
    expect(hostStyle?.getPropertyValue('position')).toBe('fixed')
    expect(hostStyle?.getPropertyValue('pointer-events')).toBe('none')
    // Everything drawn lives in the shadow root; the layer never takes pointers either.
    const shadow = overlay.debugShadowRoot()
    expect(shadow?.querySelectorAll('[data-bwa-overlay-layer]').length).toBe(1)
    const layer = shadow?.querySelector('[data-bwa-overlay-layer]')
    expect(layer instanceof HTMLElement ? layer.style.getPropertyValue('pointer-events') : null).toBe('none')
    // No visual node outside the shadow root (the host itself is empty).
    expect(host?.childNodes.length).toBe(0)
  })

  test('refuses a second overlay on the same document — ONE overlay host per frame', () => {
    const { overlay, scheduler } = fixture()
    built.push(overlay)
    expect(() => createOverlay({ doc: document, scheduleFrame: scheduler.scheduleFrame })).toThrow(
      /one overlay host per frame/,
    )
    // After destroy the document is free again.
    overlay.destroy()
    built.pop()
    const replacement = createOverlay({ doc: document, scheduleFrame: scheduler.scheduleFrame })
    replacement.destroy() // inline teardown — nothing leaks into the next test
  })

  test('destroy removes the host, cancels the pending redraw and detaches the redraw triggers', () => {
    const { overlay, scheduler, button } = fixture()
    overlay.setPickHover(button)
    scheduler.flush()
    window.dispatchEvent(new Event('scroll'))
    expect(scheduler.pendingCount()).toBe(1)
    overlay.destroy()
    expect(scheduler.pendingCount()).toBe(0) // the pending redraw was cancelled
    expect(document.querySelectorAll(`[${OVERLAY_HOST_ATTRIBUTE}]`).length).toBe(0)
    // The scroll/resize listeners are gone: nothing schedules anymore.
    window.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('resize'))
    expect(scheduler.pendingCount()).toBe(0)
  })
})

/* ------------------------------------------------------------------ */
/* The headline: page elements are never touched                       */
/* ------------------------------------------------------------------ */

describe('page elements are never touched', () => {
  test('all four states change no attribute, no computed style and no rect on the page element, and the visuals live only in the shadow root', () => {
    const button = document.createElement('button')
    button.id = 'reports'
    button.className = 'btn primary'
    button.setAttribute('style', 'color: crimson; padding: 4px 9px;')
    button.textContent = 'Reports'
    document.body.appendChild(button)

    const rects = new Map<Element, OverlayRect>([[button, rect(3, 4, 90, 30)]])
    const scheduler = manualScheduler()
    const overlay = createOverlay({
      doc: document,
      getRect: (el) => rects.get(el) ?? rect(0, 0, 0, 0),
      scheduleFrame: scheduler.scheduleFrame,
    })
    built.push(overlay)

    const pageChildren = (): string[] =>
      [...document.body.children]
        .filter((child) => child !== overlay.host)
        .map((child) => child.outerHTML)
    const before = {
      pageChildren: pageChildren(),
      outerHTML: button.outerHTML,
      styleAttribute: button.getAttribute('style'),
      classAttribute: button.getAttribute('class'),
      attributes: [...button.attributes].map((attribute) => `${attribute.name}=${attribute.value}`),
      rectJson: JSON.stringify(button.getBoundingClientRect()),
      computed: ((style: CSSStyleDeclaration) => ({
        borderWidth: style.borderWidth,
        outlineWidth: style.outlineWidth,
        outlineStyle: style.outlineStyle,
        outlineColor: style.outlineColor,
        boxShadow: style.boxShadow,
      }))(getComputedStyle(button)),
    }

    // Every state, in sequence, flushed.
    overlay.setPickHover(button)
    scheduler.flush()
    overlay.setProposal(button, { step: 1, kind: 'click' })
    scheduler.flush()
    overlay.setMultipleMatches([button])
    scheduler.flush()
    overlay.setGroup(button, [button])
    scheduler.flush()
    overlay.clear()
    scheduler.flush()

    // The page element: byte-identical attributes, style, geometry, computed style.
    expect(button.outerHTML).toBe(before.outerHTML)
    expect(button.getAttribute('style')).toBe(before.styleAttribute)
    expect(button.getAttribute('class')).toBe(before.classAttribute)
    expect([...button.attributes].map((attribute) => `${attribute.name}=${attribute.value}`)).toEqual(
      before.attributes,
    )
    expect(JSON.stringify(button.getBoundingClientRect())).toBe(before.rectJson)
    const after = getComputedStyle(button)
    expect(after.borderWidth).toBe(before.computed.borderWidth)
    expect(after.outlineWidth).toBe(before.computed.outlineWidth)
    expect(after.outlineStyle).toBe(before.computed.outlineStyle)
    expect(after.outlineColor).toBe(before.computed.outlineColor)
    expect(after.boxShadow).toBe(before.computed.boxShadow)
    // The page tree: only the overlay host was added, nothing else moved.
    expect(pageChildren()).toEqual(before.pageChildren)
    expect(overlay.host.childNodes.length).toBe(0) // visuals never sit in the light DOM

    // And the visuals really did happen — inside the closed shadow root.
    overlay.setMultipleMatches([button])
    scheduler.flush()
    expect(boxCount(overlay)).toBe(1)
    expect((overlay.debugShadowRoot()?.querySelectorAll('*').length ?? 0)).toBeGreaterThan(0)
  })
})

/* ------------------------------------------------------------------ */
/* The three states                                                    */
/* ------------------------------------------------------------------ */

describe('the element of the step being changed', () => {
  test('keeps its dashed ring while the pointer hovers elsewhere, until everything is cleared', () => {
    const { overlay, scheduler, button } = fixture()
    built.push(overlay)
    const rings = () => overlay.debugShadowRoot()?.querySelectorAll('[data-bwa-old]').length
    overlay.setOld(button)
    overlay.setPickHover(button)
    scheduler.flush()
    expect(rings()).toBe(1)
    expect(boxCount(overlay)).toBe(2)
    overlay.setPickHover(null)
    scheduler.flush()
    expect(rings()).toBe(1)
    overlay.clear()
    scheduler.flush()
    expect(rings()).toBe(0)
  })
})

describe('pick hover state', () => {
  test('draws a 2px blue ring plus a "button Reports" label', () => {
    const { overlay, scheduler, button } = fixture()
    built.push(overlay)
    overlay.setPickHover(button)
    scheduler.flush()
    expect(boxCount(overlay)).toBe(1)
    const style = boxAt(overlay)?.style
    expect(style?.getPropertyValue('border-width')).toBe('2px')
    // cssstyle (jsdom's CSS engine) normalizes hex colors to rgb().
    expect(style?.getPropertyValue('border-color')).toBe('rgb(29, 78, 216)')
    // The ring hugs the stubbed rect strictly from the outside (2px border).
    expect(style?.getPropertyValue('left')).toBe('8px')
    expect(style?.getPropertyValue('top')).toBe('18px')
    expect(style?.getPropertyValue('width')).toBe('100px')
    expect(style?.getPropertyValue('height')).toBe('40px')
    expect(labelAt(overlay)?.textContent).toBe('button Reports')
    expect(labelAt(overlay)?.style.getPropertyValue('top')).toBe('64px') // rect.bottom + 4
  })

  test('the hover label names the role from the explicit attribute and the aria-label', () => {
    const div = document.createElement('div')
    div.setAttribute('role', 'tab')
    div.setAttribute('aria-label', 'Billing')
    expect(describeForOverlayLabel(div)).toEqual({ role: 'tab', name: 'Billing' })
  })

  test('the hover label falls back to aria-labelledby, alt, the field value, then the text', () => {
    const source = document.createElement('span')
    source.id = 'lbl'
    source.textContent = 'Chosen month'
    document.body.appendChild(source)
    const control = document.createElement('input')
    control.setAttribute('aria-labelledby', 'lbl')
    document.body.appendChild(control)
    expect(describeForOverlayLabel(control).name).toBe('Chosen month')

    const image = document.createElement('img')
    image.setAttribute('alt', 'Chart')
    expect(describeForOverlayLabel(image).name).toBe('Chart')

    const field = document.createElement('input')
    field.value = 'ada@example.com'
    expect(describeForOverlayLabel(field).name).toBe('ada@example.com')

    // A sensitive field's value never becomes a label (recorder rule).
    const password = document.createElement('input')
    password.setAttribute('type', 'password')
    password.value = 'hunter2'
    expect(describeForOverlayLabel(password).name).toBe('')

    const plain = document.createElement('button')
    plain.textContent = '  Save   changes  '
    const described = describeForOverlayLabel(plain)
    expect(described.role).toBe('button')
    expect(described.name).toBe('Save changes')
  })
})

describe('proposal state', () => {
  test('draws a 3px amber ring with a "Step N: kind" badge and scrolls the target into view', () => {
    const scrolled: Element[] = []
    const button = document.createElement('button')
    button.textContent = 'Delete'
    document.body.appendChild(button)
    const rects = new Map<Element, OverlayRect>([[button, rect(0, 0, 80, 24)]])
    const scheduler = manualScheduler()
    const overlay = createOverlay({
      doc: document,
      getRect: (el) => rects.get(el) ?? rect(0, 0, 0, 0),
      scheduleFrame: scheduler.scheduleFrame,
      scrollIntoView: (el) => scrolled.push(el),
    })
    built.push(overlay)

    overlay.setProposal(button, { step: 3, kind: 'click' })
    scheduler.flush()
    expect(boxCount(overlay)).toBe(1)
    expect(boxAt(overlay)?.style.getPropertyValue('border-width')).toBe('3px')
    expect(boxAt(overlay)?.style.getPropertyValue('border-color')).toBe('rgb(180, 83, 9)')
    expect(labelAt(overlay)?.textContent).toBe('Step 3: click')
    expect(scrolled).toEqual([button])
  })

  test('the default scrollIntoView guard does not throw under jsdom (no scrollIntoView)', () => {
    const { overlay, scheduler, button } = fixture()
    built.push(overlay)
    expect((button as unknown as { scrollIntoView?: unknown }).scrollIntoView).toBeUndefined()
    overlay.setProposal(button, { step: 1, kind: 'extract' })
    expect(() => scheduler.flush()).not.toThrow()
  })
})

describe('group state', () => {
  function items(count: number, rects: Map<Element, OverlayRect>, top: (index: number) => number): Element[] {
    return Array.from({ length: count }, (_, index) => {
      const item = document.createElement('li')
      document.body.append(item)
      rects.set(item, rect(0, top(index), 50, 20))
      return item
    })
  }

  test('rings the picked element solid and the others dashed, numbered, with one "N similar" label', () => {
    const { overlay, scheduler, rects } = fixture()
    built.push(overlay)
    const [picked, second, third] = items(3, rects, (index) => 100 + index * 40) as [Element, Element, Element]
    overlay.setGroup(picked, [second, third])
    scheduler.flush()
    expect(boxCount(overlay)).toBe(3)
    expect(boxAt(overlay, 0)?.style.getPropertyValue('border-style')).toBe('solid')
    expect(boxAt(overlay, 0)?.getAttribute('data-bwa-group')).toBe('picked')
    expect(boxAt(overlay, 1)?.style.getPropertyValue('border-style')).toBe('dashed')
    expect(boxAt(overlay, 2)?.getAttribute('data-bwa-group')).toBe('other')
    expect(badgeTexts(overlay)).toEqual(['1', '2', '3'])
    expect(labelAt(overlay)?.textContent).toBe('3 similar')
    expect(overlay.debugShadowRoot()?.querySelectorAll('[data-bwa-label]').length).toBe(1)
  })

  test('draws only what is in the viewport and redraws on scroll', () => {
    const { overlay, scheduler, rects } = fixture()
    built.push(overlay)
    const list = items(2000, rects, (index) => index * 30 + 10)
    overlay.setGroup(list[0] as Element, list.slice(1))
    scheduler.flush()
    const visible = boxCount(overlay)
    expect(visible).toBeGreaterThan(0)
    expect(visible).toBeLessThan(60)
    expect(labelAt(overlay)?.textContent).toBe('2000 similar')
    // Scrolled: the page moves every box up by 3,000 px; other elements are now in view.
    for (const [element, box] of rects) rects.set(element, { ...box, top: box.top - 3000, bottom: box.bottom - 3000 })
    window.dispatchEvent(new Event('scroll'))
    scheduler.flush()
    expect(boxCount(overlay)).toBeGreaterThan(0)
    expect(badgeTexts(overlay)[0]).not.toBe('1')
  })
})

describe('multiple matches state', () => {
  test('rings every match numbered with one "N matches" label', () => {
    const { overlay, scheduler, rects, button } = fixture()
    built.push(overlay)
    const first = document.createElement('a')
    const second = document.createElement('a')
    document.body.append(first, second)
    rects.set(first, rect(0, 100, 50, 20))
    rects.set(second, rect(0, 200, 50, 20))

    overlay.setMultipleMatches([first, button, second])
    scheduler.flush()
    expect(boxCount(overlay)).toBe(3)
    expect(badgeTexts(overlay)).toEqual(['1', '2', '3'])
    expect(labelAt(overlay)?.textContent).toBe('3 matches')
    // Exactly one shared count label — no per-box labels.
    expect(overlay.debugShadowRoot()?.querySelectorAll('[data-bwa-label]').length).toBe(1)
  })

  test('an empty match list draws nothing', () => {
    const { overlay, scheduler } = fixture()
    built.push(overlay)
    overlay.setMultipleMatches([])
    scheduler.flush()
    expect(boxCount(overlay)).toBe(0)
  })
})

describe('state machine', () => {
  test('each setter replaces the previous state, clear removes everything', () => {
    const { overlay, scheduler, rects, button } = fixture()
    built.push(overlay)
    const other = document.createElement('a')
    document.body.appendChild(other)
    rects.set(other, rect(5, 5, 10, 10))

    overlay.setPickHover(button)
    scheduler.flush()
    expect(boxCount(overlay)).toBe(1)

    overlay.setProposal(other, { step: 2, kind: 'type' })
    scheduler.flush()
    expect(labelAt(overlay)?.textContent).toBe('Step 2: type')

    overlay.setPickHover(null)
    scheduler.flush()
    expect(boxCount(overlay)).toBe(0)

    overlay.setMultipleMatches([button, other])
    scheduler.flush()
    expect(boxCount(overlay)).toBe(2)

    overlay.clear()
    scheduler.flush()
    // The LAYER (inside the closed root) is empty — the shadow root itself always carries it.
    expect(layerOf(overlay)?.childElementCount).toBe(0)
  })
})

/* ------------------------------------------------------------------ */
/* Redraw triggers: scroll, resize, mutation — coalesced per frame     */
/* ------------------------------------------------------------------ */

describe('redraw triggers', () => {
  test('scroll and resize coalesce into ONE redraw per frame', () => {
    const { overlay, scheduler, rectReads, button } = fixture()
    built.push(overlay)
    overlay.setPickHover(button)
    scheduler.flush()
    const readsAfterInitial = rectReads()

    window.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('scroll')) // same frame — coalesced
    window.dispatchEvent(new Event('resize'))
    expect(scheduler.pendingCount()).toBe(1)
    scheduler.flush()
    expect(rectReads()).toBe(readsAfterInitial + 1) // exactly one redraw re-read the rects
  })

  test('a DOM mutation schedules a redraw', async () => {
    const { overlay, scheduler, button } = fixture()
    built.push(overlay)
    overlay.setPickHover(button)
    scheduler.flush()
    document.body.appendChild(document.createElement('p'))
    await new Promise((resolve) => setTimeout(resolve, 0)) // MutationObserver delivery
    expect(scheduler.pendingCount()).toBe(1)
    scheduler.flush()
    expect(boxCount(overlay)).toBe(1) // the redraw re-ran from the same hover state
  })

  test('the default scheduler falls back to a timer when requestAnimationFrame is absent', async () => {
    const button = document.createElement('button')
    button.textContent = 'Default scheduler'
    document.body.appendChild(button)
    const overlay = createOverlay({ doc: document, getRect: () => rect(0, 0, 10, 10) })
    built.push(overlay)
    overlay.setPickHover(button)
    await new Promise((resolve) => setTimeout(resolve, 30)) // rAF or the setTimeout fallback
    expect(boxCount(overlay)).toBe(1)
  })
})
