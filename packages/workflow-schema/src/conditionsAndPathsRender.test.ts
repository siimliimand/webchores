import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION, type WorkflowDocument } from './schema'
import { renderWorkflow, describeChange } from './render'
import { diffWorkflows } from './diff'

const go = (id: string, url: string) => ({ id, type: 'navigate', url, expect: {} })
const make = (branch: Record<string, unknown>): WorkflowDocument =>
  ({
    id: 'wf', schema: SCHEMA_VERSION, version: 1, name: 'Ads', kind: 'fetch',
    permissions: { domains: ['shop.example'], writes: false }, inputs: {},
    steps: [
      go('s1', 'https://shop.example/list'),
      { id: 'cmp', type: 'branch', left: '{{p}}', op: '<', right: '1500', thenStep: 't1', elseStep: 'e1', ...branch },
      go('t1', 'https://shop.example/a'), go('e1', 'https://shop.example/b'), go('end', 'https://shop.example/c'),
    ],
  }) as unknown as WorkflowDocument

describe('render of conditions and paths', () => {
  const withPaths = make({ as: 'number', decimal: ',', all: [{ left: '{{k}}', op: 'not_contains', right: 'defekt' }], paths: { then: ['t1'], else: ['e1'] } })
  test('comparisons, join and paths are stated', () => {
    const text = renderWorkflow(withPaths).steps
    expect(text[1]).toContain('all of these are true')
    expect(text[1]).toContain('as numbers, decimal comma')
    expect(text[1]).toContain('does not contain')
    expect(text[1]).toContain('otherwise do the steps "e1"')
    expect(text[2]).toMatch(/^If yes: /)
    expect(text[3]).toMatch(/^Otherwise: /)
    expect(text[4]).not.toMatch(/^(If yes|Otherwise)/)
  })
  test('the diff names the new paths and comparisons', () => {
    const before = make({})
    const sentences = diffWorkflows(before, withPaths).map((c) => describeChange(c, withPaths)).join(' ')
    expect(sentences).toContain('two paths')
    expect(sentences).toContain('as numbers')
  })
})
