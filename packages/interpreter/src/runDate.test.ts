/** `{{run_date}}` and rows without a key (simplify-saving-data, groups 2.2 and 2.3). */
import { describe, expect, test } from 'vitest'
import type { WorkflowStep } from '@bwa/workflow-schema'
import { advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import { FakeClock, FakePageAdapter } from './fakeAdapter'
import { SITE, makeDoc, makeState } from './testSupport'

const URL = `https://${SITE}/price`
const steps = (row: Record<string, unknown> = {}): WorkflowStep[] => [
  { id: 'go', type: 'navigate', url: URL, expect: { elementPresent: 'css=h1' } },
  { id: 'row', type: 'collect', values: { Date: '{{run_date}}', Page: '{{page_url}}' }, mode: 'append', saveAs: 'prices', to: 'google_sheet', ...row },
  { id: 'row2', type: 'collect', values: { Date: '{{run_date}}' }, mode: 'append', saveAs: 'prices2', to: 'google_sheet' },
] as WorkflowStep[]

function adapterAt(local: Date): { adapter: FakePageAdapter; clock: FakeClock } {
  const clock = new FakeClock(local.toISOString())
  return { adapter: new FakePageAdapter({ clock, pages: [{ urlPrefix: URL, elements: [{ locators: ['css=h1'], text: 'Lamp' }] }] }), clock }
}

async function drive(state: RunState, adapter: FakePageAdapter, doc = makeDoc(steps(), { inputs: {} }), runDate?: string): Promise<RunState> {
  const now = () => adapter.clock.now()
  let current = await startRun(doc, {}, state, { adapter, now, succeededKeys: new Set<string>(), ...(runDate !== undefined ? { runDate } : {}) })
  for (let guard = 0; guard < 100; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now })
  }
  throw new Error('run did not settle')
}
const rows = (state: RunState): Array<Record<string, string>> => (state.collectPending ?? []).flatMap((c) => c.rows)

describe('run_date', () => {
  test('is the computer\'s date at the start', async () => {
    const { adapter } = adapterAt(new Date(2026, 11, 17, 9, 5))
    const done = await drive(makeState({ resolvedInputs: {} }), adapter)
    expect(rows(done).map((r) => r['Date'])).toEqual(['2026-12-17', '2026-12-17'])
  })

  test('stays the same when the run goes on after midnight', async () => {
    const { adapter, clock } = adapterAt(new Date(2026, 11, 17, 23, 58))
    const doc = makeDoc(steps(), { inputs: {} })
    const now = () => adapter.clock.now()
    let state = await startRun(doc, {}, makeState({ resolvedInputs: {} }), { adapter, now, succeededKeys: new Set<string>() })
    clock.advance(10 * 60 * 1000) // a pause over midnight
    state = JSON.parse(JSON.stringify(state)) as RunState
    for (let guard = 0; guard < 100 && !isTerminal(state.status) && !isWaiting(state.status); guard++) {
      state = await advance(state, doc, adapter, { type: 'step-completed' }, { now })
    }
    expect(now().getDate()).toBe(18)
    expect(rows(state).map((r) => r['Date'])).toEqual(['2026-12-17', '2026-12-17'])
  })

  test('takes the date the host gives', async () => {
    const { adapter } = adapterAt(new Date(2026, 11, 17, 9, 5))
    const done = await drive(makeState({ resolvedInputs: {} }), adapter, undefined, '2027-01-02')
    expect(rows(done)[0]?.['Date']).toBe('2027-01-02')
  })
})

describe('a row outside a repeat has no key', () => {
  test('rows with the same values are made on every run', async () => {
    const seen: string[] = []
    for (let day = 0; day < 3; day++) {
      const { adapter } = adapterAt(new Date(2026, 11, 17 + day, 9, 0))
      const done = await drive(makeState({ resolvedInputs: {} }), adapter, makeDoc(steps(), { inputs: {} }))
      expect(done.collectPending?.[0]?.key).toBeUndefined()
      seen.push(...rows(done).map((r) => r['Page'] ?? ''))
    }
    expect(seen).toHaveLength(6)
  })
})
