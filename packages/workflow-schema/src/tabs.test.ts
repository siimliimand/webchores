import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION } from './schema'
import { validateWorkflow, type ValidationIssue } from './validate'
import { renderWorkflow } from './render'

const go = (id: string, url = 'https://shop.example/list') => ({ id, type: 'navigate', url, expect: {} })
const tab = (id: string, name: string, url?: string) => ({ id, type: 'tab', name, ...(url !== undefined ? { url } : {}), expect: {} })
const doc = (steps: unknown[]): Record<string, unknown> => ({
  id: 'wf_tabs', schema: SCHEMA_VERSION, version: 1, name: 'Ads', kind: 'fetch',
  permissions: { domains: ['shop.example'], writes: false }, inputs: {}, steps,
})
const issues = (d: unknown): ValidationIssue[] => {
  const r = validateWorkflow(d)
  return r.ok ? [] : r.errors
}
const tabIssues = (d: unknown): ValidationIssue[] => issues(d).filter((i) => i.code === 'TAB_INVALID')

describe('tab step (task 4.1)', () => {
  test('open, work, go back to main and on validates', () => {
    const d = doc([go('a'), tab('t1', 'Prices', 'https://shop.example/prices'), go('b', 'https://shop.example/p'), tab('t2', 'main'), go('c')])
    expect(issues(d)).toEqual([])
  })
  test('a tab that was never opened is named', () => {
    const found = tabIssues(doc([go('a'), tab('t1', 'Prices')]))
    expect(found[0]?.stepId).toBe('t1')
    expect(found[0]?.message).toContain('"Prices"')
  })
  test('a tab opened in only one path is not open after the paths', () => {
    const d = doc([
      go('a'),
      { id: 'c', type: 'branch', left: '1', op: '==', right: '1', thenStep: 'o', elseStep: 'e', paths: { then: ['o', 'back1'], else: ['e'] } },
      tab('o', 'Prices', 'https://shop.example/p'), tab('back1', 'main'), go('e'),
      tab('use', 'Prices'),
    ])
    expect(tabIssues(d).map((i) => i.stepId)).toEqual(['use'])
  })
  test('six tabs are refused, five are fine', () => {
    const open = (n: number) => Array.from({ length: n }, (_, i) => tab(`t${i}`, `Tab ${i}`, 'https://shop.example/x'))
    expect(tabIssues(doc([go('a'), ...open(4), tab('back', 'main')]))).toEqual([])
    expect(tabIssues(doc([go('a'), ...open(5)])).length).toBeGreaterThan(0)
  })
  test('a repeat that ends in another tab is refused', () => {
    const d = doc([
      go('a'),
      { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 5, steps: ['open', 'sw'] },
      { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: {} },
      tab('sw', 'Prices', 'https://shop.example/p'),
    ])
    expect(tabIssues(d).map((i) => i.stepId)).toContain('each')
  })
  test('paths that end in different tabs are refused', () => {
    const d = doc([
      go('a'), tab('o', 'Prices', 'https://shop.example/p'), tab('m', 'main'),
      { id: 'c', type: 'branch', left: '1', op: '==', right: '1', thenStep: 't', elseStep: 'e', paths: { then: ['t'], else: ['e'] } },
      tab('t', 'Prices'), go('e'),
    ])
    expect(tabIssues(d).map((i) => i.stepId)).toContain('c')
  })
  test('an address outside the declared sites is refused', () => {
    const d = doc([go('a'), tab('t1', 'Prices', 'https://other.example/p')])
    expect(issues(d).map((i) => i.code)).toContain('DOMAIN_MISMATCH')
  })
  test('a tab name must be plain', () => {
    expect(tabIssues(doc([go('a'), tab('t1', '<b>', 'https://shop.example/p')])).length).toBeGreaterThan(0)
  })
  test('the tab is shown in the plain-language view', () => {
    const text = renderWorkflow(doc([go('a'), tab('t1', 'Prices', 'https://shop.example/p'), tab('t2', 'main')]) as never).steps
    expect(text[1]).toContain('tab "Prices"')
    expect(text[2]).toContain('Go to the tab "main"')
  })
})
