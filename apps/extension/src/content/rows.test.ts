// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest'
import { rowAround } from './rows'

function page(html: string): Document {
  document.body.innerHTML = html
  return document
}
afterEach(() => {
  document.body.innerHTML = ''
})

const product = (title: string, price: string | null): string =>
  `<li class="product"><h3 class="title">${title}</h3>${price === null ? '' : `<span class="price">${price}</span>`}</li>`

describe('the row of a picked field', () => {
  test('a price: the rows are the products, rows without a price are in, the field is found alone in a row', () => {
    const doc = page(`<ul class="products">${product('A', '10')}${product('B', null)}${product('C', '30')}${product('D', '40')}</ul>`)
    const price = doc.querySelectorAll('.price')[2] as Element
    const found = rowAround(doc, price)
    expect(found).toMatchObject({ ok: true, rows: { count: 4 }, position: 4, presentIn: 3 })
    if (!found.ok) return
    expect(found.fields[0]).toBe('css=span.price')
    expect(found.rows.locator).toMatch(/li/)
  })

  test('further fields of an open repeat are looked for in the repeat\'s own rows', () => {
    const doc = page(`<ul class="products">${product('A', '10')}${product('B', null)}${product('C', '30')}</ul>`)
    const first = rowAround(doc, doc.querySelector('.price') as Element)
    if (!first.ok) throw new Error('no rows')
    const title = rowAround(doc, doc.querySelectorAll('.title')[2] as Element, first.rows.locator)
    expect(title).toMatchObject({ ok: true, position: 3, presentIn: 3 })
  })

  test('a field outside the repeat\'s rows is refused', () => {
    const doc = page(`<h1 id="head">Shop</h1><ul>${product('A', '10')}${product('B', '20')}</ul>`)
    const first = rowAround(doc, doc.querySelector('.price') as Element)
    if (!first.ok) throw new Error('no rows')
    expect(rowAround(doc, doc.getElementById('head') as Element, first.rows.locator)).toEqual({ ok: false, reason: 'not-in-row' })
  })

  test('an element with no look-alikes has no rows', () => {
    const doc = page('<div><p id="only">x</p></div>')
    expect(rowAround(doc, doc.getElementById('only') as Element)).toEqual({ ok: false, reason: 'no-group' })
  })

  test('rows that cannot be told apart are named as such: the prices are siblings in one flat box', () => {
    const doc = page('<div><span class="price">1</span><span class="price">2</span><span class="price">3</span></div>')
    expect(rowAround(doc, doc.querySelector('.price') as Element)).toEqual({ ok: false, reason: 'no-rows' })
  })

  test('a field whose locators find two elements in its row is not added', () => {
    const row = (): string => '<li class="product"><b class="x">old</b><b class="x">new</b></li>'
    const doc = page(`<ul>${row()}${row()}${row()}</ul>`)
    const first = doc.querySelector('li') as Element
    const found = rowAround(doc, first.querySelectorAll('.x')[1] as Element, 'css=li')
    // The path below the row still finds it alone: only the class locators are given up.
    expect(found.ok).toBe(true)
    if (found.ok) expect(found.fields.every((locator) => !locator.includes('.x'))).toBe(true)
  })
})
