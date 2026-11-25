// @vitest-environment jsdom
/**
 * DOM-side locator library tests against a small HTML string (task 3.11;
 * the full jsdom suite over the fixture HTML is task 3.12). Covers every
 * locator class, the accessible-name sources, the visibility filter and
 * piercing of OPEN shadow roots.
 */
import { describe, expect, test } from 'vitest'
import { JSDOM } from 'jsdom'
import { accessibleName, deepQueryAll, isElementVisible, resolveLocator } from './locators'

function dom(html: string): { root: ParentNode; win: Window } {
  const jsdom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`)
  return { root: jsdom.window.document.body, win: jsdom.window }
}

function el(dom0: { root: ParentNode }, selector: string): Element {
  const found = dom0.root.querySelector(selector)
  if (found === null) throw new Error(`fixture broken: ${selector} not found`)
  return found
}

describe('role= locators', () => {
  test('matches an explicit role attribute with its accessible name', () => {
    const d = dom('<div role="button" aria-label="Save report">Save report</div>')
    const match = resolveLocator('role=button[name="Save report"]', d.root)
    expect(match?.element).toBe(el(d, '[role="button"]'))
    expect(match?.matchedVia).toBe('role=button[name="Save report"]')
    // A different name does not match.
    expect(resolveLocator('role=button[name="Delete"]', d.root)).toBeNull()
  })

  test('matches the implicit roles of common elements', () => {
    const d = dom(`
      <a href="/next">Next page</a>
      <button>Submit</button>
      <h2>February statement</h2>
      <input type="text" aria-label="Search">
      <select aria-label="Month"><option>Jan</option></select>
      <input type="checkbox" aria-label="Confirm">
      <table><tr><td>1</td></tr></table>
      <img alt="Logo" src="logo.png">
    `)
    expect(resolveLocator('role=link[name="Next page"]', d.root)?.element).toBe(el(d, 'a'))
    expect(resolveLocator('role=button[name="Submit"]', d.root)?.element).toBe(el(d, 'button'))
    expect(resolveLocator('role=heading[name="February statement"]', d.root)?.element).toBe(el(d, 'h2'))
    expect(resolveLocator('role=textbox[name="Search"]', d.root)?.element).toBe(el(d, 'input[type="text"]'))
    expect(resolveLocator('role=combobox[name="Month"]', d.root)?.element).toBe(el(d, 'select'))
    expect(resolveLocator('role=checkbox[name="Confirm"]', d.root)?.element).toBe(el(d, 'input[type="checkbox"]'))
    expect(resolveLocator('role=table', d.root)?.element).toBe(el(d, 'table'))
    expect(resolveLocator('role=img[name="Logo"]', d.root)?.element).toBe(el(d, 'img'))
  })

  test('accessible names come from label[for], a wrapping label, aria-labelledby and element text', () => {
    const d = dom(`
      <label for="account">Account number</label>
      <input id="account" type="text">
      <label>Wrapping <input type="text" id="wrapped"></label>
      <p id="nm">Panel heading</p>
      <section aria-labelledby="nm"></section>
      <button id="plain">Continue</button>
    `)
    expect(resolveLocator('role=textbox[name="Account number"]', d.root)?.element).toBe(el(d, '#account'))
    expect(resolveLocator('role=textbox[name="Wrapping"]', d.root)?.element).toBe(el(d, '#wrapped'))
    expect(resolveLocator('role=main', d.root)).toBeNull() // section has no implicit role in the v1 table
    expect(accessibleName(el(d, 'section'), d.root)).toBe('Panel heading')
    expect(resolveLocator('role=button[name="Continue"]', d.root)?.element).toBe(el(d, '#plain'))
  })

  test('a nameless role locator matches the first element of that role', () => {
    const d = dom('<button>One</button><button>Two</button>')
    expect(resolveLocator('role=button', d.root)?.element).toBe(el(d, 'button'))
  })
})

describe('label= locators', () => {
  test('resolves through label[for] and through a wrapping label', () => {
    const d = dom(`
      <label for="mail">Email address</label>
      <input id="mail" type="email">
      <label>Nickname <input id="nick" type="text"></label>
    `)
    expect(resolveLocator('label=Email address', d.root)?.element).toBe(el(d, '#mail'))
    expect(resolveLocator('label=Nickname', d.root)?.element).toBe(el(d, '#nick'))
    expect(resolveLocator('label=Absent', d.root)).toBeNull()
  })
})

describe('attr:, text= and css= locators', () => {
  test('attr:name=value finds the first attribute match', () => {
    const d = dom('<input data-test="month-field"><input data-test="other">')
    expect(resolveLocator('attr:data-test=month-field', d.root)?.element).toBe(el(d, 'input'))
    expect(resolveLocator('attr:data-test=nothing', d.root)).toBeNull()
  })

  test('text= prefers the deepest element containing the text', () => {
    const d = dom('<section><p>February statement total</p></section><div>February statement total</div>')
    const match = resolveLocator('text=February statement total', d.root)
    expect(match?.element.tagName).toBe('P')
    expect(resolveLocator('text=nowhere to be seen', d.root)).toBeNull()
  })

  test('css= resolves the first visible match', () => {
    const d = dom('<ul><li class="row">A</li><li class="row">B</li></ul>')
    expect(resolveLocator('css=li.row', d.root)?.element).toBe(el(d, 'li'))
    expect(resolveLocator('css=li.missing', d.root)).toBeNull()
  })
})

describe('visibility filter', () => {
  test('hidden elements do not match', () => {
    const d = dom(`
      <button hidden>Hidden attr</button>
      <input type="hidden">
      <button style="display:none">Display none</button>
      <button style="visibility:hidden">Invisible</button>
      <div style="display:none"><button id="nested">Nested hidden</button></div>
      <button id="shown">Shown</button>
    `)
    expect(isElementVisible(el(d, '#shown'))).toBe(true)
    expect(resolveLocator('role=button', d.root)?.element).toBe(el(d, '#shown'))
    expect(resolveLocator('text=Nested hidden', d.root)).toBeNull()
    // Existence-style checks may opt out.
    expect(resolveLocator('text=Nested hidden', d.root, { includeHidden: true })?.element).toBe(el(d, '#nested'))
  })

  test('hiding carries across a shadow boundary to the host', () => {
    const d = dom('<div id="host" style="display:none"></div>')
    const host = el(d, '#host') as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button>Shadow button</button>'
    expect(isElementVisible(shadow.querySelector('button') as Element)).toBe(false)
  })
})

describe('open shadow roots are pierced', () => {
  function shadowSetup(): { root: ParentNode; shadow: ShadowRoot; host: HTMLElement } {
    const d = dom('<div id="host"></div><div id="outside">Outer text</div>')
    const host = el(d, '#host') as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = `
      <button class="inner">Shadow Btn</button>
      <a href="/s">Shadow link</a>
      <span id="deep">deep shadow text</span>
    `
    return { root: d.root, shadow, host }
  }

  test('css= finds elements inside an open shadow root', () => {
    const s = shadowSetup()
    expect(resolveLocator('css=button.inner', s.root)?.element).toBe(s.shadow.querySelector('button.inner'))
    // Closed-form deep query agrees.
    expect(deepQueryAll(s.root, 'button.inner')).toHaveLength(1)
  })

  test('role= and text= find elements inside an open shadow root', () => {
    const s = shadowSetup()
    expect(resolveLocator('role=button[name="Shadow Btn"]', s.root)?.element).toBe(s.shadow.querySelector('button'))
    expect(resolveLocator('role=link[name="Shadow link"]', s.root)?.element).toBe(s.shadow.querySelector('a'))
    expect(resolveLocator('text=deep shadow text', s.root)?.element).toBe(s.shadow.querySelector('#deep'))
  })

  test('closed shadow roots are NOT pierced', () => {
    const d = dom('<div id="closed-host"></div>')
    const host = el(d, '#closed-host') as HTMLElement
    host.attachShadow({ mode: 'closed' }).innerHTML = '<button class="secret">Hidden control</button>'
    expect(resolveLocator('css=button.secret', d.root)).toBeNull()
    expect(resolveLocator('text=Hidden control', d.root)).toBeNull()
  })
})

describe('pos= locators', () => {
  test('uses the injected elementFromPoint implementation', () => {
    const d = dom('<button id="at-point">Click target</button>')
    const target = el(d, '#at-point')
    const match = resolveLocator('pos=42,17', d.root, {
      elementFromPoint: (x, y) => (x === 42 && y === 17 ? target : null),
    })
    expect(match?.element).toBe(target)
    expect(resolveLocator('pos=1,2', d.root, { elementFromPoint: () => null })).toBeNull()
  })

  test('without an implementation (jsdom), positional resolution answers null', () => {
    const d = dom('<button>Anywhere</button>')
    expect(resolveLocator('pos=10,10', d.root)).toBeNull()
  })
})

describe('unknown locators match nothing', () => {
  test('a syntax the schema does not know answers null instead of throwing', () => {
    const d = dom('<button>Whatever</button>')
    expect(resolveLocator('xpath=//button', d.root)).toBeNull()
    expect(resolveLocator('role=button[name="Whatever"]', d.root, { elementFromPoint: () => null })).not.toBeNull()
  })
})
