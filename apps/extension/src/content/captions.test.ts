// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { captionOfValue, captionsAround, isMainHeading, namedOtherCaption, pageFields } from './captions'

const OTHERS = [
  { caption: 'Töö tüüp', value: 'täistööaeg' },
  { caption: 'Töö aeg', value: 'Päevane vahetus' },
  { caption: 'Id', value: '42' },
  { caption: 'Töö', value: 'x' },
]

describe('captionOfValue', () => {
  const at = (html: string, selector: string): string | null => {
    document.body.innerHTML = html
    return captionOfValue(document, document.querySelector(selector) as Element)
  }
  test('a value in its own field is found by its caption, also when a part of it was picked that is all of it', () => {
    expect(at('<div><div>Brutopalk</div><div id="v"><b>2000 €</b></div></div>', '#v')).toBe('Brutopalk')
    expect(at('<div><div>Brutopalk</div><div><b id="v">2000 €</b></div></div>', '#v')).toBe('Brutopalk')
    expect(at('<div><div>Brutopalk</div><div><b id="v">2000</b> €/kuus</div></div>', '#v')).toBeNull()
  })
  test('a whole field, caption and value together, is named by its caption; a box of several fields is not', () => {
    const field = (id: string, caption: string, value: string) => `<div id="${id}"><div><svg></svg></div><div id="${id}-in"><div>${caption}</div> <div>${value}</div></div></div>`
    const page = `<aside>${field('a', 'Asukoht', 'Tallinn')}${field('b', 'Töö tüüp', 'täistööaeg')}</aside>`
    expect(at(page, '#b')).toBe('Töö tüüp')
    expect(at(page, '#b-in')).toBe('Töö tüüp')
    expect(at(page, 'aside')).toBeNull()
  })
  test('a badge above a title, a title, and a caption that stands twice name nothing', () => {
    expect(at('<main><span>VIP</span><div id="v">Oak table</div><p>More</p></main>', '#v')).toBeNull()
    expect(at('<div><div>New</div><h1 id="v">Oak table</h1></div>', '#v')).toBeNull()
    expect(at('<p><span>Palk</span><span id="v">1</span></p><p><span>Palk</span><span>2</span></p>', '#v')).toBeNull()
  })
})

describe('isMainHeading', () => {
  const at = (html: string): boolean => {
    document.body.innerHTML = html
    return isMainHeading(document, document.querySelector('#v') as Element)
  }
  test('the only h1, a part that is all of it, or a copy of its words elsewhere', () => {
    expect(at('<h1 id="v">Jurist</h1>')).toBe(true)
    expect(at('<h1><span id="v"> Jurist </span></h1>')).toBe(true)
    expect(at('<h1>Jurist</h1><div id="v">Jurist</div>')).toBe(true)
  })
  test('other words, or two main headings: no', () => {
    expect(at('<h1>Jurist</h1><h2 id="v">Info</h2>')).toBe(false)
    expect(at('<h1>Jurist <span id="v">Tallinn</span></h1>')).toBe(false)
    expect(at('<h1 id="v">Jurist</h1><h1>Info</h1>')).toBe(false)
  })
})

describe('namedOtherCaption (design decision 5)', () => {
  test('"Töö tüüp" in the words while the element sits under "Töö aeg" asks, with the named caption', () => {
    const named = namedOtherCaption('Go on only if Töö tüüp contains osaline', 'Töö aeg', OTHERS)
    expect(named).toEqual({ caption: 'Töö tüüp', value: 'täistööaeg' })
  })
  test('both captions named, or the element\'s own named: no question', () => {
    expect(namedOtherCaption('Töö tüüp and Töö aeg', 'Töö aeg', OTHERS)).toBeNull()
    expect(namedOtherCaption('only the Töö aeg', 'Töö aeg', OTHERS)).toBeNull()
  })
  test('no caption named: no question', () => {
    expect(namedOtherCaption('keep only part-time jobs', 'Töö aeg', OTHERS)).toBeNull()
  })
  test('a short caption is ignored and a whole word is needed', () => {
    expect(namedOtherCaption('the Id is 42', 'Töö aeg', [{ caption: 'Id', value: '42' }])).toBeNull()
    expect(namedOtherCaption('Töö tüübi järgi', 'Töö aeg', [{ caption: 'Töö tüüp', value: 'x' }])).toBeNull()
  })
  test('two different captions named: no guess', () => {
    expect(namedOtherCaption('Töö tüüp or Töö aeg', 'Palk', OTHERS)).toBeNull()
  })
})

describe('captionsAround', () => {
  test('finds the caption of a value, the other captions with their values, and a column heading', () => {
    document.body.innerHTML = '<dl><dt>Töö tüüp</dt><dd id="a">täistööaeg</dd><dt>Töö aeg</dt><dd id="b">Päevane vahetus</dd></dl><table><thead><tr><th>Price</th><th>Name</th></tr></thead><tbody><tr><td id="p">12 EUR</td><td>Chair</td></tr></tbody></table>'
    const own = captionsAround(document, document.getElementById('b') as Element)
    expect(own.own).toEqual({ caption: 'Töö aeg', value: 'Päevane vahetus' })
    expect(own.others).toContainEqual({ caption: 'Töö tüüp', value: 'täistööaeg' })
    expect(captionsAround(document, document.getElementById('p') as Element).own).toEqual({ caption: 'Price', value: '12 EUR' })
  })
})

describe('the caption closest to the element', () => {
  test('a value in a definition list under a page heading is named by its own term, not by the heading', () => {
    document.body.innerHTML = '<main><h1>Ad number 0</h1><dl><dt>Töö tüüp</dt><dd id="v">osaline tööaeg</dd><dt>Asukoht</dt><dd>Tallinn</dd></dl></main>'
    expect(captionsAround(document, document.getElementById('v') as Element).own).toEqual({ caption: 'Töö tüüp', value: 'osaline tööaeg' })
  })
})

describe('pageFields (add-ai-led-building 9.2)', () => {
  test('gives each caption with its short text, and leaves out form fields, long texts and captions with two texts', () => {
    document.body.innerHTML = `<dl><dt>Job type</dt><dd>Full-time</dd><dt>About</dt><dd>${'long '.repeat(20)}</dd><dt>Password</dt><dd><input type="password" value="secret"></dd><dt>Town</dt><dd>Tartu</dd></dl><dl><dt>Town</dt><dd>Narva</dd></dl>`
    expect(pageFields(document).fields).toEqual([{ caption: 'Job type', value: 'Full-time' }])
  })
})

describe('pageFields: the longer texts', () => {
  const tags = ['AWS', 'Azure', 'Node.js', 'Python', 'React', 'TypeScript', 'PostgreSQL', 'Kubernetes', 'Terraform', 'GraphQL']
  const page = `<div><h3>Skills</h3><div>${tags.map((tag) => `<span>${tag}</span>`).join('')}</div></div><div><h3>Region</h3><p>${'Estonia, Latvia, '.repeat(10)}United   Kingdom</p></div><div><h3>Job type</h3><p>Full-time</p></div>`

  test('says which of the words are in a long field, also glued between others, and never the text', () => {
    document.body.innerHTML = page
    const { fields, long } = pageFields(document, ['python', 'node.js', 'Java', 'united kingdom', ' '])
    expect(fields).toEqual([{ caption: 'Job type', value: 'Full-time' }])
    expect(long).toEqual([
      { caption: 'Skills', words: ['python', 'node.js'] },
      { caption: 'Region', words: ['united kingdom'] },
    ])
    expect(JSON.stringify(long)).not.toContain('Kubernetes')
  })

  test('without words the long fields are named with none; form fields and captions with two long texts are left out', () => {
    document.body.innerHTML = `${page}<dl><dt>Note</dt><dd>${'x'.repeat(70)}<input value="secret"></dd><dt>About</dt><dd>${'one '.repeat(20)}</dd></dl><dl><dt>About</dt><dd>${'two '.repeat(20)}</dd></dl>`
    expect(pageFields(document).long).toEqual([
      { caption: 'Skills', words: [] },
      { caption: 'Region', words: [] },
    ])
  })
})
