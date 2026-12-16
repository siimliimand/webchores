// @vitest-environment jsdom
/**
 * Locator candidate tests (tasks 2.3, 2.3a): every candidate class is
 * emitted in ranked order, `matches` counts under the runner resolver's
 * semantics (same visibility rules, same name comparison, same shadow
 * piercing), ambiguous candidates carry the `within` row/list-item scope,
 * and every emitted string round-trips through the schema's `parseLocator`.
 */

import { describe, expect, test } from 'vitest'
import { parseLocator } from '@bwa/workflow-schema'
import { computeLocatorCandidates, cssPath, isGeneratedId } from './locators'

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

/* ------------------------------------------------------------------ */
/* Ranking and syntax                                                  */
/* ------------------------------------------------------------------ */

describe('computeLocatorCandidates — ranking and syntax', () => {
  test('emits every candidate class in ranked order for a labelled button', () => {
    const doc = docWith('<form><label for="go">Run report</label><input id="go" type="hidden"/><button id="run" data-testid="run-report" aria-label="Run report">Run</button></form>')
    const target = el(doc, '#run')
    const candidates = computeLocatorCandidates(doc, target)
    const classes = candidates.map((candidate) => parseLocator(candidate.locator)?.kind)
    expect(classes).toContain('role')
    expect(classes).toContain('attr')
    expect(classes).toContain('text')
    expect(classes).toContain('css')
    expect(classes).toContain('pos')
    // Ranked order: first role, then label/attr, then text, css, pos.
    expect(classes.indexOf('role')).toBeLessThan(classes.indexOf('attr') ?? 0)
    expect(classes.indexOf('attr')).toBeLessThan(classes.indexOf('text') ?? 0)
    expect(classes.indexOf('text')).toBeLessThan(classes.indexOf('css') ?? 0)
    expect(classes.indexOf('css')).toBeLessThan(classes.indexOf('pos') ?? 0)
  })

  test('every candidate round-trips the schema locator syntax', () => {
    const doc = docWith('<button id="save-changes" data-month="2026-03">Save changes</button>')
    const candidates = computeLocatorCandidates(doc, el(doc, '#save-changes'))
    expect(candidates.length).toBeGreaterThan(0)
    for (const candidate of candidates) {
      expect(parseLocator(candidate.locator), candidate.locator).not.toBeNull()
    }
  })
})

/* ------------------------------------------------------------------ */
/* Per-class behaviour                                                 */
/* ------------------------------------------------------------------ */

describe('role candidates', () => {
  test('explicit role and accessible name; count under resolver semantics', () => {
    const doc = docWith('<div id="form-one"><button>Save changes</button></div><div id="form-two"><button>Save changes</button></div>')
    const candidates = computeLocatorCandidates(doc, el(doc, '#form-one button'))
    const role = candidates.find((candidate) => candidate.locator.startsWith('role='))
    expect(role).toBeDefined()
    expect(role?.locator).toBe('role=button[name=Save changes]')
    expect(role?.matches).toBe(2) // two identical visible buttons
    expect(role?.within).toBe('attr:id=form-one')
  })

  test('implicit roles: link needs href, checkbox, combobox for select', () => {
    const doc = docWith('<a href="/files/x.pdf">Download</a><input type="checkbox"/><select><option value="a">A</option></select>')
    const link = computeLocatorCandidates(doc, el(doc, 'a'))
    expect(link.some((candidate) => candidate.locator.startsWith('role=link'))).toBe(true)
    const checkbox = computeLocatorCandidates(doc, el(doc, 'input'))
    expect(checkbox.some((candidate) => candidate.locator.startsWith('role=checkbox'))).toBe(true)
    const select = computeLocatorCandidates(doc, el(doc, 'select'))
    expect(select.some((candidate) => candidate.locator.startsWith('role=combobox'))).toBe(true)
  })

  test('the role candidate the resolver actually resolves to the target', async () => {
    // Cross-check with the interpreter itself: the emitted role locator must
    // resolve (via resolveLocator) to exactly the target.
    const { resolveLocator } = await import('@bwa/interpreter')
    const doc = docWith('<button>Approve</button>')
    const target = el(doc, 'button')
    const role = computeLocatorCandidates(doc, target).find((candidate) => candidate.locator.startsWith('role=button'))
    expect(role).toBeDefined()
    expect(resolveLocator(role?.locator ?? '', doc)?.element).toBe(target)
  })
})

describe('label candidates', () => {
  test('label[for] and wrapping labels; the label locator resolves to the control', async () => {
    const { resolveLocator } = await import('@bwa/interpreter')
    const doc = docWith('<label for="user">Username</label><input id="user"/><span><label>Password<input type="password"/></label></span>')
    const user = computeLocatorCandidates(doc, el(doc, '#user'))
    expect(user.some((candidate) => candidate.locator === 'label=Username' && candidate.matches === 1)).toBe(true)
    const password = computeLocatorCandidates(doc, el(doc, 'input[type="password"]'))
    expect(password.some((candidate) => candidate.locator === 'label=Password' && candidate.matches === 1)).toBe(true)
    expect(resolveLocator('label=Username', doc)?.element).toBe(el(doc, '#user'))
  })
})

describe('attr candidates', () => {
  test('id, name, data-testid and aria-* the target actually carries', () => {
    const doc = docWith('<select id="month-filter" name="month" data-testid="month" aria-label="Month"><option value="">All months</option></select>')
    const candidates = computeLocatorCandidates(doc, el(doc, '#month-filter'))
    const locators = candidates.map((candidate) => candidate.locator)
    expect(locators).toContain('attr:id=month-filter')
    expect(locators).toContain('attr:name=month')
    expect(locators).toContain('attr:data-testid=month')
    expect(locators).toContain('attr:aria-label=Month')
    for (const locator of locators.filter((candidate) => candidate.startsWith('attr:'))) {
      expect(candidates.find((candidate) => candidate.locator === locator)?.matches).toBe(1)
    }
  })

  test('duplicate attribute values count honestly (matches > 1 → within proposal)', () => {
    const doc = docWith('<div id="one"><button name="action">One</button></div><div id="two"><button name="action">Two</button></div>')
    const candidates = computeLocatorCandidates(doc, el(doc, '#one button'))
    const attr = candidates.find((candidate) => candidate.locator === 'attr:name=action')
    expect(attr?.matches).toBe(2)
    expect(attr?.within).toBe('attr:id=one')
  })
})

describe('text candidates', () => {
  test('ambiguous repeated text counts the finalists the resolver cannot distinguish', () => {
    const doc = docWith(`
      <table id="statements"><tbody>
        <tr data-month="2026-02"><td>February 2026</td><td><a href="/f/2">Download</a></td></tr>
        <tr data-month="2026-03"><td>March 2026</td><td><a href="/f/3">Download</a></td></tr>
      </tbody></table>`)
    const candidates = computeLocatorCandidates(doc, el(doc, 'tr[data-month="2026-03"] a'))
    const text = candidates.find((candidate) => candidate.locator === 'text=Download')
    expect(text).toBeDefined()
    expect(text?.matches).toBe(2) // the resolver's tie-break cannot tell the two links apart
    expect(text?.within).toBe('attr:data-month=2026-03') // the row, uniquely identified
  })

  test('unique text matches exactly one element', () => {
    const doc = docWith('<h1>Statements</h1><p>Account number 1234567890</p>')
    const candidates = computeLocatorCandidates(doc, el(doc, 'h1'))
    const text = candidates.find((candidate) => candidate.locator === 'text=Statements')
    expect(text?.matches).toBe(1)
    expect(text?.within).toBeUndefined()
  })
})

describe('css candidates', () => {
  test('a structural path with nth-of-type matches exactly the target', async () => {
    const { resolveLocator } = await import('@bwa/interpreter')
    const doc = docWith('<div><p>First</p><p>Second <button>Go</button></p></div>')
    const target = el(doc, 'button')
    const css = computeLocatorCandidates(doc, target).find((candidate) => candidate.locator.startsWith('css='))
    expect(css?.locator).toBe('css=div > p:nth-of-type(2) > button')
    expect(css?.matches).toBe(1)
    expect(resolveLocator(css?.locator ?? '', doc)?.element).toBe(target)
  })

  test('a target with an id anchors the path at the id', () => {
    const doc = docWith('<div id="controls"><span><button>Go</button></span></div>')
    const css = computeLocatorCandidates(doc, el(doc, 'button')).find((candidate) => candidate.locator.startsWith('css='))
    expect(css?.locator).toBe('css=#controls > span > button')
  })
})

describe('ids made anew on every page load', () => {
  test('are told from lasting ids', () => {
    for (const id of ['jobs_list_6b223fdd36ae1_Container', ':r1a:', 'radix-:r3:', 'x-3f2b8c1e-9d4a-4c1b-8a2e-1f2e3d4c5b6a']) expect(isGeneratedId(id), id).toBe(true)
    for (const id of ['mainContainer', 'item-1069429', 'order_20261216', 'facade', 'feedbacked', 'step2']) expect(isGeneratedId(id), id).toBe(false)
  })

  test('do not anchor a css path: the path climbs past them', () => {
    document.body.innerHTML = '<div id="content"><section id="list_6b223fdd36ae1"><button>Go</button></section></div>'
    expect(cssPath(document.querySelector('button') as Element)).toBe('#content > section > button')
  })
})

describe('generated attribute values are not used as locators', () => {
  const listAt = (suffix: string): string => `<ul id="jobs_list_${suffix}" data-ref="list_${suffix}"><li><a href="/a" name="ad_${suffix}">One</a></li><li><a href="/b">Two</a></li></ul>`

  test('no attr candidate carries a value that differs between two loads', () => {
    const first = docWith(listAt('6b223fdd36ae1'))
    const second = docWith(listAt('6b2247b17ec5d'))
    const locators = (doc: Document): string[] => computeLocatorCandidates(doc, el(doc, 'ul')).map((candidate) => candidate.locator)
    expect(locators(first).filter((locator) => /6b22/.test(locator))).toEqual([])
    const css = locators(first).find((locator) => locator.startsWith('css='))
    // The path made on the first load finds the list on the second.
    expect(second.querySelectorAll((css ?? '').slice(4))).toHaveLength(1)
    const link = computeLocatorCandidates(first, el(first, 'a')).map((candidate) => candidate.locator)
    expect(link.filter((locator) => /6b22/.test(locator))).toEqual([])
  })

  test('a record number in an id or attribute stays usable', () => {
    const doc = docWith('<div id="item-1069429" data-id="1069429"><button>Open</button></div>')
    const locators = computeLocatorCandidates(doc, el(doc, 'div')).map((candidate) => candidate.locator)
    expect(locators).toContain('attr:id=item-1069429')
    expect(locators).toContain('attr:data-id=1069429')
  })
})

describe('pos candidates', () => {
  test('counts 1 when the injected elementFromPoint hits the target (or a descendant)', () => {
    const doc = docWith('<button id="b">Go</button>')
    const target = el(doc, '#b')
    const candidates = computeLocatorCandidates(doc, target, { elementFromPoint: () => target })
    const pos = candidates.find((candidate) => candidate.locator.startsWith('pos='))
    expect(pos?.matches).toBe(1)
    expect(pos?.within).toBeUndefined()
  })

  test('counts 0 when the point misses and where layout is unavailable (jsdom)', () => {
    const doc = docWith('<button id="b">Go</button>')
    const candidates = computeLocatorCandidates(doc, el(doc, '#b'), { elementFromPoint: () => null })
    expect(candidates.find((candidate) => candidate.locator.startsWith('pos='))?.matches).toBe(0)
    const plain = computeLocatorCandidates(doc, el(doc, '#b'))
    expect(plain.find((candidate) => candidate.locator.startsWith('pos='))?.matches).toBe(0) // jsdom has no elementFromPoint
  })
})

/* ------------------------------------------------------------------ */
/* Shadow DOM and the `within` fallback                                */
/* ------------------------------------------------------------------ */

describe('shadow DOM', () => {
  test('candidates for a shadow-internal target count what the resolver sees', async () => {
    const { resolveLocator } = await import('@bwa/interpreter')
    const doc = docWith('<div id="host"></div>')
    const host = el(doc, '#host')
    host.attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow button</button>'
    const target = host.shadowRoot?.querySelector('button')
    if (target === null || target === undefined) throw new Error('fixture broken')
    const candidates = computeLocatorCandidates(doc, target)
    const role = candidates.find((candidate) => candidate.locator === 'role=button[name=Shadow button]')
    // deepQueryAll pierces the open root, so the resolver finds it — and so does the count.
    expect(role?.matches).toBe(1)
    expect(resolveLocator('role=button[name=Shadow button]', doc)?.element).toBe(target)
    const text = candidates.find((candidate) => candidate.locator === 'text=Shadow button')
    expect(text?.matches).toBe(1)
  })
})

describe('within proposals (task 2.3a)', () => {
  test('repeated identical buttons propose the nearest distinguishing ancestor', () => {
    const doc = docWith('<div id="panel-a"><button>Approve</button></div><div id="panel-b"><button>Approve</button></div>')
    const candidates = computeLocatorCandidates(doc, el(doc, '#panel-a button'))
    for (const candidate of candidates.filter((candidate) => candidate.matches > 1)) {
      expect(candidate.within).toBe('attr:id=panel-a')
    }
  })

  test('list items scope repeated rows', () => {
    const doc = docWith('<ul><li id="item-1"><button>Open</button></li><li id="item-2"><button>Open</button></li></ul>')
    const candidates = computeLocatorCandidates(doc, el(doc, '#item-1 button'))
    const role = candidates.find((candidate) => candidate.locator.startsWith('role=button'))
    expect(role?.matches).toBe(2)
    expect(role?.within).toBe('attr:id=item-1')
  })

  test('unambiguous candidates carry no within', () => {
    const doc = docWith('<button>Only one</button>')
    const candidates = computeLocatorCandidates(doc, el(doc, 'button'))
    for (const candidate of candidates) {
      if (candidate.matches <= 1) expect(candidate.within).toBeUndefined()
    }
  })
})
