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
