// @vitest-environment jsdom
/**
 * The in-page scoped multiplicity read (add-watch-workflows task 2.2): the
 * same scope resolution as `resolveInDocument`, then EVERY row inside the
 * resolved container — page order, zero rows a valid answer (an empty
 * list), table rows carrying their cells by column-header name.
 */

import { describe, expect, test } from 'vitest'
import { readRowsInDocument } from './inpageCore'

function docWith(html: string): Document {
  const doc = document.implementation.createHTMLDocument('test')
  doc.body.innerHTML = html
  return doc
}

/** The container carries the scope's text (a heading) + the rows — the same staging the engine's fake uses. */
function board(items: string[]): string {
  return `<div role="list"><h2>Notices board</h2><ul>${items.map((text) => `<li>${text}</li>`).join('')}</ul></div>`
}

const LIST_WITHIN = { role: 'list', containsText: 'Notices' }
const TABLE_WITHIN = { role: 'table', containsText: 'Orders' }

describe('readRowsInDocument (add-watch-workflows task 2.2)', () => {
  test('reads every list row in page order; zero rows is a valid empty answer', () => {
    const doc = docWith(board(['Water outage on Monday', 'New park opening']))
    const reply = readRowsInDocument(doc, ['css=li'], LIST_WITHIN)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.rows).toEqual([{ text: 'Water outage on Monday' }, { text: 'New park opening' }])
    expect(reply.rows.every((row) => row.fields === undefined)).toBe(true) // a list has no fields

    const empty = readRowsInDocument(docWith(board([])), ['css=li'], LIST_WITHIN)
    // The port contract (mirroring the interpreter's fake): "the locator
    // matched nothing" is matched:false with rows [] and NO scope outcome —
    // the ENGINE classifies that as an empty list (broken page unless
    // allowEmpty). A scope failure, by contrast, carries `scope`.
    expect(empty.ok).toBe(false)
    if (empty.ok) throw new Error('expected the empty list to miss')
    expect(empty.scope).toBeUndefined()
  })

  test('the within scope resolves exactly one container; zero/several are the scope failure', () => {
    const missing = docWith('<div role="list"><h2>Unrelated</h2></div>')
    const miss = readRowsInDocument(missing, ['css=li'], LIST_WITHIN)
    expect(miss.ok).toBe(false)
    if (miss.ok) throw new Error('expected a not-found scope')
    expect(miss.scope).toEqual({ kind: 'not-found', count: 0 })

    const ambiguous = docWith(board(['a']) + board(['b']))
    const amb = readRowsInDocument(ambiguous, ['css=li'], LIST_WITHIN)
    expect(amb.ok).toBe(false)
    if (amb.ok) throw new Error('expected an ambiguous scope')
    expect(amb.scope).toEqual({ kind: 'ambiguous', count: 2 })
  })

  test('locator fall-through: the first locator with any match wins and its index rides the reply', () => {
    const doc = docWith(board(['one']))
    const reply = readRowsInDocument(doc, ['css=.missing', 'css=li'], LIST_WITHIN)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.locatorIndex).toBe(1)
    expect(reply.matchedLocator).toBe('css=li')
    expect(reply.rows).toEqual([{ text: 'one' }])
  })

  test('nested matches collapse to the outermost row (a locator matching li and its inner link)', () => {
    const doc = docWith(board(['First', 'Second']))
    // Give the first row an inner link, then match rows AND links at once.
    const doc2 = docWith('<div role="list"><h2>Notices board</h2><ul><li>First <a>link</a></li><li>Second</li></ul></div>')
    void doc
    const reply = readRowsInDocument(doc2, ['css=li, li a'], LIST_WITHIN)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.rows).toEqual([{ text: 'First link' }, { text: 'Second' }])
  })

  test('table rows carry their cells by column-header name', () => {
    const doc = docWith(
      '<table role="table"><caption>Orders</caption><thead><tr><th>Order</th><th>Status</th></tr></thead>' +
        '<tbody><tr><td>1001</td><td>shipped</td></tr><tr><td>1002</td><td>open</td></tr></tbody></table>',
    )
    const reply = readRowsInDocument(doc, ['css=tbody tr'], TABLE_WITHIN)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.rows).toEqual([
      { text: '1001 shipped', fields: { Order: '1001', Status: 'shipped' } },
      { text: '1002 open', fields: { Order: '1002', Status: 'open' } },
    ])
  })

  test('rows outside any real table carry no fields; extra cells get positional names', () => {
    // An ARIA list of "rows" is a list: no fields (the compare judges the text).
    const list = docWith(board(['1001 shipped']))
    const listReply = readRowsInDocument(list, ['css=li'], LIST_WITHIN)
    expect(listReply.ok).toBe(true)
    if (!listReply.ok) return
    expect(listReply.rows[0]?.fields).toBeUndefined()

    // A row with more cells than headers keeps its extras nameable.
    const doc = docWith(
      '<table role="table"><caption>Orders</caption><thead><tr><th>Order</th></tr></thead><tbody><tr><td>1001</td><td>extra cell</td></tr></tbody></table>',
    )
    const reply = readRowsInDocument(doc, ['css=tbody tr'], TABLE_WITHIN)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.rows[0]?.fields).toEqual({ Order: '1001', 'column 2': 'extra cell' })
  })

  test('a headerless table still reads rows, without fields', () => {
    const doc = docWith('<table role="table"><caption>Orders</caption><tbody><tr><td>1001</td></tr></tbody></table>')
    const reply = readRowsInDocument(doc, ['css=tbody tr'], TABLE_WITHIN)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.rows).toEqual([{ text: '1001' }]) // no headers → no fields
  })
})

describe('readRowsInDocument with columns (add-workflow-memory task 3.4)', () => {
  const GRID_WITHIN = { role: 'list', containsText: 'Products' }
  const cards = `<div role="list"><h2>Products</h2>
    <ul>
      <li><h3>Kettle</h3><a href="/kettle">More</a><span class="price">25</span></li>
      <li><h3>Toaster</h3><a href="https://shop.example/toaster">More</a></li>
      <li><h3>Mug</h3></li>
    </ul></div>`
  const columns = [
    { name: 'Name', locators: ['role=heading'] },
    { name: 'Link', locators: ['role=link'], read: 'link' as const },
    { name: 'Price', locators: ['css=.price'] },
  ]

  test('product cards give each card its own name, link address and price', () => {
    const reply = readRowsInDocument(docWith(cards), ['css=li'], GRID_WITHIN, columns)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.rows).toHaveLength(3)
    expect(reply.rows[0]?.cells).toEqual({ Name: 'Kettle', Link: expect.stringContaining('/kettle'), Price: '25' })
    expect(reply.rows[1]?.cells).toEqual({ Name: 'Toaster', Link: 'https://shop.example/toaster' })
    // A card without a link or a price simply has no such cell.
    expect(reply.rows[2]?.cells).toEqual({ Name: 'Mug' })
  })

  test('the link address is resolved against the page, even for a relative href', () => {
    const reply = readRowsInDocument(docWith(`<base href="https://shop.example/products/">${cards}`), ['css=li'], GRID_WITHIN, columns)
    if (!reply.ok) throw new Error('expected rows')
    expect(reply.rows[0]?.cells?.Link).toBe('https://shop.example/kettle')
  })

  test('a column locator only sees inside its own row', () => {
    const reply = readRowsInDocument(docWith(cards), ['css=li'], GRID_WITHIN, [{ name: 'Name', locators: ['role=heading'] }])
    if (!reply.ok) throw new Error('expected rows')
    // The page has an h2 "Products" outside the rows; no row picks it up.
    expect(reply.rows.map((row) => row.cells?.Name)).toEqual(['Kettle', 'Toaster', 'Mug'])
  })

  test('several matches inside one row are reported as ambiguous', () => {
    const doc = docWith(`<div role="list"><h2>Products</h2><ul><li><h3>Kettle</h3><h3>Kettle XL</h3></li></ul></div>`)
    const reply = readRowsInDocument(doc, ['css=li'], GRID_WITHIN, [{ name: 'Name', locators: ['role=heading'] }])
    if (!reply.ok) throw new Error('expected rows')
    expect(reply.rows[0]?.ambiguous).toEqual(['Name'])
  })

  test('locators of a column fall through in order, like other targets', () => {
    const reply = readRowsInDocument(docWith(cards), ['css=li'], GRID_WITHIN, [{ name: 'Name', locators: ['role=banner', 'role=heading'] }])
    if (!reply.ok) throw new Error('expected rows')
    expect(reply.rows[0]?.cells?.Name).toBe('Kettle')
  })

  test('a table keeps reading its cells by header, and columns add locator cells next to them', () => {
    const doc = docWith(`<table><caption>Orders</caption><thead><tr><th>Order</th><th>Total</th></tr></thead>
      <tbody><tr><td>A-1</td><td>10</td></tr><tr><td>A-2</td><td>20</td></tr></tbody></table>`)
    const reply = readRowsInDocument(doc, ['css=tbody tr'], TABLE_WITHIN, [{ name: 'Order', field: 'Order' }])
    if (!reply.ok) throw new Error('expected rows')
    expect(reply.rows[0]?.fields).toEqual({ Order: 'A-1', Total: '10' })
    expect(reply.rows[0]?.cells).toEqual({})
  })

  test('without columns the rows carry no cells', () => {
    const reply = readRowsInDocument(docWith(cards), ['css=li'], GRID_WITHIN)
    if (!reply.ok) throw new Error('expected rows')
    expect(reply.rows.every((row) => row.cells === undefined)).toBe(true)
  })
})
