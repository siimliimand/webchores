// @vitest-environment jsdom
import { beforeEach, describe, expect, test } from 'vitest'
import { buildOutline } from './outline'

const ADS = ['Chef', 'Driver', 'Payment specialist', 'Nurse']
const page = () =>
  `<main><ul>${ADS.map((name, i) => `<li class="ad${i === 0 ? ' active' : ''}"><h2><a class="title" href="/ad/${i}">${name}</a></h2><a class="save" href="/save/${i}">Save</a></li>`).join('')}</ul>
   <div class="pagination"><a href="?p=1">1</a><a href="?p=2">2</a><a href="?p=3">3</a><a href="?p=2">Next</a></div>
   <a href="/about">About us</a></main>`

describe('list and pager marks (add-ai-led-building 4.1)', () => {
  beforeEach(() => {
    document.body.innerHTML = page()
  })
  const build = (marks: boolean, maxCharacters?: number) => buildOutline(document, { marks, ...(maxCharacters !== undefined ? { maxCharacters } : {}) }).outline

  test('the items of a list are numbered, two lists on the same cards apart', () => {
    const entries = build(true).entries
    const titles = entries.filter((entry) => entry.role === 'link' && ADS.includes(entry.name))
    expect(titles.map((entry) => entry.group)).toEqual([1, 2, 3, 4].map((n) => ({ n, of: 4 })))
    expect(entries.filter((entry) => entry.name === 'Save').map((entry) => entry.group?.of)).toEqual([4, 4, 4, 4])
    expect(entries.find((entry) => entry.name === 'About us')?.group).toBeUndefined()
  })

  test('the controls of result pages are marked, and nothing else', () => {
    expect(build(true).entries.filter((entry) => entry.pager === true).map((entry) => entry.name)).toEqual(['1', '2', '3', 'Next'])
  })

  test('no text is added: without the two fields the outline is the unmarked one', () => {
    const marked = build(true).entries.map((entry) => ({ ...entry, group: undefined, pager: undefined }))
    expect(marked).toEqual(build(false).entries)
    expect(JSON.stringify(build(false))).not.toMatch(/"group"|"pager"/)
  })

  test('the size limit holds with the marks', () => {
    const limited = build(true, 500)
    expect(limited.truncated).toBe(true)
    expect(limited.entries.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0)).toBeLessThanOrEqual(500)
  })
})
