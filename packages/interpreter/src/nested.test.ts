/**
 * Repeats inside repeats and pauses (add-nested-repeats-pauses-and-live-rows, groups 4.1 to 4.5).
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakeElement, FakePageAdapter, FakePageScript } from './fakeAdapter'
import { SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const BASE = `https://${SITE}`
const listUrl = `${BASE}/ads/`
const adUrl = (k: number): string => `${BASE}/ad/${k}/`
const fileUrl = (k: number, j: number): string => `${BASE}/file/${k}/${j}/`

/** `ads` ads with `files` files each; `broken` lists "k.j" files whose page lacks the heading. */
function site(ads: number, files: number, broken: string[] = []): FakePageScript[] {
  const adLinks: FakeElement[] = Array.from({ length: ads }, (_, index) => ({
    locators: ['css=li a', `nth=${index + 1}|css=li a`],
    text: `ad ${index + 1}`,
    onEvent: { goto: adUrl(index + 1), switchPage: true },
  }))
  const pages: FakePageScript[] = []
  for (let k = 1; k <= ads; k += 1) {
    pages.push({
      urlPrefix: adUrl(k),
      elements: [
        { locators: ['css=h1'], text: `Ad ${k}` },
        ...Array.from({ length: files }, (_, index): FakeElement => ({
          locators: ['css=ul.files a', `nth=${index + 1}|css=ul.files a`],
          text: `file ${k}.${index + 1}`,
          onEvent: { goto: fileUrl(k, index + 1), switchPage: true },
        })),
      ],
    })
    for (let j = 1; j <= files; j += 1) {
      pages.push({ urlPrefix: fileUrl(k, j), elements: broken.includes(`${k}.${j}`) ? [] : [{ locators: ['css=h2'], text: `File ${k}.${j}` }] })
    }
  }
  return [{ urlPrefix: listUrl, elements: adLinks }, ...pages]
}

function steps(pause?: { items?: unknown; pages?: unknown }): WorkflowStep[] {
  return [
    { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
    { id: 'ads', type: 'loop', each: ['css=li a'], maxIterations: 20, ...(pause !== undefined ? { pause } : {}), steps: ['openAd', 'files', 'openFile', 'row', 'backFile', 'backAd'] },
    { id: 'openAd', type: 'click', effect: 'read', target: { locators: ['nth={{ads_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
    { id: 'files', type: 'loop', each: ['css=ul.files a'], maxIterations: 20, ...(pause !== undefined ? { pause } : {}), steps: ['openFile', 'row', 'backFile'] },
    { id: 'openFile', type: 'click', effect: 'read', target: { locators: ['nth={{files_item}}|css=ul.files a'] }, expect: { elementPresent: 'css=h2' } },
    { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'files.csv' },
    { id: 'backFile', type: 'navigate', url: '{{files_page_url}}', expect: { elementPresent: 'css=ul.files a' } },
    { id: 'backAd', type: 'navigate', url: '{{ads_page_url}}', expect: { elementPresent: 'css=li a' } },
  ] as WorkflowStep[]
}
const noPause = { items: { unit: 'seconds', min: 0 } }
const docOf = (pause: { items?: unknown; pages?: unknown } | undefined = noPause): WorkflowDocument => makeDoc(steps(pause), { inputs: {} })
const rowsOf = (state: RunState): string[] => (state.collectPending ?? []).flatMap((c) => c.rows.map((r) => r['URL'] ?? ''))

interface Drive {
  doc: WorkflowDocument
  adapter: FakePageAdapter
  random?: () => number
  diagnostic?: boolean
  onPause?: (state: RunState) => void
}

async function start(d: Drive, initial: RunState = makeState({ resolvedInputs: {} })): Promise<RunState> {
  return startRun(d.doc, {}, initial, { adapter: d.adapter, now: () => d.adapter.clock.now(), succeededKeys: new Set<string>(), ...(d.random !== undefined ? { random: d.random } : {}), ...(d.diagnostic !== undefined ? { diagnostic: d.diagnostic } : {}) })
}

async function drive(d: Drive, state: RunState, until: (s: RunState) => boolean = () => false): Promise<RunState> {
  let current = state
  const now = () => d.adapter.clock.now()
  for (let guard = 0; guard < 4000; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status) || until(current)) return current
    if (current.pause !== undefined) {
      d.onPause?.(current)
      d.adapter.clock.advance(current.pause.seconds * 1000)
    }
    current = await advance(current, d.doc, d.adapter, { type: 'step-completed' }, { now, ...(d.random !== undefined ? { random: d.random } : {}), ...(d.diagnostic !== undefined ? { diagnostic: d.diagnostic } : {}) })
    current = JSON.parse(JSON.stringify(current)) as RunState
  }
  throw new Error('run did not settle')
}

describe('a repeat inside a repeat', () => {
  test('two ads with three files each: six rows, the outer list is back at each end', async () => {
    const { adapter } = makeAdapter(site(2, 3))
    const d: Drive = { doc: docOf(), adapter }
    const done = await drive(d, await start(d))
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([1, 2].flatMap((k) => [1, 2, 3].map((j) => fileUrl(k, j))))
    expect(done.progress?.done).toHaveLength(2)
    expect(done.loop).toBeUndefined()
    expect(done.outerLoops).toBeUndefined()
    expect(done.innerProgress).toBeUndefined()
  })

  test('one failing file is set aside and the others go on', async () => {
    const { adapter } = makeAdapter(site(2, 3, ['1.2']))
    const d: Drive = { doc: docOf(), adapter }
    const done = await drive(d, await start(d))
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([fileUrl(1, 1), fileUrl(1, 3), fileUrl(2, 1), fileUrl(2, 2), fileUrl(2, 3)])
  })

  test('the same file under two ads counts twice', async () => {
    const script = site(2, 2)
    // Both ads list the same file addresses.
    for (const page of script) if (page.urlPrefix === adUrl(2)) for (const el of page.elements ?? []) if (el.onEvent?.goto !== undefined) el.onEvent.goto = el.onEvent.goto.replace('/file/2/', '/file/1/')
    const { adapter } = makeAdapter(script)
    const d: Drive = { doc: docOf(), adapter }
    const done = await drive(d, await start(d))
    expect(done.status).toBe('succeeded')
    // Four file visits, none skipped as "done" because the ads differ: counted by identity, not by address.
    expect(rowsOf(done)).toHaveLength(4)
    expect(done.itemsOpened).toBe(2 + 4)
  })

  test('the state is plain JSON in the middle of an inner repeat, and carries on', async () => {
    const { adapter } = makeAdapter(site(2, 3))
    const d: Drive = { doc: docOf(), adapter }
    const middle = await drive(d, await start(d), (s) => s.outerLoops !== undefined && (s.loop?.iteration ?? 0) === 1 && s.loop?.loopStepId === 'files' && s.loop.bodyPos === 0)
    expect(middle.outerLoops?.map((f) => f.loopStepId)).toEqual(['ads'])
    expect(middle.progress?.loopStepId).toBe('ads')
    expect(middle.innerProgress?.map((p) => p.loopStepId)).toEqual(['files'])
    const done = await drive(d, JSON.parse(JSON.stringify(middle)) as RunState)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toHaveLength(6)
  })

  test('a restart in the middle of ad 2 goes on with ad 2 and does its files, not ad 1 again', async () => {
    const { adapter } = makeAdapter(site(2, 3))
    const d: Drive = { doc: docOf(), adapter }
    const middle = await drive(d, await start(d), (s) => s.progress?.done.length === 1 && s.loop?.loopStepId === 'files' && s.loop.iteration === 1)
    const restarted = await advance(JSON.parse(JSON.stringify(middle)) as RunState, d.doc, adapter, { type: 'interrupted', reason: 'worker-restart' }, { now: () => adapter.clock.now() })
    const done = await drive(d, restarted)
    expect(done.status).toBe('succeeded')
    expect(done.progress?.done).toHaveLength(2)
    expect(rowsOf(done).filter((url) => url.includes('/file/1/'))).toHaveLength(3)
  })
})

describe('the run-wide limit', () => {
  test('the 10,001st item opened ends the run and names the levels', async () => {
    const { adapter } = makeAdapter(site(2, 3))
    const d: Drive = { doc: docOf(), adapter }
    const done = await drive(d, await start(d, makeState({ resolvedInputs: {}, itemsOpened: 9_999 })))
    expect(done.status).toBe('failed-and-notified')
    expect(done.failure?.message).toContain('more than 10000 items in all its repeats')
    expect(done.failure?.message).toContain('"ads"')
  })
})

describe('pauses', () => {
  test('the default pause between items is 2 to 6 seconds, drawn with the random source', async () => {
    const { adapter } = makeAdapter(site(3, 1))
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
        { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 9, steps: ['open', 'back'] },
        { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
        { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
      ] as WorkflowStep[],
      { inputs: {} },
    )
    const seen: number[] = []
    const d: Drive = { doc, adapter, random: () => 0.5, onPause: (s) => void seen.push(s.pause?.seconds ?? -1) }
    const done = await drive(d, await start(d))
    expect(done.status).toBe('succeeded')
    // Three items: a pause before items 2 and 3, none before the first or after the last.
    expect(seen).toEqual([4, 4])
  })

  test('a set pause of 1 to 2 hours, then a pause between result pages that was not set uses the default', async () => {
    const { adapter } = makeAdapter(site(2, 1))
    const d: Drive = { doc: docOf({ items: { unit: 'hours', min: 1, max: 2 } }), adapter, random: () => 0 }
    const seen: number[] = []
    d.onPause = (s) => void seen.push(s.pause?.seconds ?? -1)
    const done = await drive(d, await start(d))
    expect(done.status).toBe('succeeded')
    // Ads: a pause before ad 2. Files: one file per ad, so none inside.
    expect(seen).toEqual([3600])
  })

  test('a pause is a record on the state, and a step event after it goes on without a second pause', async () => {
    const { adapter } = makeAdapter(site(2, 1))
    const d: Drive = { doc: docOf({ items: { unit: 'seconds', min: 10 } }), adapter, random: () => 0 }
    const paused = await drive(d, await start(d), (s) => s.pause !== undefined)
    expect(paused.pause).toMatchObject({ seconds: 10 })
    expect(Date.parse(paused.pause?.until ?? '') - adapter.clock.now().getTime()).toBe(10_000)
    const next = await advance(paused, d.doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    expect(next.pause).toBeUndefined()
    expect(next.loop?.iteration).toBe(1)
  })

  test('a trial caps a one-day pause at 5 seconds and logs the real length', async () => {
    const { adapter } = makeAdapter(site(2, 1))
    const d: Drive = { doc: docOf({ items: { unit: 'days', min: 1 } }), adapter, random: () => 0 }
    const paused = await drive(d, await start(d, makeState({ resolvedInputs: {}, eachLimit: 3 })), (s) => s.pause !== undefined)
    expect(paused.pause?.seconds).toBe(5)
    const text = JSON.stringify(paused.log)
    expect(text).toContain('shortened to 5 s in a test')
    expect(text).toContain('pause of 24 h')
  })

  test('a restart forgets the pause record', async () => {
    const { adapter } = makeAdapter(site(2, 1))
    const d: Drive = { doc: docOf({ items: { unit: 'seconds', min: 10 } }), adapter, random: () => 0 }
    const paused = await drive(d, await start(d), (s) => s.pause !== undefined)
    const restarted = await advance(paused, d.doc, adapter, { type: 'interrupted', reason: 'worker-restart' }, { now: () => adapter.clock.now() })
    expect(restarted.pause).toBeUndefined()
  })
})

describe('values handed over for a Sheet while the run goes on (4.6)', () => {
  function sheetDoc(): WorkflowDocument {
    return makeDoc(
      [
        { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
        { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 9, pause: { items: { unit: 'seconds', min: 0 } }, steps: ['open', 'title', 'save', 'price', 'back'] },
        { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
        { id: 'title', type: 'extract', set: 'title', target: { locators: ['css=h1'] }, expect: {} },
        { id: 'save', type: 'collect', values: { url: '{{page_url}}', title: '{{title}}', price: '{{price}}' }, to: 'google_sheet', saveAs: 'ads' },
        { id: 'price', type: 'extract', set: 'price', optional: true, target: { locators: ['css=h1'] }, expect: {} },
        { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
      ] as WorkflowStep[],
      { inputs: {} },
    )
  }
  test('a title read before the saving step and a price read after it both arrive, with the item key', async () => {
    const { adapter } = makeAdapter(site(1, 0))
    const d: Drive = { doc: sheetDoc(), adapter }
    const done = await drive(d, await start(d))
    const cells = done.cellsPending ?? []
    expect(cells.map((c) => c.column)).toEqual(['title', 'url', 'title', 'price'])
    const keys = new Set(cells.map((c) => c.itemKey))
    expect(keys.size).toBe(1)
    expect([...keys][0]).not.toBe('')
    expect(cells.find((c) => c.column === 'price')?.stepId).toBe('save')
  })
  test('a trial hands over none', async () => {
    const { adapter } = makeAdapter(site(1, 0))
    const d: Drive = { doc: sheetDoc(), adapter }
    const done = await drive(d, await start(d, makeState({ resolvedInputs: {}, eachLimit: 3 })))
    expect(done.cellsPending).toBeUndefined()
  })
})

describe('an unfinished job continues by itself only within a week (5.2)', () => {
  const DAY = 24 * 3_600_000
  async function afterFirstAd(pause?: { unit: 'days' | 'seconds'; min: number }): Promise<{ d: Drive; middle: RunState; adapter: FakePageAdapter }> {
    const { adapter } = makeAdapter(site(2, 1))
    const d: Drive = { doc: docOf(pause === undefined ? { items: { unit: 'seconds', min: 1 } } : { items: pause }), adapter, random: () => 0 }
    const middle = await drive(d, await start(d), (s) => (s.progress?.done.length ?? 0) === 1 && s.pause !== undefined)
    return { d, middle, adapter }
  }
  const restartAt = (state: RunState, d: Drive, adapter: FakePageAdapter, at: number): Promise<RunState> =>
    advance(JSON.parse(JSON.stringify(state)) as RunState, d.doc, adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now: () => new Date(at) })

  test('Chrome comes back after 10 days: the run ends as failed and keeps its progress', async () => {
    const { d, middle, adapter } = await afterFirstAd()
    const last = Date.parse(middle.progress!.lastFinishedAt!)
    const later = await restartAt(middle, d, adapter, last + 10 * DAY)
    expect(later.status).toBe('failed-and-notified')
    expect(later.failure?.code).toBe('CONTINUE_EXPIRED')
    expect(later.progress?.done).toHaveLength(1)
    const sooner = await restartAt(middle, d, adapter, last + 6 * DAY)
    expect(sooner.status).toBe('running')
  })

  test('a planned pause of 30 days does not count: it goes on 10 days in, and the week counts from its end', async () => {
    const { d, middle, adapter } = await afterFirstAd({ unit: 'days', min: 30 })
    const until = Date.parse(middle.pause!.until)
    const during = await restartAt(middle, d, adapter, Date.parse(middle.progress!.lastFinishedAt!) + 10 * DAY)
    expect(during.status).toBe('running')
    const afterWeek = await restartAt(middle, d, adapter, until + 8 * DAY)
    expect(afterWeek.failure?.code).toBe('CONTINUE_EXPIRED')
    expect((await restartAt(middle, d, adapter, until + 2 * DAY)).status).toBe('running')
  })
})
