// @vitest-environment jsdom
/**
 * DOM-side locator library tests against a small HTML string (task 3.11;
 * the full jsdom suite over the fixture HTML is task 3.12). Covers every
 * locator class, the accessible-name sources, the visibility filter and
 * piercing of OPEN shadow roots.
 */
import { describe, expect, test } from 'vitest'
import { JSDOM } from 'jsdom'
import { accessibleName, computedRole, deepQueryAll, findCaptionPairs, isElementVisible, resolveLocator, resolveWithin } from './locators'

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

  test('computedRole exposes the resolver\'s role table (add-repair-flow task 1.1)', () => {
    // The explicit role attribute's first token wins…
    const d = dom('<div role="button link">Dual</div><button>Go</button><a href="/x">Next</a><p>Plain</p>')
    expect(computedRole(el(d, '[role]'))).toBe('button')
    // …else the implicit table, the same one role= resolution matches with —
    // so a recorded/run role and a role= locator can never drift.
    expect(computedRole(el(d, 'button'))).toBe('button')
    expect(computedRole(el(d, 'a'))).toBe('link')
    // An element outside the table has no role (the log omits the field).
    expect(computedRole(el(d, 'p'))).toBeNull()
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

describe('match counting (task 2.1: ambiguity without fall-through)', () => {
  test('css= counts visible matches only; zero matches answer null', () => {
    const d = dom('<ul><li class="row">A</li><li class="row">B</li><li class="row" hidden>C</li></ul>')
    const match = resolveLocator('css=li.row', d.root)
    expect(match?.element).toBe(el(d, 'li')) // first candidate, as before
    expect(match?.matchCount).toBe(2) // the hidden row is not counted
    expect(resolveLocator('css=li.missing', d.root)).toBeNull()
  })

  test('role= counts every visible role+name match across the page', () => {
    const d = dom('<button>Save</button><div role="button">Save</div><button hidden>Save</button>')
    expect(resolveLocator('role=button[name=Save]', d.root)?.matchCount).toBe(2)
  })

  test('attr: counts attribute matches', () => {
    const d = dom('<input data-test="month-field"><input data-test="month-field" disabled>')
    expect(resolveLocator('attr:data-test=month-field', d.root)?.matchCount).toBe(2)
  })

  test('text= counts INDEPENDENT matches — an element and its containers are one hit', () => {
    const d = dom('<section><p>February statement total</p></section><div>February statement total</div>')
    // The <p> and the sibling <div> are two independent hits; the wrapping
    // <section> (and body/html) are the same hit one level up — not counted.
    expect(resolveLocator('text=February statement total', d.root)?.matchCount).toBe(2)
    // The resolved element keeps the documented most-specific choice.
    expect(resolveLocator('text=February statement total', d.root)?.element.tagName).toBe('P')
  })

  test('label= counts the controls of duplicate labels', () => {
    const d = dom('<label for="a">Email</label><input id="a"><label for="b">Email</label><input id="b">')
    const match = resolveLocator('label=Email', d.root)
    expect(match?.matchCount).toBe(2)
    expect(match?.element).toBe(el(d, '#a'))
  })

  test('a unique match reports exactly 1; positional resolution answers 0/1', () => {
    const d = dom('<button id="only">One</button>')
    expect(resolveLocator('role=button[name=One]', d.root)?.matchCount).toBe(1)
    expect(resolveLocator('pos=1,2', d.root, { elementFromPoint: () => el(d, '#only') })?.matchCount).toBe(1)
    expect(resolveLocator('pos=1,2', d.root, { elementFromPoint: () => null })).toBeNull()
  })
})

describe('within scope resolution (task 2.3)', () => {
  test('exactly one container by role + contained text; locators then resolve inside it', () => {
    const d = dom(`
      <table><tbody>
        <tr><td>September 2026</td><td><a href="/s9">Download</a></td></tr>
        <tr id="oct"><td>October 2026</td><td><a href="/s10">Download</a></td></tr>
        <tr><td>November 2026</td><td><a href="/s11">Download</a></td></tr>
      </tbody></table>
    `)
    // Page-wide, the Download link is ambiguous (one per row)…
    expect(resolveLocator('role=link[name=Download]', d.root)?.matchCount).toBe(3)
    // …but inside the ONE row that contains the month label it is unique.
    const scope = resolveWithin({ role: 'row', containsText: 'October 2026' }, d.root)
    expect(scope.ok).toBe(true)
    if (!scope.ok) return
    expect(scope.container).toBe(el(d, '#oct'))
    const link = resolveLocator('role=link[name=Download]', scope.container)
    expect(link?.matchCount).toBe(1)
    expect(link?.element).toBe(el(d, '#oct a'))
  })

  test('several containers are an ambiguity carrying the count', () => {
    const d = dom('<div role="row">October 2026</div><div role="row">October 2026</div><div role="row">November</div>')
    expect(resolveWithin({ role: 'row', containsText: 'October 2026' }, d.root)).toEqual({
      ok: false,
      kind: 'ambiguous',
      count: 2,
    })
  })

  test('zero containers are not-found', () => {
    const d = dom('<div role="row">October 2026</div>')
    expect(resolveWithin({ role: 'row', containsText: 'December 2026' }, d.root)).toEqual({
      ok: false,
      kind: 'not-found',
      count: 0,
    })
  })

  test('hidden containers do not count and cannot be resolved into', () => {
    const d = dom('<div role="row" hidden>October 2026</div><div role="row">October 2026</div>')
    const scope = resolveWithin({ role: 'row', containsText: 'October 2026' }, d.root)
    expect(scope.ok).toBe(true)
    if (scope.ok) expect(scope.container.hasAttribute('hidden')).toBe(false)
  })

  test('tr, td and th carry their implicit ARIA roles, so table parts scope naturally', () => {
    const d = dom('<table><tr><th>Month</th></tr><tr><td>October 2026</td></tr></table>')
    expect(resolveLocator('role=row', d.root)?.matchCount).toBe(2)
    expect(resolveLocator('role=columnheader[name=Month]', d.root)?.element).toBe(el(d, 'th'))
    const scope = resolveWithin({ role: 'row', containsText: 'October 2026' }, d.root)
    expect(scope.ok).toBe(true)
    if (!scope.ok) return
    expect(resolveLocator('role=cell', scope.container)?.element).toBe(el(d, 'td'))
  })

  test('the scope sees only its own subtree: candidates outside the container are invisible to it', () => {
    const d = dom(`
      <table><tbody>
        <tr id="row"><td>October 2026</td><td><a href="/s10">Download</a></td></tr>
      </tbody></table>
      <a href="/elsewhere">Download</a>
    `)
    const scope = resolveWithin({ role: 'row', containsText: 'October 2026' }, d.root)
    if (!scope.ok) throw new Error('scope should resolve')
    const link = resolveLocator('role=link[name=Download]', scope.container)
    expect(link?.element).toBe(el(d, '#row a'))
    expect(link?.matchCount).toBe(1)
  })
})

describe('one item of a list (nth=…|…)', () => {
  test('answers the n-th visible match in page order, and nothing past the end', () => {
    document.body.innerHTML = '<ul><li><a>One</a></li><li hidden><a>Gone</a></li><li><a>Two</a></li></ul>'
    expect(resolveLocator('nth=2|css=li a', document)?.element.textContent).toBe('Two')
    expect(resolveLocator('nth=2|css=li a', document)?.matchCount).toBe(1)
    expect(resolveLocator('nth=3|css=li a', document)).toBeNull()
    expect(resolveLocator('nth={{x}}|css=li a', document)).toBeNull()
  })
})

describe('list bullets are no captions', () => {
  test('one entry of a list is not the caption of the next, and a field inside an entry still has its own', () => {
    const d = dom('<ul><li>Posted 24 hours ago</li><li>Apply before 21 January</li><li><div>Country</div><div><a>Estonia</a></div></li></ul><ul><li><span>5 years of experience</span></li><li><span>Good English</span></li><li><span>Remote</span></li></ul>')
    expect(findCaptionPairs(d.root).map((pair) => pair.captionText)).toEqual(['Country'])
  })

  test('two entries side by side may still be a caption and its value', () => {
    const d = dom('<ul><li>Price</li><li>20 EUR</li></ul>')
    expect(findCaptionPairs(d.root).map((pair) => pair.captionText)).toEqual(['Price'])
  })
})
