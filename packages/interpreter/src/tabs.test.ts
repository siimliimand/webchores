/** Tasks 4.2 and 4.4 of add-condition-paths-tabs-and-google-files: the `tab` step. */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { FAILURE_CODES, advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakePageAdapter, FakePageScript } from './fakeAdapter'
import { LIST_URL, SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const PRICES = `https://${SITE}/prices`
const pages: FakePageScript[] = [
  { urlPrefix: PRICES, elements: [{ locators: ['css=.price'], text: '1 299,00 €', tag: 'span' }] },
  { urlPrefix: LIST_URL, elements: [{ locators: ['css=h1'], text: 'List', tag: 'h1' }] },
]
const steps: WorkflowStep[] = [
  { id: 'go', type: 'navigate', url: LIST_URL, expect: { elementPresent: 'css=h1' } },
  { id: 'open', type: 'tab', name: 'Prices', url: PRICES, expect: { elementPresent: 'css=.price' } },
  { id: 'read', type: 'extract', set: 'price', target: { locators: ['css=.price'] }, expect: {} },
  { id: 'back', type: 'tab', name: 'main', expect: {} },
  { id: 'title', type: 'extract', set: 'title', target: { locators: ['css=h1'] }, expect: {} },
] as WorkflowStep[]

async function run(doc: WorkflowDocument, adapter: FakePageAdapter, start?: RunState, roundTrip = false): Promise<RunState> {
  let current =
    start ??
    (await startRun(doc, { month_input: '2026-02' }, makeState(), { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }))
  for (let guard = 0; guard < 50; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    if (roundTrip) current = JSON.parse(JSON.stringify(current)) as RunState
  }
  return current
}

describe('tab step', () => {
  test('works in a second tab, goes back to main without reloading it', async () => {
    const { adapter } = makeAdapter(pages)
    const state = await run(makeDoc(steps), adapter)
    expect(state.status).toBe('succeeded')
    expect(state.vars['price']).toBe('1 299,00 €')
    expect(state.vars['title']).toBe('List')
    expect(adapter.tabLoads()).toEqual({ main: 1, Prices: 1 })
    expect(state.activeTab).toBe('main')
  })

  test('a switch does not reload; opening again loads the same tab', async () => {
    const { adapter } = makeAdapter(pages)
    const again: WorkflowStep[] = [
      ...steps.slice(0, 4),
      { id: 'open2', type: 'tab', name: 'Prices', url: PRICES, expect: {} },
      { id: 'sw', type: 'tab', name: 'main', expect: {} },
      { id: 'sw2', type: 'tab', name: 'Prices', expect: {} },
    ] as WorkflowStep[]
    const state = await run(makeDoc(again), adapter)
    expect(state.status).toBe('succeeded')
    expect(adapter.tabLoads()).toEqual({ main: 1, Prices: 2 })
  })

  test('a restarted worker goes on in the active tab', async () => {
    const { adapter } = makeAdapter(pages)
    const state = await run(makeDoc(steps), adapter, undefined, true)
    expect(state.status).toBe('succeeded')
    expect(state.vars['price']).toBe('1 299,00 €')
  })

  test('a saved state without activeTab goes on in main', async () => {
    const { adapter } = makeAdapter(pages)
    const doc = makeDoc(steps)
    let current = await startRun(doc, { month_input: '2026-02' }, makeState(), { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> })
    expect(current.activeTab).toBeUndefined()
    current = await run(doc, adapter, current)
    expect(current.status).toBe('succeeded')
  })

  test('going to a tab that is gone fails with TAB_LOST', async () => {
    const { adapter } = makeAdapter(pages)
    const doc = makeDoc(steps)
    let current = await startRun(doc, { month_input: '2026-02' }, makeState(), { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> })
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() }) // open
    adapter.closeTab('Prices')
    const failed = await run(doc, adapter, current)
    expect(failed.status).not.toBe('succeeded')
    expect(JSON.stringify(failed)).toContain(FAILURE_CODES.TAB_LOST)
  })
})

describe('tab events (task 4.4)', () => {
  test('a closed tab that nothing needs is noted and the run goes on', async () => {
    const { adapter } = makeAdapter(pages)
    const doc = makeDoc(steps)
    let current = await startRun(doc, { month_input: '2026-02' }, makeState(), { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> })
    current = await advance(current, doc, adapter, { type: 'tab-closed', name: 'Prices' }, { now: () => adapter.clock.now() })
    expect(current.status).toBe('running')
    expect(current.log.at(-1)?.warnings?.join(' ')).toContain('"Prices" was closed')
  })

  test('a restart begins in main again', async () => {
    const { adapter } = makeAdapter(pages)
    const doc = makeDoc(steps)
    let current = await startRun(doc, { month_input: '2026-02' }, makeState(), { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> })
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    expect(current.activeTab).toBe('Prices')
    current = await advance(current, doc, adapter, { type: 'interrupted', reason: 'tab-gone' }, { now: () => adapter.clock.now() })
    expect(current.activeTab).toBeUndefined()
    expect(current.stepIndex).toBe(0)
  })
})
