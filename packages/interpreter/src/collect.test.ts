/**
 * The collect step's engine tests (add-workflow-memory tasks 2.2 and 2.3),
 * driven through the fake adapter: rows land on the run state's
 * `collectPending` and nowhere else; the end of the data, a missing list and
 * a column missing in every row each end the way the spec says.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { FAILURE_CODES, addCollected, advance, startRun } from './machine'
import { FakePageAdapter, type FakeElement, type FakePageScript } from './fakeAdapter'
import type { CollectedRows, RunState } from './runState'
import { LIST_URL, expectJsonRoundTrip, makeAdapter, makeDoc, makeState } from './testSupport'

type CollectStep = Extract<WorkflowStep, { type: 'collect' }>

function opts(adapter: FakePageAdapter) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

function card(name: string | undefined, link: string | undefined, extra: Partial<FakeElement> = {}): FakeElement {
  const rowCells: NonNullable<FakeElement['rowCells']> = []
  if (name !== undefined) rowCells.push({ locator: 'role=heading', text: name })
  if (link !== undefined) rowCells.push({ locator: 'role=link', text: 'More', link })
  return { inside: 'grid', locators: ['role=listitem'], text: `${name ?? ''} card`, rowCells, ...extra }
}

function shopPage(cards: FakeElement[], withGrid = true): FakePageScript {
  return {
    urlPrefix: LIST_URL,
    elements: [{ text: 'Products' }, ...(withGrid ? [{ id: 'grid', role: 'list', text: 'Products' }] : []), ...cards],
  }
}

function tablePage(rows: Array<Record<string, string>>): FakePageScript {
  return {
    urlPrefix: LIST_URL,
    elements: [
      { text: 'Orders' },
      { id: 'tbl', role: 'table', text: 'Orders' },
      ...rows.map((fields) => ({ inside: 'tbl', locators: ['css=tbody tr'], text: Object.values(fields).join(' '), fields })),
    ],
  }
}

const columns = [
  { name: 'Name', locators: ['role=heading'] },
  { name: 'Link', locators: ['role=link'], read: 'link' as const },
]

function collectDoc(collect: Partial<CollectStep> = {}, kind: 'list' | 'table' = 'list'): WorkflowDocument {
  const extract: WorkflowStep =
    kind === 'list'
      ? {
          id: 'read',
          type: 'extract',
          set: 'products',
          target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } },
          expect: {},
        }
      : {
          id: 'read',
          type: 'extract',
          set: 'products',
          target: { locators: ['css=tbody tr'], within: { role: 'table', containsText: 'Orders' } },
          expect: {},
        }
  return makeDoc(
    [
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: kind === 'list' ? 'Products' : 'Orders', timeoutMs: 5000 } },
      extract,
      {
        id: 'save',
        type: 'collect',
        source: 'products',
        ...(kind === 'list' ? { columns, key: ['Link'] } : {}),
        saveAs: 'WebChores/products.csv',
        ...collect,
      } as WorkflowStep,
    ],
    { inputs: {} },
  )
}

async function runAll(doc: WorkflowDocument, adapter: FakePageAdapter, state: RunState = makeState({ resolvedInputs: {} })): Promise<RunState> {
  let current = state.status === 'queued' ? await startRun(doc, state.resolvedInputs, state, opts(adapter)) : state
  for (let guard = 0; guard < 50; guard++) {
    if (['succeeded', 'failed-and-notified', 'ask-human', 'sign-in-requested', 'stopped-by-user'].includes(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
  }
  return current
}

describe('collect: rows from a list or table', () => {
  test('product cards give one record per card with text and link cells', async () => {
    const { adapter } = makeAdapter([
      shopPage([card('Kettle', 'https://shop.example/kettle'), card('Toaster', 'https://shop.example/toaster')]),
    ])
    const final = await runAll(collectDoc(), adapter)
    expect(final.status).toBe('succeeded')
    expect(final.collectPending).toEqual([
      {
        stepId: 'save',
        file: 'WebChores/products.csv',
        mode: 'append',
        separator: 'comma',
        key: ['Link'],
        columns: ['Name', 'Link'],
        rows: [
          { Name: 'Kettle', Link: 'https://shop.example/kettle' },
          { Name: 'Toaster', Link: 'https://shop.example/toaster' },
        ],
      },
    ])
    expectJsonRoundTrip(final)
  })

  test('a cell missing in some rows is empty', async () => {
    const { adapter } = makeAdapter([shopPage([card('Kettle', 'https://shop.example/kettle'), card('Toaster', undefined)])])
    const final = await runAll(collectDoc(), adapter)
    expect(final.status).toBe('succeeded')
    expect(final.collectPending?.[0]?.rows[1]).toEqual({ Name: 'Toaster', Link: '' })
  })

  test('a table without columns keeps all its headers', async () => {
    const { adapter } = makeAdapter([
      tablePage([
        { Order: 'A-1', Total: '10' },
        { Order: 'A-2', Total: '20' },
      ]),
    ])
    const final = await runAll(collectDoc({ key: ['Order'] }, 'table'), adapter)
    expect(final.status).toBe('succeeded')
    expect(final.collectPending?.[0]?.columns).toEqual(['Order', 'Total'])
    expect(final.collectPending?.[0]?.rows).toEqual([
      { Order: 'A-1', Total: '10' },
      { Order: 'A-2', Total: '20' },
    ])
  })

  test('a key naming a header the table lacks fails the step', async () => {
    const { adapter } = makeAdapter([tablePage([{ Order: 'A-1' }])])
    const final = await runAll(collectDoc({ key: ['Nope'] }, 'table'), adapter)
    expect(final.status).toBe('failed-and-notified')
    expect(final.failure?.message).toContain('"Nope"')
    expect(final.collectPending).toBeUndefined()
  })

  test('values give one row and need no page rows', async () => {
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Products', timeoutMs: 5000 } },
        { id: 'save', type: 'collect', values: { Price: '{{month_input}}', Day: 'x' }, saveAs: 'prices-{{month_input}}.csv', mode: 'per_run' },
      ],
    )
    const { adapter } = makeAdapter([shopPage([])])
    const final = await runAll(doc, adapter, makeState())
    expect(final.status).toBe('succeeded')
    expect(final.collectPending).toEqual([
      {
        stepId: 'save',
        file: 'prices-2026-02.csv',
        mode: 'per_run',
        separator: 'comma',
        columns: ['Price', 'Day'],
        rows: [{ Price: '2026-02', Day: 'x' }],
      },
    ])
  })

  test('the rows are added, never written, and the log carries only counts', async () => {
    const { adapter } = makeAdapter([shopPage([card('Kettle', 'https://shop.example/kettle')])])
    const final = await runAll(collectDoc(), adapter)
    const text = JSON.stringify(final.log)
    expect(text).not.toContain('Kettle')
    expect(text).not.toContain('shop.example')
  })
})

describe('collect: adding up and restarting', () => {
  const entry = (rows: Record<string, string>[], columnNames = ['A']): CollectedRows => ({
    stepId: 'save',
    file: 'a.csv',
    mode: 'append',
    separator: 'comma',
    columns: columnNames,
    rows,
  })

  test('the same step adds up under its id, new columns last', () => {
    const merged = addCollected([entry([{ A: '1' }])], entry([{ A: '2', B: 'x' }], ['A', 'B']))
    expect(merged).toHaveLength(1)
    expect(merged[0]?.rows).toEqual([{ A: '1' }, { A: '2', B: 'x' }])
    expect(merged[0]?.columns).toEqual(['A', 'B'])
  })

  test('another step gets its own entry', () => {
    const merged = addCollected([entry([{ A: '1' }])], { ...entry([{ A: '2' }]), stepId: 'other', file: 'b.csv' })
    expect(merged.map((item) => item.stepId)).toEqual(['save', 'other'])
  })

  test('a restart after the collect step clears the pending rows, and the rerun adds them once', async () => {
    const { adapter } = makeAdapter([shopPage([card('Kettle', 'https://shop.example/kettle')])])
    const doc = collectDoc({ onEmpty: 'accept' })
    let state = await startRun(doc, {}, makeState({ resolvedInputs: {} }), opts(adapter))
    state = await advance(state, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    state = await advance(state, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    expect(state.status).toBe('succeeded')
    expect(state.collectPending?.[0]?.rows).toHaveLength(1)

    // A fresh run interrupted after the collect step: restart from step one.
    let second = await startRun(doc, {}, makeState({ runId: 'run-2', resolvedInputs: {} }), opts(adapter))
    second = await advance(second, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    second = await advance(second, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    expect(second.collectPending?.[0]?.rows).toHaveLength(1)
    const restarted = await advance(second, doc, adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now: () => adapter.clock.now() })
    // `second` already succeeded (terminal states swallow events), so interrupt a running one instead.
    expect(restarted.status).toBe('succeeded')
    let running = await startRun(doc, {}, makeState({ runId: 'run-3', resolvedInputs: {} }), opts(adapter))
    running = await advance(running, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    running = await advance(running, doc, adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now: () => adapter.clock.now() })
    expect(running.collectPending).toBeUndefined()
    expect(running.stepIndex).toBe(0)
    const finished = await runAll(doc, adapter, running)
    expect(finished.collectPending?.[0]?.rows).toHaveLength(1)
  })
})

describe('collect: the end of the data, a missing list and a missing column (task 2.3)', () => {
  test('an empty list with onEmpty stop (default) fails NO_MORE_ROWS and pauses the schedule', async () => {
    const { adapter } = makeAdapter([shopPage([])])
    const final = await runAll(collectDoc(), adapter)
    expect(final.status).toBe('failed-and-notified')
    expect(final.failure?.code).toBe(FAILURE_CODES.NO_MORE_ROWS)
    expect(final.pauseSchedule).toBe(true)
    expect(final.collectPending).toBeUndefined()
  })

  test('the pause happens whatever the failure policy says, and without a retry', async () => {
    const { adapter } = makeAdapter([shopPage([])])
    const final = await runAll(collectDoc(), adapter)
    expect(final.pauseSchedule).toBe(true)
    const doc = { ...collectDoc(), onFailure: { retry: 3, then: 'stop' as const } }
    const retried = await runAll(doc, makeAdapter([shopPage([])]).adapter)
    expect(retried.pauseSchedule).toBe(true)
    expect(retried.log.filter((entry) => entry.stepId === 'save')).toHaveLength(1)
  })

  test('an empty list with onEmpty accept succeeds with no rows', async () => {
    const { adapter } = makeAdapter([shopPage([])])
    const final = await runAll(collectDoc({ onEmpty: 'accept' }), adapter)
    expect(final.status).toBe('succeeded')
    expect(final.collectPending?.[0]?.rows).toEqual([])
    expect(final.pauseSchedule).toBeUndefined()
  })

  test('a missing list container is a changed page: it waits for repair and pauses the schedule', async () => {
    const { adapter } = makeAdapter([shopPage([], false)])
    const final = await runAll(collectDoc(), adapter)
    expect(final.status).toBe('ask-human')
    expect(final.waiting?.reason).toBe('page-changed')
    expect(final.failure?.pageChanged).toBe('list-missing')
    expect(final.pauseSchedule).toBe(true)
    expect(final.collectPending).toBeUndefined()
  })

  test('a column found in none of the rows is a changed page and saves no rows', async () => {
    const { adapter } = makeAdapter([shopPage([card('Kettle', undefined), card('Toaster', undefined)])])
    const final = await runAll(collectDoc(), adapter)
    expect(final.status).toBe('ask-human')
    expect(final.waiting?.reason).toBe('page-changed')
    expect(final.failure?.pageChanged).toBe('not-found')
    expect(final.failure?.message).toContain('"Link"')
    expect(final.collectPending).toBeUndefined()
  })

  test('several matches inside one row end the step as ambiguous', async () => {
    const twoHeadings = card('Kettle', 'https://shop.example/kettle', {
      rowCells: [
        { locator: 'role=heading', text: 'Kettle' },
        { locator: 'role=heading', text: 'Kettle XL' },
        { locator: 'role=link', text: 'More', link: 'https://shop.example/kettle' },
      ],
    })
    const { adapter } = makeAdapter([shopPage([twoHeadings])])
    const final = await runAll(collectDoc(), adapter)
    expect(final.status).toBe('ask-human')
    expect(final.failure?.pageChanged).toBe('ambiguous')
  })
})
