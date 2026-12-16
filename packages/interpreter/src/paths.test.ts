/**
 * Task 2.5 of add-condition-paths-tabs-and-google-files: one path runs, then both
 * go on together; the step after a path comes from the document alone.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { advance } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakePageAdapter } from './fakeAdapter'
import { makeAdapter, makeDoc, makeState } from './testSupport'

const mark = (id: string): WorkflowStep => ({ id, type: 'transform', set: id, fn: 'parse_number', args: { value: '1' } })
const gate = (left: string, paths: { then: string[]; else?: string[] }, extra: Record<string, unknown> = {}): WorkflowStep =>
  ({
    id: 'gate',
    type: 'branch',
    left,
    op: '==',
    right: 'b',
    thenStep: paths.then[0],
    ...(paths.else !== undefined && paths.else.length > 0 ? { elseStep: paths.else[0] } : {}),
    paths,
    ...extra,
  }) as WorkflowStep

/** Runs to the end; `roundTrip` writes the state out and reads it back after every step, as a restarted worker would. */
async function run(doc: WorkflowDocument, adapter: FakePageAdapter, roundTrip = false): Promise<RunState> {
  let current = makeState({ status: 'running', stepIndex: 0, resolvedInputs: { month_input: '2026-02', items: '["a","b","c"]' } })
  for (let guard = 0; guard < 200; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    if (roundTrip) current = JSON.parse(JSON.stringify(current)) as RunState
  }
  return current
}
const ids = (state: RunState): string[] => state.log.map((entry) => entry.stepId)

// Advance-driven documents: `{{spin_item}}` is set by the loop, which the static pass does not know.
const docOf = (steps: WorkflowStep[]): WorkflowDocument => ({
  ...makeDoc([mark('seed')], { inputs: { month_input: { type: 'month', required: true }, items: { type: 'text' } } }),
  steps,
})

describe('paths outside a repeat', () => {
  const steps = (left: string, elsePath: string[] | undefined, withCommon = true): WorkflowStep[] => [
    gate(left, { then: ['t1', 't2'], ...(elsePath !== undefined ? { else: elsePath } : {}) }),
    mark('t1'),
    mark('t2'),
    ...(elsePath ?? []).map(mark),
    ...(withCommon ? [mark('common')] : []),
  ]

  test('condition met: first path, none of the other, then the common step', async () => {
    const { adapter } = makeAdapter([])
    const state = await run(docOf(steps('b', ['e1', 'e2'])), adapter)
    expect(state.status).toBe('succeeded')
    expect(ids(state)).toEqual(['gate', 't1', 't2', 'common'])
  })

  test('condition not met: the other path, none of the first, then the common step', async () => {
    const { adapter } = makeAdapter([])
    const state = await run(docOf(steps('a', ['e1', 'e2'])), adapter)
    expect(state.status).toBe('succeeded')
    expect(ids(state)).toEqual(['gate', 'e1', 'e2', 'common'])
  })

  test('no other path: a condition not met goes to the common step', async () => {
    const { adapter } = makeAdapter([])
    expect(ids(await run(docOf(steps('a', undefined)), adapter))).toEqual(['gate', 'common'])
    expect(ids(await run(docOf(steps('b', undefined)), adapter))).toEqual(['gate', 't1', 't2', 'common'])
  })

  test('no other path and nothing follows: the run ends succeeded', async () => {
    const { adapter } = makeAdapter([])
    const state = await run(docOf(steps('a', undefined, false)), adapter)
    expect(state.status).toBe('succeeded')
    expect(ids(state)).toEqual(['gate'])
  })

  test('paths at the end of the workflow end it', async () => {
    const { adapter } = makeAdapter([])
    const state = await run(docOf(steps('b', ['e1'], false)), adapter)
    expect(state.status).toBe('succeeded')
    expect(ids(state)).toEqual(['gate', 't1', 't2'])
  })

  test('a worker that stops between two steps of a path goes on with the next step of that path', async () => {
    const { adapter } = makeAdapter([])
    const state = await run(docOf(steps('a', ['e1', 'e2'])), adapter, true)
    expect(state.status).toBe('succeeded')
    expect(ids(state)).toEqual(['gate', 'e1', 'e2', 'common'])
    const first = await run(docOf(steps('b', ['e1', 'e2'])), adapter, true)
    expect(ids(first)).toEqual(['gate', 't1', 't2', 'common'])
  })
})

describe('paths inside a repeat', () => {
  const loop = (body: string[]): WorkflowStep => ({ id: 'spin', type: 'loop', over: 'items', maxIterations: 10, steps: body }) as WorkflowStep

  test('each item takes its own path and meets the common step', async () => {
    const doc = docOf([
      loop(['gate', 't1', 'e1', 'common']),
      gate('{{spin_item}}', { then: ['t1'], else: ['e1'] }),
      mark('t1'),
      mark('e1'),
      mark('common'),
      mark('after'),
    ])
    const { adapter } = makeAdapter([])
    const state = await run(doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(ids(state).filter((id) => id !== 'spin')).toEqual([
      'gate', 'e1', 'common', // a
      'gate', 't1', 'common', // b
      'gate', 'e1', 'common', // c
      'after',
    ])
  })

  test('a path at the end of the body ends the item', async () => {
    const doc = docOf([loop(['gate', 't1', 'e1']), gate('{{spin_item}}', { then: ['t1'], else: ['e1'] }), mark('t1'), mark('e1'), mark('after')])
    const { adapter } = makeAdapter([])
    const state = await run(doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(ids(state).filter((id) => id !== 'spin')).toEqual(['gate', 'e1', 'gate', 't1', 'gate', 'e1', 'after'])
  })

  test('an item with no other path and nothing behind it goes to the next item', async () => {
    const doc = docOf([loop(['gate', 't1']), gate('{{spin_item}}', { then: ['t1'] }), mark('t1'), mark('after')])
    const { adapter } = makeAdapter([])
    const state = await run(doc, adapter, true)
    expect(state.status).toBe('succeeded')
    expect(ids(state).filter((id) => id !== 'spin')).toEqual(['gate', 'gate', 't1', 'gate', 'after'])
  })
})
