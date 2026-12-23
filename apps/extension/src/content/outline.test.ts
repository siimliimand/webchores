// @vitest-environment jsdom
/**
 * Tests for the page outline (add-guided-builder tasks 2.1 and 2.2,
 * design decision 4) and its id → element index.
 *
 * The scenarios mirror the specs and the design text: masking (a filled
 * search box shows only its placeholder — the privacy spec's own example),
 * password fields get no entry at all, the 400-entry / ~24k-character caps
 * with the truncation note, open shadow roots walked, viewport-first
 * ordering, cross-origin frames listed but never descended, same-origin
 * frames walked with a `frame` label, the "more"/"region" follow-ups, and
 * the locator handoff (`locatorCandidatesFor`) answering the recorder's
 * ranked candidates for a resolved id — including for an element that
 * lives inside a same-origin frame, counted against that frame's own
 * document.
 *
 * jsdom has no layout: the default viewport check answers false for every
 * element (document order survives), and the viewport-first case injects
 * `isInViewport`. Same-origin iframes work against jsdom's about:blank
 * documents; the cross-origin case injects `frameDocument`/`frameLabel`,
 * since jsdom cannot simulate a foreign origin.
 */

import { describe, expect, test } from 'vitest'
import { buildOutline, buildOutlineMore, buildOutlineRegion, visibleElements, type OutlineEntry, type PageOutline } from './outline'
import { locatorCandidatesFor } from './outlineIndex'

/** A standalone document per test (the readRows.test.ts staging — keeps tests off the shared body). */
function docWith(html: string): Document {
  const doc = document.implementation.createHTMLDocument('outline test')
  doc.body.innerHTML = html
  return doc
}

function entryByName(outline: PageOutline, name: string): OutlineEntry | undefined {
  return outline.entries.find((entry) => entry.name === name)
}

describe('buildOutline — masking and privacy', () => {
  test('a filled search box shows only its placeholder; the raw value appears nowhere (privacy spec scenario)', () => {
    const doc = docWith('<input type="search" aria-label="Search" value="Acme Ltd"><button>Go</button>')
    const { outline, masking } = buildOutline(doc)
    const search = entryByName(outline, 'Search')
    expect(search).toBeDefined()
    expect(search?.nearby).toContain('{{v1}}')
    expect(JSON.stringify(outline)).not.toContain('Acme Ltd')
    expect(masking).toEqual([{ placeholderName: 'v1', type: 'text', value: 'Acme Ltd' }])
  })

  test('a field with no label names itself with the masked value; month values classify as month', () => {
    const doc = docWith('<input type="text" value="October 2026">')
    const { outline, masking } = buildOutline(doc)
    const field = outline.entries.find((entry) => entry.role === 'textbox')
    expect(field?.name).toBe('{{v1}}')
    expect(masking).toEqual([{ placeholderName: 'v1', type: 'month', value: 'October 2026' }])
  })

  test('masking is outline-wide and one value maps to one placeholder', () => {
    // The typed value also sits in page text (a heading) — the spec scopes
    // "no raw value" to the WHOLE outline, so the heading is masked too.
    const doc = docWith(
      '<h1>Acme Ltd annual report</h1>' +
        '<input type="text" aria-label="Company" value="Acme Ltd">' +
        '<input type="text" aria-label="Also company" value="Acme Ltd">',
    )
    const { outline, masking } = buildOutline(doc)
    expect(masking).toEqual([{ placeholderName: 'v1', type: 'text', value: 'Acme Ltd' }])
    expect(entryByName(outline, '{{v1}} annual report')).toBeDefined()
    expect(entryByName(outline, 'Company')?.nearby).toContain('{{v1}}')
    expect(entryByName(outline, 'Also company')?.nearby).toContain('{{v1}}')
    expect(JSON.stringify(outline)).not.toContain('Acme Ltd')
  })

  test('a password field gets NO entry at all — not even a redacted one', () => {
    const doc = docWith('<form><input type="password" value="hunter2" aria-label="Password"><button>Sign in</button></form>')
    const { outline, index } = buildOutline(doc)
    expect(JSON.stringify(outline)).not.toContain('hunter2')
    expect(outline.entries.some((entry) => entry.role === 'textbox')).toBe(false)
    // The rest of the form is still outlined.
    expect(outline.entries.some((entry) => entry.role === 'button' && entry.name === 'Sign in')).toBe(true)
    expect(index.resolve('e1')).not.toBeNull()
  })

  test('a password-autocomplete token hides the field too', () => {
    const doc = docWith('<input type="text" autocomplete="current-password" value="s3cret"><button>Log in</button>')
    const { outline } = buildOutline(doc)
    expect(JSON.stringify(outline)).not.toContain('s3cret')
    expect(outline.entries.some((entry) => entry.role === 'textbox')).toBe(false)
  })

  test('entries carry only id/role/name/nearby/state/frame — no selectors anywhere', () => {
    const doc = docWith('<button aria-label="One"><span>x</span></button><input type="text" aria-label="Two" value="v">')
    const { outline } = buildOutline(doc)
    const allowed = new Set(['id', 'role', 'name', 'nearby', 'state', 'frame'])
    for (const entry of outline.entries) {
      for (const key of Object.keys(entry)) {
        expect(allowed.has(key)).toBe(true)
      }
    }
    expect(JSON.stringify(outline)).not.toMatch(/css=|text=|attr:[a-z]+=|pos=\d+/)
  })

  test('checkbox state and disabled ride the state field; visible only (no hidden text)', () => {
    const doc = docWith(
      '<div><input type="checkbox" checked><label>Email me</label></div>' +
        '<button disabled>Frozen</button>' +
        '<button hidden>Invisible</button>',
    )
    const { outline } = buildOutline(doc)
    const checkbox = outline.entries.find((entry) => entry.role === 'checkbox')
    expect(checkbox?.state).toBe('checked')
    expect(checkbox?.nearby).toContain('Email me')
    expect(entryByName(outline, 'Frozen')?.state).toBe('disabled')
    expect(entryByName(outline, 'Invisible')).toBeUndefined()
  })
})

describe('buildOutline — contents', () => {
  test('headings, landmarks and interactive elements are listed', () => {
    const doc = docWith('<main><h1>Reports</h1><a href="/r">Download</a></main><nav><a href="#x">Jump</a></nav>')
    const { outline } = buildOutline(doc)
    expect(entryByName(outline, 'Reports')?.role).toBe('heading')
    expect(entryByName(outline, 'Download')?.role).toBe('link')
    expect(outline.entries.some((entry) => entry.role === 'main')).toBe(true)
    expect(outline.entries.some((entry) => entry.role === 'navigation')).toBe(true)
  })

  test('table headers are listed and the table entry samples the first rows (decision 4)', () => {
    const doc = docWith(
      '<table aria-label="Recent orders">\n' +
        '  <tr>\n    <th>Order</th>\n    <th>Status</th>\n  </tr>\n' +
        '  <tr>\n    <td><a href="/o/1001">1001</a></td>\n    <td>Shipped</td>\n  </tr>\n' +
        '  <tr>\n    <td>1002</td>\n    <td>Pending</td>\n  </tr>\n' +
        '  <tr>\n    <td>1003</td>\n    <td>Open</td>\n  </tr>\n' +
        '</table>',
    )
    const { outline } = buildOutline(doc)
    const table = outline.entries.find((entry) => entry.role === 'table')
    expect(table?.name).toBe('Recent orders')
    expect(table?.nearby).toContain('Order Status')
    expect(table?.nearby).toContain('1001 Shipped')
    expect(table?.nearby).toContain('1002 Pending')
    expect(outline.entries.filter((entry) => entry.role === 'columnheader').map((entry) => entry.name)).toEqual(['Order', 'Status'])
    // "row with a link": the first data row earns its own entry, the bare
    // rows stay represented through the sample only.
    const row = outline.entries.find((entry) => entry.role === 'row')
    expect(row?.name).toContain('1001')
    expect(outline.entries.filter((entry) => entry.role === 'row').length).toBe(1)
  })
})

describe('buildOutline — shadow DOM and frames', () => {
  test('open shadow roots are walked; shadow-internal entries are included', () => {
    const doc = docWith('<div id="host"></div><button>Plain</button>')
    const host = doc.getElementById('host')
    if (host === null) throw new Error('host missing')
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button>Save draft</button>'
    const { outline } = buildOutline(doc)
    expect(entryByName(outline, 'Save draft')).toBeDefined()
    expect(entryByName(outline, 'Plain')).toBeDefined()
  })

  test('a same-origin iframe is walked and its entries carry the frame label', () => {
    document.body.innerHTML = ''
    const iframe = document.createElement('iframe')
    iframe.title = 'Payments'
    document.body.appendChild(iframe)
    if (iframe.contentDocument !== null) iframe.contentDocument.body.innerHTML = '<button>Frame Btn</button>'
    const { outline } = buildOutline(document)
    const entry = entryByName(outline, 'Frame Btn')
    expect(entry).toBeDefined()
    expect(entry?.frame).toBe('Payments')
  })

  test('a cross-origin iframe is listed as one frame entry and never descended', () => {
    document.body.innerHTML = ''
    const own = document.createElement('iframe')
    own.title = 'Own'
    document.body.appendChild(own)
    if (own.contentDocument !== null) own.contentDocument.body.innerHTML = '<button>Inside own</button>'
    const foreign = document.createElement('iframe')
    foreign.setAttribute('data-cross', 'yes')
    document.body.appendChild(foreign)
    // If the walk wrongly descended, this button would leak into the outline.
    if (foreign.contentDocument !== null) foreign.contentDocument.body.innerHTML = '<button>Hidden abroad</button>'
    const { outline, index } = buildOutline(document, {
      frameDocument: (iframe) => (iframe.getAttribute('data-cross') === 'yes' ? null : (iframe as HTMLIFrameElement).contentDocument),
      frameLabel: (iframe) => (iframe.getAttribute('data-cross') === 'yes' ? 'https://ads.example' : 'Own'),
    })
    const frameEntry = outline.entries.find((entry) => entry.role === 'frame')
    expect(frameEntry?.name).toBe('https://ads.example')
    expect(JSON.stringify(outline)).not.toContain('Hidden abroad')
    const ownButton = entryByName(outline, 'Inside own')
    expect(ownButton?.frame).toBe('Own')
    // The frame entry's id maps to the IFRAME element — the "show me" path acts on it.
    const element = index.resolve(frameEntry?.id ?? '')
    expect(element?.tagName.toLowerCase()).toBe('iframe')
  })
})

describe('buildOutline — ordering and caps', () => {
  test('viewport entries come first, then the rest in document order (stable)', () => {
    const doc = docWith(
      '<a href="#a">Alpha</a><button data-vp="yes">Bravo</button><a href="#c">Charlie</a><input type="text" data-vp="yes" aria-label="Delta">',
    )
    const { outline } = buildOutline(doc, { isInViewport: (el) => el.getAttribute('data-vp') === 'yes' })
    expect(outline.entries.map((entry) => entry.name)).toEqual(['Bravo', 'Delta', 'Alpha', 'Charlie'])
    expect(outline.truncated).toBe(false)
  })

  test('the default viewport check answers false without layout (document order survives)', () => {
    const doc = docWith('<button>One</button><button>Two</button>')
    const { outline } = buildOutline(doc)
    expect(outline.entries.map((entry) => entry.name)).toEqual(['One', 'Two'])
  })

  test('capped at 400 entries with the truncation note; the index keeps the rest', () => {
    // Minimal entries (~51 JSON chars each) so the ENTRY cap binds before the char cap.
    const doc = docWith(Array.from({ length: 410 }, () => '<button aria-label="OK"></button>').join(''))
    const { outline, index } = buildOutline(doc)
    expect(outline.entries.length).toBe(400)
    expect(outline.truncated).toBe(true)
    expect(outline.note).toContain('truncated')
    expect(outline.note).toContain('"more"')
    expect(outline.note).toContain('"region"')
    expect(outline.entries[399]?.id).toBe('e400')
    // The dropped entries stay resolvable — "more" serves them.
    expect(index.resolve('e405')).not.toBeNull()
    expect(index.resolve('e410')).not.toBeNull()
  })

  test('capped at ~24k characters when long entries bind first', () => {
    const doc = docWith(Array.from({ length: 300 }, () => `<button aria-label="${'x'.repeat(100)}"></button>`).join(''))
    const { outline } = buildOutline(doc)
    expect(outline.truncated).toBe(true)
    expect(outline.entries.length).toBeGreaterThanOrEqual(100)
    expect(outline.entries.length).toBeLessThan(300)
    const characters = outline.entries.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0)
    expect(characters).toBeLessThanOrEqual(24_000)
  })
})

describe('buildOutlineMore and buildOutlineRegion — follow-ups', () => {
  function wideDoc(): Document {
    return docWith(Array.from({ length: 120 }, (_, i) => `<button aria-label="b${i}"></button>`).join(''))
  }

  test('"more" returns a window of entries around the requested id', () => {
    const { index } = buildOutline(wideDoc())
    const more = buildOutlineMore(index, 'e60')
    expect(more.entries.length).toBe(80)
    expect(more.entries[0]?.id).toBe('e20')
    expect(more.entries[79]?.id).toBe('e99')
    expect(more.truncated).toBe(false)
  })

  test('"more" with an unknown id answers with a note, not an error', () => {
    const { index } = buildOutline(wideDoc())
    const more = buildOutlineMore(index, 'e999')
    expect(more.entries).toEqual([])
    expect(more.note).toContain('Unknown outline id')
  })

  test('"region" returns the entries inside one landmark, landmark entry included', () => {
    const doc = docWith('<main><h1>Reports</h1><button>Refresh</button></main><nav><a href="#x">Jump</a></nav><button>Outside</button>')
    const { index } = buildOutline(doc)
    const region = buildOutlineRegion(index, 'main')
    const names = region.entries.map((entry) => entry.name)
    expect(names).toContain('Reports')
    expect(names).toContain('Refresh')
    expect(names.some((name) => name.startsWith('Reports'))) // the main element itself leads the region
    expect(names).not.toContain('Jump')
    expect(names).not.toContain('Outside')
  })

  test('"region" for a missing landmark answers with a note', () => {
    const { index } = buildOutline(docWith('<button>Only</button>'))
    const region = buildOutlineRegion(index, 'banner')
    expect(region.entries).toEqual([])
    expect(region.note).toContain('No "banner"')
  })
})

describe('OutlineIndex — resolution and the locator handoff (task 2.2)', () => {
  test('unknown ids resolve to null', () => {
    const { index } = buildOutline(docWith('<button>Only</button>'))
    expect(index.resolve('e2')).toBeNull()
    expect(index.resolve('nope')).toBeNull()
  })

  test('a stale id (element removed since the build) resolves to null', () => {
    const doc = docWith('<div id="wrap"><button>Vanishing</button></div>')
    const { index } = buildOutline(doc)
    const element = index.resolve('e1')
    if (element === null) throw new Error('expected the entry to resolve before removal')
    element.remove()
    expect(index.resolve('e1')).toBeNull()
    expect(locatorCandidatesFor(index, 'e1', doc)).toBeNull()
  })

  test('entryFor is the reverse lookup the pick mode needs', () => {
    const doc = docWith('<button>Picked</button><button>Other</button>')
    const { index } = buildOutline(doc)
    const element = index.resolve('e1')
    if (element === null) throw new Error('expected e1 to resolve')
    expect(index.entryFor(element)?.id).toBe('e1')
    expect(index.entryFor(document.createElement('div'))).toBeNull()
  })

  test('locatorCandidatesFor hands a resolved id to computeLocatorCandidates', () => {
    const doc = docWith('<button id="save">Save changes</button>')
    const { outline, index } = buildOutline(doc)
    const button = outline.entries.find((entry) => entry.role === 'button')
    if (button === undefined) throw new Error('expected a button entry')
    const candidates = locatorCandidatesFor(index, button.id, doc)
    expect(candidates).not.toBeNull()
    expect(candidates?.length).toBeGreaterThan(0)
    // Ranked order: the role candidate leads, and it matches exactly one element.
    expect(candidates?.[0]?.locator).toBe('role=button[name=Save changes]')
    expect(candidates?.[0]?.matches).toBe(1)
  })

  test('a frame-internal element is counted against its own frame document', () => {
    document.body.innerHTML = ''
    const iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    if (iframe.contentDocument !== null) iframe.contentDocument.body.innerHTML = '<button>Frame Btn</button>'
    const { outline, index } = buildOutline(document)
    const entry = entryByName(outline, 'Frame Btn')
    if (entry === undefined) throw new Error('expected the frame-internal button to be outlined')
    const candidates = locatorCandidatesFor(index, entry.id, document)
    expect(candidates).not.toBeNull()
    // Against the TOP document the element is invisible to every query —
    // only the frame's own document gives the honest matches count.
    expect(candidates?.[0]?.matches).toBe(1)
  })
})

describe('captions with a value (add-builder-conditions-and-paging 4.2)', () => {
  const ad = '<div><div>Töö tüüp</div><div>täistööaeg või osaline tööaeg</div><div>Asukoht</div><div>Tallinn</div></div>'

  test('a caption has an entry marked as having a value, and the value is nowhere in the outline', () => {
    const { outline } = buildOutline(docWith(ad))
    const entry = outline.entries.find((candidate) => candidate.name === 'Töö tüüp')
    expect(entry).toMatchObject({ role: 'caption', state: 'has value' })
    expect(JSON.stringify(outline)).not.toContain('täistööaeg')
    expect(JSON.stringify(outline)).not.toContain('Tallinn')
  })

  test('the title of the page written again is no caption of the text below it', () => {
    document.body.innerHTML = '<h1>Python developer</h1><div><div>Python developer</div><div>Acme 2000 €</div></div><div><div>Job type</div><div>Full-time</div></div>'
    const captions = buildOutline(document).outline.entries.filter((entry) => entry.role === 'caption').map((entry) => entry.name)
    expect(captions).toEqual(['Job type'])
  })

  test('captions come last, so the size cap drops them before a button', () => {
    const build = buildOutline(docWith(`${ad}<button>Search</button><button>Save</button>`), { maxEntries: 3 })
    expect(build.outline.entries.map((entry) => entry.name)).toEqual(['Search', 'Save', 'Töö tüüp'])
    expect(build.outline.truncated).toBe(true)
  })

  test('the same caption on every card is one entry that says how many places', () => {
    const { outline } = buildOutline(docWith(`${ad}${ad}${ad}`))
    const captions = outline.entries.filter((entry) => entry.role === 'caption' && entry.name === 'Töö tüüp')
    expect(captions).toHaveLength(1)
    expect(captions[0]?.state).toBe('has value, 3 places')
  })

  test('a caption with a field next to it is left to the field', () => {
    const { outline } = buildOutline(docWith('<div><div>Search</div><input value="Acme Ltd"></div>'))
    expect(outline.entries.some((entry) => entry.role === 'caption')).toBe(false)
    expect(JSON.stringify(outline)).not.toContain('Acme Ltd')
  })

  test('a heading or a link is not turned into a caption', () => {
    const { outline } = buildOutline(docWith('<div><h2>Title</h2><div>text</div></div><div><a href="/x">Link</a><div>more</div></div>'))
    expect(outline.entries.some((entry) => entry.role === 'caption')).toBe(false)
  })
})

describe('buildOutline: what appeared since the page was marked', () => {
  const list = `<ul>${Array.from({ length: 12 }, (_, i) => `<li><a href="/job/${i + 1}">Job ${i + 1}</a></li>`).join('')}</ul>`
  const panel = '<div role="dialog" id="panel" hidden><h2>Preview</h2><a href="/apply">Apply now</a><dl><dt>Region</dt><dd>Anywhere</dd></dl></div>'
  const opened = (): { doc: Document; seen: WeakSet<Element> } => {
    const doc = docWith(`${list}${panel}<button>Below</button>`)
    const seen = visibleElements(doc)
    doc.getElementById('panel')?.removeAttribute('hidden')
    return { doc, seen }
  }
  const names = (outline: PageOutline): string[] => outline.entries.map((entry) => entry.name)

  test('comes first, its captions too, and says it is in a dialog', () => {
    const { doc, seen } = opened()
    const { outline, appeared, index } = buildOutline(doc, { seen })
    expect(outline.entries[0]?.role).toBe('dialog')
    expect(names(outline).slice(1, 4)).toEqual(['Preview', 'Apply now', 'Region'])
    expect(names(outline)[4]).toBe('Job 1')
    expect(names(outline).at(-1)).toBe('Below')
    expect(appeared).toEqual({ entries: 4, dialog: true })
    expect(outline.entries.map((entry) => entry.id)).toEqual(outline.entries.map((_, i) => `e${i + 1}`))
    expect(index.resolve('e3')?.textContent).toBe('Apply now')
  })

  test('nothing new, and new things outside a dialog, are said as such; without a mark nothing is said', () => {
    const doc = docWith(list)
    const seen = visibleElements(doc)
    expect(buildOutline(doc, { seen }).appeared).toEqual({ entries: 0, dialog: false })
    doc.body.insertAdjacentHTML('beforeend', '<button>More</button>')
    const built = buildOutline(doc, { seen })
    expect(built.appeared).toEqual({ entries: 1, dialog: false })
    expect(names(built.outline)[0]).toBe('More')
    expect(buildOutline(doc).appeared).toBeUndefined()
    expect(names(buildOutline(doc).outline).at(-1)).toBe('More')
  })

  test('a caption that stands elsewhere already is the new one', () => {
    const doc = docWith('<dl><dt>Region</dt><dd>Old</dd></dl><div id="panel"></div>')
    const seen = visibleElements(doc)
    ;(doc.getElementById('panel') as HTMLElement).innerHTML = '<dl><dt id="new">Region</dt><dd>New</dd></dl>'
    const { outline, index, appeared } = buildOutline(doc, { seen })
    expect(outline.entries[0]).toMatchObject({ role: 'caption', name: 'Region', state: 'has value, 2 places' })
    expect(index.resolve('e1')?.id).toBe('new')
    expect(appeared?.entries).toBe(1)
  })
})

describe('buildOutline: a list that would not fit is shortened', () => {
  const html = `<ul>${Array.from({ length: 50 }, (_, i) => `<li><a href="/job/${i + 1}">Job ${i + 1}</a></li>`).join('')}</ul><button>Preview action</button>`

  test('to its first 3, so that the rest of the page fits; the dropped ids still resolve', () => {
    const { outline, index } = buildOutline(docWith(html), { marks: true, maxEntries: 10 })
    expect(outline.entries.map((entry) => entry.name)).toEqual(['Job 1', 'Job 2', 'Job 3', 'Preview action'])
    expect(outline.entries.map((entry) => entry.id)).toEqual(['e1', 'e2', 'e3', 'e51'])
    expect(outline.entries[2]?.group).toEqual({ n: 3, of: 50 })
    expect(outline.truncated).toBe(true)
    expect(outline.note).toContain('shortened to their first 3')
    expect(outline.note).toContain('4 of 51 entries')
    expect(index.resolve('e40')?.textContent).toBe('Job 40')
    expect(index.resolve('e51')?.textContent).toBe('Preview action')
    expect(buildOutlineMore(index, 'e3').entries.map((entry) => entry.id)).toContain('e40')
  })

  test('says both when it is still too long', () => {
    const { outline } = buildOutline(docWith(html), { marks: true, maxEntries: 2 })
    expect(outline.entries).toHaveLength(2)
    expect(outline.note).toContain('shortened')
    expect(outline.note).toContain('still truncated')
  })

  test('not when everything fits, and not without marks', () => {
    const fits = buildOutline(docWith(html), { marks: true }).outline
    expect(fits.entries).toHaveLength(51)
    expect(fits.truncated).toBe(false)
    const plain = buildOutline(docWith(html), { maxEntries: 10 }).outline
    expect(plain.entries.map((entry) => entry.name).at(-1)).toBe('Job 10')
    expect(plain.note).toContain('Outline truncated to 10 of 51')
  })
})
