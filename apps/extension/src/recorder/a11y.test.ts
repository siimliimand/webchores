// @vitest-environment jsdom
/**
 * Accessibility context tests (task 2.4): computed roles (explicit and
 * implicit — the mirror of the resolver's table), the accessible-name
 * chain (reusing the interpreter's `accessibleName`, plus the field-value
 * fallback for capture metadata), and nearby text from labels, siblings
 * and table cells.
 */

import { describe, expect, test } from 'vitest'
import { computeA11yContext } from './a11y'

function docWith(html: string): Document {
  const doc = document.implementation.createHTMLDocument('test')
  doc.body.innerHTML = html
  return doc
}

function el(doc: Document, selector: string): Element {
  const found = doc.querySelector(selector)
  if (found === null) throw new Error(`fixture broken: ${selector} not found`)
  return found
}

describe('computed role', () => {
  test('explicit role attribute wins (first token)', () => {
    const doc = docWith('<div role="tab selected-extra">Payslips</div>')
    expect(computeA11yContext(el(doc, 'div')).role).toBe('tab')
  })

  test('implicit roles for the common elements', () => {
    const doc = docWith('<button>Go</button><a href="/x">Link</a><input type="text"/><input type="checkbox"/><select></select><textarea></textarea><h2>Title</h2><table><tr><td>x</td></tr></table>')
    expect(computeA11yContext(el(doc, 'button')).role).toBe('button')
    expect(computeA11yContext(el(doc, 'a')).role).toBe('link')
    expect(computeA11yContext(el(doc, 'input[type="text"]')).role).toBe('textbox')
    expect(computeA11yContext(el(doc, 'input[type="checkbox"]')).role).toBe('checkbox')
    expect(computeA11yContext(el(doc, 'select')).role).toBe('combobox')
    expect(computeA11yContext(el(doc, 'textarea')).role).toBe('textbox')
    expect(computeA11yContext(el(doc, 'h2')).role).toBe('heading')
    expect(computeA11yContext(el(doc, 'table')).role).toBe('table')
  })

  test('an anchor without href has no role (mirrors the resolver)', () => {
    const doc = docWith('<a>Not a link</a>')
    expect(computeA11yContext(el(doc, 'a')).role).toBeUndefined()
  })
})

describe('accessible name', () => {
  test('aria-label first, then aria-labelledby, then label[for], then wrapping label', () => {
    const doc = docWith(
      '<button aria-label="Close dialog">X</button>' +
        '<input id="f" aria-labelledby="lbl"/><span id="lbl">Filter month</span>' +
        '<label for="u">Username</label><input id="u"/>' +
        '<label>Wrapped field<input type="text"/></label>',
    )
    expect(computeA11yContext(el(doc, 'button')).name).toBe('Close dialog')
    expect(computeA11yContext(el(doc, '#f')).name).toBe('Filter month')
    expect(computeA11yContext(el(doc, '#u')).name).toBe('Username')
    expect(computeA11yContext(el(doc, 'label input')).name).toBe('Wrapped field')
  })

  test('the capture-only field-value fallback: an unlabelled input is named by its value', () => {
    const doc = docWith('<input value="2026-03"/>')
    const input = el(doc, 'input')
    if (!(input instanceof HTMLInputElement)) throw new Error('fixture broken')
    input.value = '2026-03'
    expect(computeA11yContext(input).name).toBe('2026-03')
  })

  test('a sensitive field\u2019s value NEVER becomes its name (task 2.7: no value leaves the page in any form)', () => {
    const doc = docWith('<input type="password" value="hunter2-secret"/><input autocomplete="new-password" value="also-secret"/>')
    for (const selector of ['input[type="password"]', 'input[autocomplete]']) {
      const input = el(doc, selector)
      if (!(input instanceof HTMLInputElement)) throw new Error('fixture broken')
      expect(computeA11yContext(input).name).toBeUndefined()
      expect(JSON.stringify(computeA11yContext(input))).not.toContain('secret')
    }
  })

  test('alt names an image; a nameless element omits the field', () => {
    const doc = docWith('<img alt="Account logo"/><span>   </span>')
    expect(computeA11yContext(el(doc, 'img')).name).toBe('Account logo')
    expect(computeA11yContext(el(doc, 'span')).name).toBeUndefined()
  })
})

describe('nearby text', () => {
  test('table cells: the other cells of the row', () => {
    const doc = docWith('<table><tr><td>March 2026</td><td><a href="/f">Download</a></td></tr></table>')
    const context = computeA11yContext(el(doc, 'a'))
    expect(context.nearbyText).toEqual(['March 2026'])
  })

  test('siblings and the associated label, deduplicated, capped at five', () => {
    const doc = docWith('<label for="q">Search</label><span>Statements</span><input id="q"/><span>Monthly</span>')
    const context = computeA11yContext(el(doc, '#q'))
    expect(context.nearbyText).toEqual(['Search', 'Statements', 'Monthly'])
    // The name itself comes from the label; nearby adds the siblings.
    expect(context.name).toBe('Search')
  })

  test('long snippets are capped', () => {
    const long = 'x'.repeat(200)
    const doc = docWith(`<table><tr><td>${long}</td><td><button>Go</button></td></tr></table>`)
    const nearby = computeA11yContext(el(doc, 'button')).nearbyText ?? []
    expect(nearby[0]).toHaveLength(80)
  })

  test('a lonely element has no nearby text (field omitted, not an empty array)', () => {
    const doc = docWith('<div><button>Go</button></div>')
    expect(computeA11yContext(el(doc, 'button')).nearbyText).toBeUndefined()
  })
})

describe('shadow DOM', () => {
  test('roles and names work inside an open shadow root; nearby finds the composed siblings', () => {
    const doc = docWith('<div id="host"></div>')
    const host = doc.getElementById('host')
    if (host === null) throw new Error('fixture broken')
    host.attachShadow({ mode: 'open' }).innerHTML = '<span>Inside</span><button>Shadow button</button>'
    const button = host.shadowRoot?.querySelector('button')
    if (button === null || button === undefined) throw new Error('fixture broken')
    const context = computeA11yContext(button)
    expect(context.role).toBe('button')
    expect(context.name).toBe('Shadow button')
    expect(context.nearbyText).toEqual(['Inside'])
  })
})
