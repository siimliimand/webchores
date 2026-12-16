import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION } from './schema'
import { validateWorkflow, type ValidationIssue } from './validate'

const nav = { id: 's1', type: 'navigate', url: 'https://shop.example/list', expect: {} }
const read = (id: string, set: string) => ({ id, type: 'extract', set, optional: true, target: { locators: ['beside=Hind'] }, expect: {} })
const go = (id: string, url = 'https://shop.example/list') => ({ id, type: 'navigate', url, expect: {} })
const row = (id: string, value: string) => ({ id, type: 'collect', values: { Link: value }, mode: 'append', key: ['Link'], saveAs: 'ads.csv' })

function doc(steps: unknown[]): Record<string, unknown> {
  return {
    id: 'wf_paths',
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
const pathIssues = (d: unknown): ValidationIssue[] => issues(d).filter((i) => i.code === 'PATHS_INVALID')

const branch = (paths: unknown, extra: Record<string, unknown> = {}) => ({
  id: 'cmp',
  type: 'branch',
  left: '{{price}}',
  op: '<',
  right: '1500',
  thenStep: 't1',
  elseStep: 'e1',
  paths,
  ...extra,
})
const head = [nav, read('r1', 'price')]

describe('paths (task 2.4)', () => {
  test('two paths with a common step validate', () => {
    const d = doc([...head, branch({ then: ['t1', 't2'], else: ['e1'] }, { thenStep: 't1' }), go('t1'), go('t2'), go('e1'), go('common')])
    expect(issues(d)).toEqual([])
  })

  test('a path without the other one validates, with no elseStep', () => {
    const d = doc([...head, branch({ then: ['t1'] }, { elseStep: undefined }), go('t1'), go('common')])
    expect(issues(d)).toEqual([])
  })

  test('a document without paths is unchanged', () => {
    const d = doc([...head, { id: 'cmp', type: 'branch', left: '{{price}}', op: '<', right: '1', thenStep: 'a', elseStep: 'a' }, go('a')])
    expect(pathIssues(d)).toEqual([])
  })

  test('one step in both paths names the step', () => {
    const d = doc([...head, branch({ then: ['t1'], else: ['t1'] }, { elseStep: 't1' }), go('t1'), go('common')])
    const found = pathIssues(d)
    expect(found.map((i) => i.stepId)).toContain('cmp')
    expect(found[0]?.message).toContain('"t1"')
    expect(found[0]?.message).toContain('both paths')
  })

  test('a step listed twice in one path is refused', () => {
    const d = doc([...head, branch({ then: ['t1', 't1'] }, { elseStep: undefined }), go('t1')])
    expect(pathIssues(d).length).toBeGreaterThan(0)
  })

  test('an unknown step is refused', () => {
    const d = doc([...head, branch({ then: ['t1', 'zzz'] }, { elseStep: undefined }), go('t1')])
    expect(pathIssues(d)[0]?.message).toContain('"zzz"')
  })

  test('paths that do not follow the branch directly are refused', () => {
    const d = doc([...head, branch({ then: ['t1'], else: ['e1'] }), go('common'), go('t1'), go('e1')])
    expect(pathIssues(d)[0]?.message).toContain('directly follow')
  })

  test('paths in the wrong order are refused', () => {
    const d = doc([...head, branch({ then: ['t1'], else: ['e1'] }), go('e1'), go('t1')])
    expect(pathIssues(d).length).toBeGreaterThan(0)
  })

  test('thenStep and elseStep must start the paths', () => {
    const d = doc([...head, branch({ then: ['t1'], else: ['e1'] }, { thenStep: 'e1' }), go('t1'), go('e1')])
    expect(pathIssues(d).some((i) => i.path.endsWith('.thenStep'))).toBe(true)
    const e = doc([...head, branch({ then: ['t1'] }, { elseStep: 't1' }), go('t1')])
    expect(pathIssues(e).some((i) => i.path.endsWith('.elseStep'))).toBe(true)
  })

  test('two paths inside a path of another condition are refused', () => {
    const inner = { ...branch({ then: ['i1'] }, { id: 'inner', thenStep: 'i1', elseStep: undefined }) }
    const d = doc([...head, branch({ then: ['inner', 'i1'], else: ['e1'] }, { thenStep: 'inner' }), inner, go('i1'), go('e1')])
    const found = pathIssues(d)
    expect(found.map((i) => i.stepId)).toContain('inner')
  })

  test('a jump into a path from outside is refused', () => {
    const jump = { id: 'jmp', type: 'branch', left: 'a', op: '==', right: 'a', thenStep: 't1' }
    const d = doc([...head, jump, branch({ then: ['t1'], else: ['e1'] }), go('t1'), go('e1')])
    expect(pathIssues(d).map((i) => i.stepId)).toContain('jmp')
  })

  test('a skip-the-item branch inside a path may jump to a step of its own path', () => {
    const skip = { id: 'skip', type: 'branch', left: '{{price}}', op: '==', right: '', thenStep: 't2', elseStep: 't2' }
    const d = doc([...head, branch({ then: ['skip', 't2'] }, { thenStep: 'skip', elseStep: undefined }), skip, go('t2'), go('common')])
    expect(pathIssues(d)).toEqual([])
  })
})

describe('paths and repeats (task 2.4)', () => {
  const loop = (body: string[]) => ({ id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 5, steps: body })
  const item = { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: {} }

  test('paths inside a repeat validate', () => {
    const d = doc([
      nav, loop(['open', 'r1', 'cmp', 't1', 'e1', 'common']), item, read('r1', 'price'),
      branch({ then: ['t1'], else: ['e1'] }), go('t1'), go('e1'), go('common'),
    ])
    expect(pathIssues(d)).toEqual([])
  })

  test('a branch in a repeat with path steps outside it names the branch', () => {
    const d = doc([
      nav, loop(['open', 'r1', 'cmp']), item, read('r1', 'price'),
      branch({ then: ['t1'], else: ['e1'] }), go('t1'), go('e1'),
    ])
    const found = pathIssues(d)
    expect(found[0]?.stepId).toBe('cmp')
    expect(found[0]?.message).toContain('"each"')
  })

  test('a repeat inside a path, outside another repeat, validates', () => {
    const d = doc([
      ...head,
      branch({ then: ['each', 'open', 'back'], else: ['e1'] }, { thenStep: 'each' }),
      loop(['open', 'back']), item, go('back'), go('e1'), go('common'),
    ])
    expect(pathIssues(d)).toEqual([])
  })

  test('a repeat inside a path that lists only a part of it is refused', () => {
    const d = doc([
      ...head,
      branch({ then: ['each', 'open'], else: ['back'] }, { thenStep: 'each', elseStep: 'back' }),
      loop(['open', 'back']), item, go('back'), go('e1'),
    ])
    expect(pathIssues(d).some((i) => i.message.includes('only a part'))).toBe(true)
  })

  test('a repeat inside a path inside another repeat is refused', () => {
    const outer = { id: 'outer', type: 'loop', each: ['css=ul a'], maxIterations: 5, steps: ['cmp', 'each', 'open', 'e1'] }
    const d = doc([
      nav, outer,
      branch({ then: ['each', 'open'], else: ['e1'] }, { thenStep: 'each' }),
      loop(['open']), item, go('e1'),
    ])
    expect(pathIssues(d).some((i) => i.message.includes('one repeat at a time'))).toBe(true)
  })
})

describe('values of one path afterwards (task 2.4)', () => {
  const paths = (then: unknown[], other: unknown[]) => [
    ...head,
    branch({ then: then.map((s) => (s as { id: string }).id), else: other.map((s) => (s as { id: string }).id) }, {
      thenStep: (then[0] as { id: string }).id,
      elseStep: (other[0] as { id: string }).id,
    }),
    ...then,
    ...other,
  ]

  test('an address read in one path and opened afterwards is refused, naming step and value', () => {
    const d = doc([...paths([read('t1', 'link')], [go('e1')]), go('after', '{{link}}')])
    const found = pathIssues(d)
    expect(found).toHaveLength(1)
    expect(found[0]?.stepId).toBe('after')
    expect(found[0]?.message).toContain('{{link}}')
  })

  test('the same value in a saved row or a comparison is fine', () => {
    const d = doc([
      ...paths([read('t1', 'link')], [go('e1')]),
      row('save', '{{link}}'),
      { id: 'later', type: 'branch', left: '{{link}}', op: '==', right: '', thenStep: 'end', elseStep: 'end' },
      go('end'),
    ])
    expect(pathIssues(d)).toEqual([])
  })

  test('a value both paths read is fine anywhere', () => {
    const d = doc([...paths([read('t1', 'link')], [read('e1', 'link')]), go('after', '{{link}}')])
    expect(pathIssues(d)).toEqual([])
  })

  test('a value read again after the paths is fine', () => {
    const d = doc([...paths([read('t1', 'link')], [go('e1')]), read('again', 'link'), go('after', '{{link}}')])
    expect(pathIssues(d)).toEqual([])
  })

  test('a value read before the condition is fine', () => {
    const d = doc([nav, read('r0', 'link'), ...paths([read('t1', 'link')], [go('e1')]).slice(1), go('after', '{{link}}')])
    expect(pathIssues(d)).toEqual([])
  })
})
