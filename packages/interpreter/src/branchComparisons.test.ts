/**
 * Task 2.3 of add-condition-paths-tabs-and-google-files: a branch with several
 * comparisons, joined by "all" or "any", and number comparisons.
 */
import { describe, expect, test } from 'vitest'
import type { Comparison, WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakePageAdapter } from './fakeAdapter'
import { makeAdapter, makeDoc, makeState } from './testSupport'

const FIN: WorkflowStep = { id: 'fin', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } }

async function runAll(doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  let current = await startRun(doc, { month_input: '2026-02' }, makeState(), {
    adapter,
    now: () => adapter.clock.now(),
    succeededKeys: new Set<string>() as ReadonlySet<string>,
  })
  for (let guard = 0; guard < 50; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
  }
  return current
}

async function decide(branch: Record<string, unknown>): Promise<{ took: 'then' | 'else'; notes: string; state: RunState }> {
  const doc = makeDoc([
    { id: 'gate', type: 'branch', left: '1', op: '==', right: '1', thenStep: 'fin', ...branch } as WorkflowStep,
    FIN,
  ])
  const { adapter } = makeAdapter([])
  const state = await runAll(doc, adapter)
  const notes = (state.log[0]?.warnings ?? []).join(' | ')
  return { took: notes.includes('evaluated to then') ? 'then' : 'else', notes, state }
}

const yes: Comparison = { left: 'a', op: '==', right: 'a' }
const no: Comparison = { left: 'a', op: '==', right: 'b' }

describe('joins', () => {
  test('"all": every comparison must be met', async () => {
    expect((await decide({ all: [yes, yes] })).took).toBe('then')
    expect((await decide({ all: [yes, no] })).took).toBe('else')
  })
  test('"any": one is enough, also a later one', async () => {
    expect((await decide({ any: [no, yes] })).took).toBe('then')
    expect((await decide({ left: '1', op: '==', right: '2', any: [no, no] })).took).toBe('else')
    expect((await decide({ left: '1', op: '==', right: '2', any: [no, yes] })).took).toBe('then')
  })
  test('"all" with an unmet first comparison is not met', async () => {
    expect((await decide({ left: '1', op: '==', right: '2', all: [yes] })).took).toBe('else')
  })
  test('a branch without further comparisons decides as before', async () => {
    expect((await decide({})).took).toBe('then')
    expect((await decide({ right: '2' })).took).toBe('else')
  })
  test('further comparisons resolve placeholders', async () => {
    const doc = makeDoc([
      { id: 'gate', type: 'branch', left: '{{month_input}}', op: '==', right: '2026-02', all: [{ left: '{{month_input}}', op: 'not_contains', right: '2099' }], thenStep: 'fin' },
      FIN,
    ])
    const { adapter } = makeAdapter([])
    const state = await runAll(doc, adapter)
    expect((state.log[0]?.warnings ?? []).join(' ')).toContain('evaluated to then')
  })
})

describe('number comparisons', () => {
  test('"1 299,00 €" is less than 1500 with a decimal comma', async () => {
    const result = await decide({ left: '1 299,00 €', op: '<', right: '1500', as: 'number', decimal: ',' })
    expect(result.took).toBe('then')
  })
  test('"Ask for price" does not equal 100 is not met, and the log says so without the value', async () => {
    const result = await decide({ left: 'Ask for price', op: '!=', right: '100', as: 'number' })
    expect(result.took).toBe('else')
    expect(result.notes).toContain('no number')
    expect(result.notes).not.toContain('Ask for price')
    expect(result.state.log[0]?.stepId).toBe('gate')
  })
  test('a range is not met', async () => {
    const result = await decide({ left: '10–20 €', op: '<', right: '100', as: 'number' })
    expect(result.took).toBe('else')
    expect(result.notes).toContain('more than one number')
  })
  test('under "any", an unreadable comparison does not stop another from being met', async () => {
    const result = await decide({
      left: 'Ask for price',
      op: '<',
      right: '100',
      as: 'number',
      any: [{ left: '50 €', op: '<', right: '100', as: 'number' }],
    })
    expect(result.took).toBe('then')
    expect(result.notes).toContain('comparison 1')
  })
})

describe('is empty and does not contain', () => {
  test('== "" is "is empty"', async () => {
    expect((await decide({ left: '', op: '==', right: '' })).took).toBe('then')
    expect((await decide({ left: 'x', op: '!=', right: '' })).took).toBe('then')
  })
  test('not_contains with ignoreCase', async () => {
    expect((await decide({ left: 'DEFEKT', op: 'not_contains', right: 'defekt', ignoreCase: true })).took).toBe('else')
  })
})
