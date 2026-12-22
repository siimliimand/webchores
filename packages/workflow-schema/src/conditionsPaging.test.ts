import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION } from './schema'
import { validateWorkflow, type ValidationIssue } from './validate'

const nav = { id: 's1', type: 'navigate', url: 'https://jobs.example/list', expect: {} }

function doc(steps: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'wf_cp',
    schema: SCHEMA_VERSION,
    version: 1,
    name: 'Ads',
    kind: 'fetch',
    permissions: { domains: ['jobs.example'], writes: false },
    inputs: {},
    steps,
    ...extra,
  }
}
function errors(d: unknown): ValidationIssue[] {
  const result = validateWorkflow(d)
  return result.ok ? [] : result.errors
}
const codes = (d: unknown): string[] => errors(d).map((e) => e.code)

const loopBody = (pages: unknown, last: unknown = { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: {} }) => [
  nav,
  { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 30, pages, steps: ['open', 'back'] },
  { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: {} },
  last,
]
const pagesOk = { by: 'number', target: ['css=ul.pager'], max: 100 }

describe('optional reads and case-blind branches', () => {
  test('an optional extract and an ignoreCase contains validate', () => {
    const d = doc([
      nav,
      { id: 'read', type: 'extract', set: 'kind', optional: true, target: { locators: ['beside=Töö tüüp'] }, expect: {} },
      { id: 'cmp', type: 'branch', left: '{{kind}}', op: 'contains', right: 'osaline', ignoreCase: true, thenStep: 'end', elseStep: 'end' },
      { id: 'end', type: 'navigate', url: 'https://jobs.example/list', expect: {} },
    ])
    expect(errors(d)).toEqual([])
  })
  test('ignoreCase with > is refused and names the step', () => {
    const d = doc([
      nav,
      { id: 'cmp', type: 'branch', left: '1', op: '>', right: '2', ignoreCase: true, thenStep: 's1' },
    ])
    const issue = errors(d).find((e) => e.code === 'BRANCH_INVALID')
    expect(issue?.stepId).toBe('cmp')
  })
  test('documents without the new fields still validate', () => {
    expect(errors(doc([nav]))).toEqual([])
  })
})

describe('{{page_url}}', () => {
  const collect = { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' }
  test('is accepted in the values of a collect step', () => {
    expect(codes(doc([nav, collect]))).not.toContain('PLACEHOLDER_UNKNOWN')
  })
  test('is refused in a navigate address', () => {
    const d = doc([{ id: 's1', type: 'navigate', url: 'https://jobs.example/{{page_url}}', expect: {} }])
    expect(errors(d).find((e) => e.code === 'PLACEHOLDER_UNKNOWN')?.stepId).toBe('s1')
  })
  test('is refused as an input name and as a variable name', () => {
    expect(codes(doc([nav], { inputs: { page_url: { type: 'text', default: 'x' } } }))).toContain('INPUT_NAME_INVALID')
    const d = doc([nav, { id: 'read', type: 'extract', set: 'page_url', target: { locators: ['css=h1'] }, expect: {} }])
    expect(errors(d).find((e) => e.message.includes('reserved'))?.stepId).toBe('read')
  })
})

describe('loop.pages', () => {
  test('a repeat with result pages that returns to the current page validates', () => {
    expect(errors(doc(loopBody(pagesOk)))).toEqual([])
  })
  test('a missing limit is refused and names the step', () => {
    const issue = errors(doc(loopBody({ by: 'link', target: ['role=link[name=Next]'] }))).find((e) => e.code === 'LOOP_PAGES_INVALID')
    expect(issue?.stepId).toBe('each')
  })
  test('a limit outside 2..10000 is refused', () => {
    expect(errors(doc(loopBody({ ...pagesOk, max: 10_001 }))).length).toBeGreaterThan(0)
    expect(errors(doc(loopBody({ ...pagesOk, max: 1 }))).length).toBeGreaterThan(0)
    expect(codes(doc(loopBody({ ...pagesOk, max: 10_000 })))).not.toContain('LOOP_PAGES_INVALID')
  })
  test('pages on a loop over a variable are refused', () => {
    const steps = [
      nav,
      { id: 'each', type: 'loop', over: 'items', maxIterations: 5, pages: pagesOk, steps: ['t'] },
      { id: 't', type: 'extract', set: 'x', target: { locators: ['css=h1'] }, expect: {} },
    ]
    expect(codes(doc(steps, { inputs: { items: { type: 'text', default: 'a' } } }))).toContain('LOOP_PAGES_INVALID')
  })
  test('a body that returns to a fixed address is refused', () => {
    const d = doc(loopBody(pagesOk, { id: 'back', type: 'navigate', url: 'https://jobs.example/list', expect: {} }))
    const issue = errors(d).find((e) => e.code === 'LOOP_PAGES_INVALID')
    expect(issue?.stepId).toBe('back')
  })
})
