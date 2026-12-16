// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { JSDOM } from 'jsdom'
import { findCaptionPairs, resolveLocatorCandidates } from './locators'

function body(html: string): HTMLElement {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document.body
}
function texts(root: ParentNode, locator: string): string[] {
  return resolveLocatorCandidates(locator, root).map((el) => (el.textContent ?? '').trim())
}

describe('beside= caption locator', () => {
  test('definition list', () => {
    const d = body('<dl><dt>Töö tüüp</dt><dd>osaline tööaeg</dd><dt>Asukoht</dt><dd>Tallinn</dd></dl>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual(['osaline tööaeg'])
  })
  test('a heading above a short list of fields is not the caption of that list', () => {
    const d = body('<main><h1>Ad number 0</h1><dl><dt>Töö tüüp</dt><dd>osaline tööaeg</dd><dt>Asukoht</dt><dd>Tallinn</dd></dl></main>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual(['osaline tööaeg'])
    expect(findCaptionPairs(d).map((pair) => pair.captionText)).toEqual(['Töö tüüp', 'Asukoht'])
  })
  test('a heading above a box of fields made of blocks is not the caption of that box', () => {
    const field = (caption: string, value: string) => `<div><div><svg></svg></div><div><div>${caption}</div><div><b>${value}</b></div></div></div>`
    const d = body(`<aside><h2>Info</h2><div>${field('Asukoht', 'Tallinn')}${field('Brutopalk', '2000 €/kuus')}${field('Töö tüüp', 'täistööaeg')}</div></aside>`)
    expect(texts(d, 'beside=Brutopalk')).toEqual(['2000 €/kuus'])
    expect(findCaptionPairs(d).map((pair) => pair.captionText)).toEqual(['Asukoht', 'Brutopalk', 'Töö tüüp'])
  })
  // The same three fields as different sites write them; each with a heading above.
  const LAYOUTS: Record<string, (caption: string, value: string) => string> = {
    'spans in a list item': (c, v) => `<li><span>${c}</span><span>${v}</span></li>`,
    'spans in a paragraph': (c, v) => `<p><span>${c}:</span> <span>${v}</span></p>`,
    'bold caption in a div': (c, v) => `<div><strong>${c}</strong><span>${v}</span></div>`,
    'blocks with an icon beside them': (c, v) => `<div><i class="icon"></i><div>${c}</div><div>${v}</div></div>`,
    'blocks below an icon wrapper': (c, v) => `<div><div><svg></svg></div><div><div>${c}</div><div><b>${v}</b></div></div></div>`,
    'label and value as a grid of sections': (c, v) => `<section><h4>${c}</h4><p>${v}</p></section>`,
    'table rows with th': (c, v) => `<table><tr><th>${c}</th><td>${v}</td></tr></table>`,
    'a definition list in wrappers': (c, v) => `<dl><div><dt>${c}</dt><dd>${v}</dd></div></dl>`,
  }
  test.each(Object.keys(LAYOUTS))('every field is found by its caption: %s', (name) => {
    const row = LAYOUTS[name] as (caption: string, value: string) => string
    const colon = name === 'spans in a paragraph' ? ':' : ''
    const fields: Array<[string, string]> = [['Invoice number', 'A-17'], ['Amount due', '120.00 EUR'], ['Due date', '1 May 2026'], ['Status', 'Open']]
    for (const order of [fields, [...fields].reverse()]) {
      const d = body(`<main><h2>Details</h2><div>${order.map(([c, v]) => row(c, v)).join('')}</div></main>`)
      for (const [caption, value] of fields) expect(texts(d, `beside=${caption}${colon}`)).toEqual([value])
    }
  })
  test('an address of several lines is still one value', () => {
    const d = body('<div><h2>Aadress</h2><div><div>Tartu mnt 84B</div><div>Tallinn</div></div></div>')
    expect(texts(d, 'beside=Aadress')).toEqual(['Tartu mnt 84BTallinn'])
  })
  test('table row', () => {
    const d = body('<table><tr><th>Töö tüüp</th><td>täistööaeg</td></tr></table>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual(['täistööaeg'])
  })
  test('sibling divs, in any field order', () => {
    const a = body('<div><div>Asukoht</div><div>Tartu</div><div>Töö tüüp</div><div>osaline</div></div>')
    const b = body('<div><div>Töö tüüp</div><div>täis</div><div>Asukoht</div><div>Tartu</div></div>')
    expect(texts(a, 'beside=Töö tüüp')).toEqual(['osaline'])
    expect(texts(b, 'beside=Töö tüüp')).toEqual(['täis'])
  })
  test('caption wrapped in an inline element uses the parent', () => {
    const d = body('<div><div><span>Töö tüüp</span></div><div>osaline</div></div>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual(['osaline'])
  })
  test('ignores case and extra spaces in the caption', () => {
    const d = body('<div><div> töö   TÜÜP </div><div>osaline</div></div>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual(['osaline'])
  })
  test('a caption inside a paragraph is not a caption', () => {
    const d = body('<p><b>Töö tüüp</b>: osaline tööaeg, sobib õppijale</p>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual([])
    expect(findCaptionPairs(d)).toEqual([])
  })
  test('a sentence that contains the caption does not match', () => {
    const d = body('<div><div>Vaata ka Töö tüüp filtrit</div><div>x</div></div>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual([])
  })
  test('two equal captions with different values give two candidates', () => {
    const d = body('<div><div>Töö tüüp</div><div>osaline</div></div><div><div>Töö tüüp</div><div>täis</div></div>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual(['osaline', 'täis'])
  })
  test('a caption without a value finds nothing', () => {
    expect(texts(body('<div><div>Töö tüüp</div></div>'), 'beside=Töö tüüp')).toEqual([])
  })
  test('hidden captions are skipped', () => {
    const d = body('<div hidden><div>Töö tüüp</div><div>osaline</div></div>')
    expect(texts(d, 'beside=Töö tüüp')).toEqual([])
  })
  test('a value is not also the caption of the next field', () => {
    const d = body('<div><div>Töö tüüp</div><div>osaline</div><div>Asukoht</div><div>Tallinn</div></div>')
    expect(findCaptionPairs(d).map((pair) => pair.captionText)).toEqual(['Töö tüüp', 'Asukoht'])
    expect(texts(d, 'beside=osaline')).toEqual([])
  })
})
