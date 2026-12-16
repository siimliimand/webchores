import { describe, expect, test } from 'vitest'
import { diffWorkflows } from './diff'
import { renderWorkflow } from './render'
import { SCHEMA_VERSION } from './schema'
import { validateWorkflow, type ValidationIssue } from './validate'

const nav = { id: 's1', type: 'navigate', url: 'https://shop.example/items', expect: {} }

function doc(steps: unknown[]): Record<string, unknown> {
  return { id: 'wf_item', schema: SCHEMA_VERSION, version: 1, name: 'Prices', kind: 'fetch', permissions: { domains: ['shop.example'], writes: false }, inputs: {}, steps }
}
const errors = (d: unknown): ValidationIssue[] => {
  const result = validateWorkflow(d)
  return result.ok ? [] : result.errors
}
const read = (id: string, locator: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'extract',
  set: id,
  optional: true,
  target: { locators: [locator], item: 'each', ...extra },
  expect: {},
})
const loop = (steps: string[], each: unknown = ['css=li.product']) => ({ id: 'each', type: 'loop', each, maxIterations: 20, steps })

describe('target.item (add-point-first-building 6.1)', () => {
  test('a step repeated over a list of products reads inside the current item', () => {
    const d = doc([nav, loop(['title', 'price']), read('title', 'css=h3'), read('price', 'css=.price')])
    expect(errors(d)).toEqual([])
  })

  test('a step outside the repeat names the step', () => {
    const d = doc([nav, loop(['title']), read('title', 'css=h3'), read('stray', 'css=.price')])
    const issue = errors(d).find((e) => e.code === 'TARGET_ITEM_INVALID')
    expect(issue?.stepId).toBe('stray')
  })

  test('a repeat without a list, or a name that is no loop, is refused', () => {
    const over = { id: 'each', type: 'loop', over: 'cities', maxIterations: 5, steps: ['title'] }
    const d = { ...doc([nav, over, read('title', 'css=h3')]), inputs: { cities: { type: 'text', default: 'Tallinn' } } }
    expect(errors(d).map((e) => e.code)).toContain('TARGET_ITEM_INVALID')
    expect(errors(doc([nav, loop(['title']), read('title', 'css=h3', { item: 's1' })])).map((e) => e.code)).toContain('TARGET_ITEM_INVALID')
  })

  test('not together with within or a numbered-item locator', () => {
    const withWithin = doc([nav, loop(['title']), read('title', 'css=h3', { within: { role: 'listitem', containsText: 'x' } })])
    expect(errors(withWithin).filter((e) => e.code === 'TARGET_ITEM_INVALID')).toHaveLength(1)
    const numbered = doc([nav, loop(['title']), read('title', 'nth={{each_item}}|css=h3')])
    expect(errors(numbered).map((e) => e.code)).toContain('TARGET_ITEM_INVALID')
  })

  test('a loop whose steps all read inside the item needs no numbered locator', () => {
    const d = doc([nav, loop(['title']), read('title', 'css=h3')])
    expect(errors(d).map((e) => e.code)).not.toContain('LOOP_EACH_INVALID')
  })

  test('shown for approval: the value is read in each item of the list', () => {
    const d = validateWorkflow(doc([nav, loop(['title']), read('title', 'css=h3')]))
    if (!d.ok) throw new Error(JSON.stringify(d.errors))
    expect(JSON.stringify(renderWorkflow(d.doc))).toContain('in each item of the list')
  })

  test('a changed item shows in the diff', () => {
    const a = validateWorkflow(doc([nav, loop(['title']), read('title', 'css=h3')]))
    const b = validateWorkflow(doc([nav, loop(['title']), read('title', 'nth={{each_item}}|css=h3', {}) && { ...read('title', 'css=h3'), target: { locators: ['nth={{each_item}}|css=h3'] } }]))
    if (!a.ok || !b.ok) throw new Error('invalid fixture')
    expect(JSON.stringify(diffWorkflows(a.doc, b.doc))).toContain('"item"')
  })
})
