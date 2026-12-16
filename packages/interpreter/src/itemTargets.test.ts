/**
 * Targets inside the current item of a list (add-point-first-building 6.3),
 * driven through the fake adapter.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakeElement, FakePageAdapter } from './fakeAdapter'
import { SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const LIST = `https://${SITE}/items/`

/** One product: the card itself, then the elements inside it. `price: null` has no price element. */
function products(rows: Array<{ title: string; price: string | null; extraPrice?: string }>): FakeElement[] {
  const out: FakeElement[] = []
  rows.forEach((row, index) => {
    const id = `card${index + 1}`
    out.push({ id, locators: ['css=li.product'], text: `${row.title} ${row.price ?? ''}` })
    out.push({ inside: id, locators: ['css=h3'], text: row.title })
    if (row.price !== null) out.push({ inside: id, locators: ['css=.price'], text: row.price })
    if (row.extraPrice !== undefined) out.push({ inside: id, locators: ['css=.price'], text: row.extraPrice })
  })
  return out
}

const steps = (): WorkflowStep[] =>
  [
    { id: 'go', type: 'navigate', url: LIST, expect: { elementPresent: 'css=li.product' } },
    { id: 'each', type: 'loop', each: ['css=li.product'], maxIterations: 50, steps: ['title', 'price', 'row'] },
    { id: 'title', type: 'extract', set: 'title', optional: true, target: { locators: ['css=h3'], item: 'each' }, expect: {} },
    { id: 'price', type: 'extract', set: 'price', optional: true, target: { locators: ['css=.price'], item: 'each' }, expect: {} },
    { id: 'row', type: 'collect', values: { title: '{{title}}', price: '{{price}}' }, mode: 'per_run', saveAs: 'prices.csv' },
  ] as WorkflowStep[]

async function drive(doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  const now = () => adapter.clock.now()
  let current = await startRun(doc, {}, makeState(), { adapter, now, succeededKeys: new Set<string>() })
  for (let guard = 0; guard < 2000; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now })
  }
  throw new Error('run did not settle')
}
const rowsOf = (state: RunState): Array<Record<string, string>> => (state.collectPending ?? []).flatMap((c) => c.rows)

describe('targets inside the current item', () => {
  test('the second product has no price: the rows hold the first price, an empty value and the third price', async () => {
    const { adapter } = makeAdapter([{ urlPrefix: LIST, elements: products([{ title: 'A', price: '10' }, { title: 'B', price: null }, { title: 'C', price: '30' }]) }])
    const done = await drive(makeDoc(steps(), { inputs: {} }), adapter)
    expect(done.failure).toBeUndefined()
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done).map((row) => [row['title'], row['price']])).toEqual([['A', '10'], ['B', ''], ['C', '30']])
  })

  test('twenty rows are read on one page load', async () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({ title: `T${index + 1}`, price: String(index + 1) }))
    const { adapter } = makeAdapter([{ urlPrefix: LIST, elements: products(rows) }])
    const done = await drive(makeDoc(steps(), { inputs: {} }), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toHaveLength(20)
    expect(adapter.openedUrls.filter((url) => url.startsWith(LIST))).toHaveLength(1)
  })

  test('two matches inside one item are not guessed between', async () => {
    const { adapter } = makeAdapter([{ urlPrefix: LIST, elements: products([{ title: 'A', price: '10', extraPrice: '12' }, { title: 'B', price: '20' }]) }])
    const done = await drive(makeDoc(steps(), { inputs: {} }), adapter)
    expect(done.status).toBe('succeeded')
    // The ambiguous optional read leaves that item out, as for any other target.
    expect(rowsOf(done).map((row) => row['title'])).toEqual(['B'])
    expect(done.progress?.leftOut).toHaveLength(1)
  })

  test('an item that is gone when its step reads it fails as a changed page; no other item is used', async () => {
    const { adapter } = makeAdapter([{ urlPrefix: LIST, elements: products([{ title: 'A', price: '10' }, { title: 'B', price: '20' }]) }])
    const doc = makeDoc(steps(), { inputs: {} })
    const now = () => adapter.clock.now()
    const started = await startRun(doc, {}, makeState(), { adapter, now, succeededKeys: new Set<string>() })
    await advance(started, doc, adapter, { type: 'step-completed' }, { now })
    const session = await adapter.currentSession()
    if (session === null) throw new Error('no page open')
    // Item 3 of a two-item list: a missing item, never item 1 or 2 again.
    const gone = await session.read({ locators: ['css=h3'], within: { items: ['css=li.product'], position: 3 } })
    expect(gone.matched).toBe(false)
    expect(gone.scope).toEqual({ kind: 'not-found', count: 0 })
    const second = await session.read({ locators: ['css=h3'], within: { items: ['css=li.product'], position: 2 } })
    expect(second.text).toBe('B')
  })
})
