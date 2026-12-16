import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION } from './schema'
import { validateWorkflow, type ValidationIssue } from './validate'

const nav = { id: 's1', type: 'navigate', url: 'https://shop.example/list', expect: {} }
const read = (id: string, set: string) => ({
  id,
  type: 'extract',
  set,
  optional: true,
  target: { locators: ['beside=Hind'] },
  expect: {},
})

function doc(steps: unknown[]): Record<string, unknown> {
  return {
    id: 'wf_cond',
    schema: SCHEMA_VERSION,
    version: 1,
    name: 'Ads',
    kind: 'fetch',
    permissions: { domains: ['shop.example'], writes: false },
    inputs: {},
    steps,
  }
}
const issues = (d: unknown): ValidationIssue[] => {
  const result = validateWorkflow(d)
  return result.ok ? [] : result.errors
}
const branch = (extra: Record<string, unknown>) => ({
  id: 'cmp',
  type: 'branch',
  left: '{{price}}',
  op: '<',
  right: '1500',
  thenStep: 'end',
  ...extra,
})
const end = { id: 'end', type: 'navigate', url: 'https://shop.example/list', expect: {} }
const make = (extra: Record<string, unknown>) => doc([nav, read('r1', 'price'), read('r2', 'kind'), branch(extra), end])

describe('conditions with several comparisons (task 2.1)', () => {
  test('a number comparison with "all" and "any" lists validates', () => {
    expect(issues(make({ as: 'number', decimal: ',', all: [{ left: '{{kind}}', op: 'not_contains', right: 'defekt', ignoreCase: true }] }))).toEqual([])
    expect(issues(make({ any: [{ left: '{{kind}}', op: '==', right: '' }] }))).toEqual([])
  })

  test('both joins are refused and name the step', () => {
    const found = issues(make({ all: [{ left: 'a', op: '==', right: 'a' }], any: [{ left: 'a', op: '==', right: 'a' }] }))
    expect(found.map((i) => [i.code, i.stepId])).toContainEqual(['BRANCH_INVALID', 'cmp'])
  })

  test('more than ten comparisons are refused', () => {
    const eleven = Array.from({ length: 10 }, () => ({ left: 'a', op: '==', right: 'a' }))
    expect(issues(make({ all: eleven })).length).toBeGreaterThan(0)
    const nine = Array.from({ length: 9 }, () => ({ left: 'a', op: '==', right: 'a' }))
    expect(issues(make({ all: nine }))).toEqual([])
  })

  test('an empty list is refused', () => {
    expect(issues(make({ all: [] })).length).toBeGreaterThan(0)
  })

  test('a number comparison with contains is refused, also in a further comparison', () => {
    expect(issues(make({ as: 'number', op: 'contains' })).map((i) => i.code)).toContain('BRANCH_INVALID')
    const further = issues(make({ all: [{ left: '{{price}}', op: 'not_contains', right: '5', as: 'number' }] }))
    expect(further.find((i) => i.code === 'BRANCH_INVALID')?.path).toBe('steps[3].all[0].op')
  })

  test('a fixed right side that is not a number is refused', () => {
    const found = issues(make({ as: 'number', right: 'cheap' }))
    expect(found.find((i) => i.code === 'BRANCH_INVALID')?.stepId).toBe('cmp')
  })

  test('a right side with a placeholder is not checked until the run', () => {
    expect(issues(make({ as: 'number', right: '{{price}}' }))).toEqual([])
  })

  test('a decimal sign without a number comparison is refused', () => {
    expect(issues(make({ decimal: ',' })).map((i) => i.code)).toContain('BRANCH_INVALID')
  })

  test('ignoreCase with a number comparison or an order operator is refused', () => {
    expect(issues(make({ as: 'number', ignoreCase: true })).map((i) => i.code)).toContain('BRANCH_INVALID')
    expect(issues(make({ ignoreCase: true })).map((i) => i.code)).toContain('BRANCH_INVALID')
  })

  test('not_contains takes ignoreCase', () => {
    expect(issues(make({ op: 'not_contains', right: 'x', ignoreCase: true }))).toEqual([])
  })

  test('a placeholder in a further comparison must be known', () => {
    const found = issues(make({ all: [{ left: '{{nothing}}', op: '==', right: 'a' }] }))
    expect(found.map((i) => i.code)).toContain('PLACEHOLDER_UNKNOWN')
  })

  test('a document made before this change validates unchanged', () => {
    expect(issues(doc([nav, read('r1', 'price'), branch({ elseStep: 'end' }), end]))).toEqual([])
  })
})
