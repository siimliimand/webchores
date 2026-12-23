/**
 * A loop with `skipKnown` (ai-acts-and-investigates-on-its-own, design
 * decision 11): items an earlier succeeded run did are skipped, the run only
 * reads the memory, and a test run neither skips nor remembers.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { advance, startRun, type MachineOptions } from './machine'
import { identitiesOf } from './items'
import { isTerminal, isWaiting, type RunState } from './runState'
import { FakeDoneItems, type FakeElement, type FakePageAdapter, type FakePageScript } from './fakeAdapter'
import { SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const BASE = `https://${SITE}`
const listUrl = `${BASE}/ads/`
const adUrl = (k: number): string => `${BASE}/ad/${k}/`

/** The list shows the ads `numbers`, in that order; `broken` ads lack the heading. */
function site(numbers: number[], broken: number[] = []): FakePageScript[] {
  const items: FakeElement[] = numbers.map((k, index) => ({
    locators: ['css=li a', `nth=${index + 1}|css=li a`],
    text: `ad ${k}`,
    href: adUrl(k),
  }))
  const ads: FakePageScript[] = numbers.map((k) => ({
    urlPrefix: adUrl(k),
    elements: broken.includes(k) ? [] : [{ locators: ['css=h1'], text: `Ad ${k}` }, { locators: ['css=.salary'], text: '5000' }],
  }))
  return [{ urlPrefix: listUrl, elements: items }, ...ads]
}

const doc = (skipKnown = true): WorkflowDocument =>
  makeDoc(
    [
      { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
      { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 100, ...(skipKnown ? { skipKnown: true } : {}), pause: { items: { unit: 'seconds', min: 0 } }, steps: ['open', 'salary', 'row', 'back'] },
      { id: 'open', type: 'click', effect: 'read', open: 'address', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
      { id: 'salary', type: 'extract', set: 'salary', optional: true, target: { locators: ['css=.salary'] }, expect: { timeoutMs: 1000 } },
      { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' },
      { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
    ] as WorkflowStep[],
    { inputs: {} },
  )

const rowsOf = (state: RunState): string[] => (state.collectPending ?? []).flatMap((c) => c.rows.map((r) => r['URL'] ?? ''))
const idOf = (url: string): string => identitiesOf({ matched: true, items: [{ link: url, text: '' }] })[0]?.id ?? ''

interface Options {
  document?: WorkflowDocument
  diagnostic?: boolean
  initial?: RunState
}

async function start(adapter: FakePageAdapter, options: Options = {}): Promise<RunState> {
  return startRun(options.document ?? doc(), {}, options.initial ?? makeState({ resolvedInputs: {} }), {
    adapter,
    now: () => adapter.clock.now(),
    succeededKeys: new Set<string>(),
    ...(options.diagnostic === true ? { diagnostic: true } : {}),
  })
}

async function drive(adapter: FakePageAdapter, state: RunState, options: Options = {}, until: (s: RunState) => boolean = () => false): Promise<RunState> {
  const opts: MachineOptions = { now: () => adapter.clock.now(), ...(options.diagnostic === true ? { diagnostic: true } : {}) }
  let current = state
  for (let guard = 0; guard < 1000; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status) || until(current)) return current
    if (current.pause !== undefined) adapter.clock.advance(current.pause.seconds * 1000)
    current = JSON.parse(JSON.stringify(await advance(current, options.document ?? doc(), adapter, { type: 'step-completed' }, opts))) as RunState
  }
  throw new Error('run did not settle')
}

const run = async (adapter: FakePageAdapter, options: Options = {}): Promise<RunState> => drive(adapter, await start(adapter, options), options)

/** A new device with the items in `pages`; `known` were done by earlier runs. */
function device(pages: FakePageScript[], known: number[] = []): { adapter: FakePageAdapter; memory: FakeDoneItems; clock: ReturnType<typeof makeAdapter>['clock'] } {
  const { adapter, clock } = makeAdapter(pages)
  const memory = new FakeDoneItems()
  memory.add('wf-statements', known.map((k) => idOf(adUrl(k))))
  adapter.doneItems = memory
  return { adapter, memory, clock }
}

describe('items done by an earlier run are skipped', () => {
  test('a first run does every item and hands their identities to the host', async () => {
    const { adapter } = device(site([1, 2, 3]))
    const done = await run(adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(2), adUrl(3)])
    expect(done.donePending).toEqual([1, 2, 3].map((k) => idOf(adUrl(k))))
  })

  test('the next run does only the new items, wherever they stand', async () => {
    const { adapter } = device(site([4, 1, 2, 5, 3]), [1, 2, 3])
    const done = await run(adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(4), adUrl(5)])
    expect(done.donePending).toEqual([idOf(adUrl(4)), idOf(adUrl(5))])
    expect(done.progress?.skipped).toBe(3)
    expect(adapter.openedUrls).not.toContain(adUrl(1))
  })

  test('a run with nothing new succeeds with no work', async () => {
    const { adapter } = device(site([1, 2, 3, 4]), [1, 2, 3, 4])
    const done = await run(adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([])
    expect(done.donePending).toBeUndefined()
    expect(done.itemsOpened).toBeUndefined()
    expect(done.log.flatMap((entry) => entry.warnings ?? []).join(' ')).toContain('4 passed over as done earlier')
  })

  test('a new item that appears late below the done ones is still done', async () => {
    const pages = site([1, 2, 3])
    ;(pages[0]?.elements?.[2] as FakeElement).appearsAfterMs = 500
    const { adapter, clock } = device(pages, [1, 2])
    const timer = setInterval(() => clock.advance(100), 1)
    try {
      const done = await run(adapter)
      expect(done.status).toBe('succeeded')
      expect(rowsOf(done)).toEqual([adUrl(3)])
    } finally {
      clearInterval(timer)
    }
  })

  test('a test run or replay does every item and remembers nothing', async () => {
    const { adapter, memory } = device(site([1, 2]), [1])
    const replayed = await run(adapter, { diagnostic: true })
    expect(rowsOf(replayed)).toEqual([adUrl(1), adUrl(2)])
    expect(replayed.donePending).toBeUndefined()

    const tested = await run(adapter, { initial: makeState({ resolvedInputs: {}, eachLimit: 3 }) })
    expect(tested.status).toBe('succeeded')
    expect(rowsOf(tested)).toEqual([adUrl(1), adUrl(2)])
    expect(tested.donePending).toBeUndefined()
    expect(memory.loadCalls).toEqual([])
  })

  test('without the field the memory is neither read nor filled', async () => {
    const { adapter, memory } = device(site([1, 2]), [1, 2])
    const done = await run(adapter, { document: doc(false) })
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(2)])
    expect(done.donePending).toBeUndefined()
    expect(memory.loadCalls).toEqual([])
  })

  test('an item left out is not remembered', async () => {
    const { adapter } = device(site([1, 2, 3], [2]))
    let state = await start(adapter)
    for (let guard = 0; guard < 20 && !isTerminal(state.status); guard++) {
      adapter.clock.advance(700_000)
      state = await drive(adapter, state, {}, (s) => s.progress?.retryAt !== undefined && Date.parse(s.progress.retryAt) > adapter.clock.now().getTime())
    }
    expect(state.status).toBe('succeeded')
    expect(state.progress?.leftOut).toHaveLength(1)
    expect(state.donePending).toEqual([idOf(adUrl(1)), idOf(adUrl(3))])
  })

  test('a restart keeps the identities of the finished items, each once', async () => {
    const { adapter } = device(site([1, 2, 3]))
    const middle = await drive(adapter, await start(adapter), {}, (s) => s.progress?.done.length === 2)
    const restarted = await advance(middle, doc(), adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now: () => adapter.clock.now() })
    expect(restarted.donePending).toEqual([idOf(adUrl(1)), idOf(adUrl(2))])
    const done = await drive(adapter, restarted)
    expect(done.status).toBe('succeeded')
    expect(done.donePending).toEqual([1, 2, 3].map((k) => idOf(adUrl(k))))
  })

  test('a device without the memory refuses by name', async () => {
    const { adapter } = device(site([1]))
    adapter.doneItems = null
    const state = await run(adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe('SEEN_ITEMS_UNAVAILABLE')
  })

  test('an outer item that fails gives back the inner items it finished', async () => {
    const files = (ad: number): FakeElement[] =>
      [1, 2].map((j) => ({ locators: ['css=ul a', `nth=${j}|css=ul a`], text: `file ${ad}.${j}`, href: `${BASE}/file/${ad}/${j}/` }))
    const pages: FakePageScript[] = [
      ...site([1, 2]).slice(0, 1),
      // Ad 1 lacks what the step after its files reads.
      { urlPrefix: adUrl(1), elements: [{ locators: ['css=h1'], text: 'Ad 1' }, ...files(1)] },
      { urlPrefix: adUrl(2), elements: [{ locators: ['css=h1'], text: 'Ad 2' }, ...files(2), { locators: ['css=.note'], text: 'note' }] },
      { urlPrefix: `${BASE}/file/`, elements: [{ locators: ['css=h2'], text: 'File' }] },
    ]
    const nested = makeDoc(
      [
        { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
        { id: 'ads', type: 'loop', each: ['css=li a'], maxIterations: 20, skipKnown: true, pause: { items: { unit: 'seconds', min: 0 } }, steps: ['openAd', 'files', 'openFile', 'backFile', 'note', 'backAd'] },
        { id: 'openAd', type: 'click', effect: 'read', open: 'address', target: { locators: ['nth={{ads_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
        { id: 'files', type: 'loop', each: ['css=ul a'], maxIterations: 20, skipKnown: true, pause: { items: { unit: 'seconds', min: 0 } }, steps: ['openFile', 'backFile'] },
        { id: 'openFile', type: 'click', effect: 'read', open: 'address', target: { locators: ['nth={{files_item}}|css=ul a'] }, expect: { elementPresent: 'css=h2' } },
        { id: 'backFile', type: 'navigate', url: '{{files_page_url}}', expect: { elementPresent: 'css=ul a' } },
        { id: 'note', type: 'extract', set: 'note', target: { locators: ['css=.note'] }, expect: {} },
        { id: 'backAd', type: 'navigate', url: '{{ads_page_url}}', expect: { elementPresent: 'css=li a' } },
      ] as WorkflowStep[],
      { inputs: {} },
    )
    const { adapter } = device(pages)
    const done = await run(adapter, { document: nested })
    expect(done.status).toBe('succeeded')
    expect(done.progress?.leftOut).toHaveLength(1)
    // Ad 2 and its two files; nothing of ad 1.
    expect(done.donePending).toHaveLength(3)
    expect(done.donePending).toContain(idOf(adUrl(2)))
    expect(done.donePending).not.toContain(idOf(adUrl(1)))
  })
})
