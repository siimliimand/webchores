/**
 * A long repeat's progress (add-builder-conditions-and-paging, group 9):
 * finished items are recognised and passed over, a failing item is waited for
 * or set aside, many failures stop the job, and a restart goes on.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { advance, startRun } from './machine'
import { identitiesOf } from './items'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakeElement, FakePageAdapter, FakePageScript } from './fakeAdapter'
import { SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const BASE = `https://${SITE}`
const listUrl = `${BASE}/ads/`
const adUrl = (k: number): string => `${BASE}/ad/${k}/`

/** `broken`: the ads whose page lacks the heading the steps wait for. */
function site(count: number, broken: number[] = []): FakePageScript[] {
  const items: FakeElement[] = Array.from({ length: count }, (_, index) => ({
    locators: ['css=li a', `nth=${index + 1}|css=li a`],
    text: `ad ${index + 1}`,
    onEvent: { goto: adUrl(index + 1), switchPage: true },
  }))
  const ads: FakePageScript[] = Array.from({ length: count }, (_, index) => ({
    urlPrefix: adUrl(index + 1),
    elements: broken.includes(index + 1) ? [] : [{ locators: ['css=h1'], text: `Ad ${index + 1}` }],
  }))
  return [{ urlPrefix: listUrl, elements: items }, ...ads]
}

function steps(): WorkflowStep[] {
  return [
    { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
    { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 100, steps: ['open', 'row', 'back'] },
    { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
    { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' },
    { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
  ] as WorkflowStep[]
}
const doc = (): WorkflowDocument => makeDoc(steps(), { inputs: {} })
const rowsOf = (state: RunState): string[] => (state.collectPending ?? []).flatMap((c) => c.rows.map((r) => r['URL'] ?? ''))

async function start(adapter: FakePageAdapter, initial: RunState = makeState({ resolvedInputs: {} })): Promise<RunState> {
  return startRun(doc(), {}, initial, { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() })
}

/** Drives until the run ends, waits, or `until` says stop. */
async function drive(state: RunState, adapter: FakePageAdapter, until: (s: RunState) => boolean = () => false): Promise<RunState> {
  let current = state
  const now = () => adapter.clock.now()
  for (let guard = 0; guard < 2000; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status) || until(current)) return current
    current = await advance(current, doc(), adapter, { type: 'step-completed' }, { now })
    current = JSON.parse(JSON.stringify(current)) as RunState // the saved state is plain JSON
  }
  throw new Error('run did not settle')
}

const idsOf = (count: number): string[] => identitiesOf({ matched: true, items: Array.from({ length: count }, (_, i) => ({ link: adUrl(i + 1), text: '' })) }).map((i) => i.id)

describe('items are recognised, not counted', () => {
  test('a job that takes progress over does not open the ads that are done', async () => {
    const { adapter } = makeAdapter(site(4))
    const ids = idsOf(4)
    const initial = makeState({
      resolvedInputs: {},
      progress: { loopStepId: 'each', done: [ids[0] as string, ids[1] as string], aside: [], leftOut: [], skipped: 0, tried: 2, failed: 0, failStreak: 0, pageUrls: [] },
      collectPending: [{ stepId: 'row', file: 'ads.csv', mode: 'append', separator: 'comma', key: ['URL'], columns: ['URL'], rows: [{ URL: adUrl(1) }, { URL: adUrl(2) }] }],
    })
    const done = await drive(await start(adapter, initial), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(2), adUrl(3), adUrl(4)])
    expect(done.progress?.skipped).toBe(2)
    expect(done.progress?.done).toHaveLength(4)
  })

  test('an ad added on top of the list does not make a done ad be done again', async () => {
    const pages = site(4)
    const { adapter } = makeAdapter(pages)
    const ids = idsOf(4)
    // Ad 5 is new and stands first now; ads 1-2 are done, so the list moved down by one.
    const list = pages.find((p) => p.urlPrefix === listUrl)
    list?.elements?.forEach((el, index) => { el.text = `ad ${index + 2}` })
    const fresh: FakeElement = { locators: ['css=li a'], text: 'new', onEvent: { goto: adUrl(5), switchPage: true } }
    pages.push({ urlPrefix: adUrl(5), elements: [{ locators: ['css=h1'], text: 'Ad 5' }] })
    list?.elements?.unshift(fresh)
    list?.elements?.forEach((el, index) => { el.locators = ['css=li a', `nth=${index + 1}|css=li a`] })
    const initial = makeState({
      resolvedInputs: {},
      progress: { loopStepId: 'each', done: [ids[0] as string, ids[1] as string], aside: [], leftOut: [], skipped: 0, tried: 2, failed: 0, failStreak: 0, pageUrls: [] },
    })
    const done = await drive(await start(adapter, initial), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done).sort()).toEqual([adUrl(3), adUrl(4), adUrl(5)])
    expect(done.progress?.skipped).toBe(2)
  })

  test('an address without the list goes back to the first page', async () => {
    const { adapter } = makeAdapter(site(2))
    const initial = makeState({
      resolvedInputs: {},
      progress: { loopStepId: 'each', done: [], aside: [], leftOut: [], skipped: 0, tried: 0, failed: 0, failStreak: 0, pageUrls: [`${BASE}/gone/`, `${BASE}/gone/2`] },
    })
    const done = await drive(await start(adapter, initial), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done).sort()).toEqual([adUrl(1), adUrl(2)])
  })

  test('trials and replays keep no progress and take none over', async () => {
    const { adapter } = makeAdapter(site(3))
    const done = await drive(await start(adapter, makeState({ resolvedInputs: {}, eachLimit: 2 })), adapter)
    expect(done.status).toBe('succeeded')
    expect(done.progress).toBeUndefined()
  })
})

describe('a restart goes on where the job stopped', () => {
  test('every item and its row are there exactly once, however often the run is interrupted', async () => {
    const { adapter } = makeAdapter(site(6))
    const now = () => adapter.clock.now()
    let state = await start(adapter)
    let interruptions = 0
    for (let guard = 0; guard < 3000 && !isTerminal(state.status); guard++) {
      state = JSON.parse(JSON.stringify(await advance(state, doc(), adapter, { type: 'step-completed' }, { now }))) as RunState
      // Chrome closes at the start of every second item: more often than the budget of two, since items finish.
      if (!isTerminal(state.status) && (state.progress?.done.length ?? 0) > interruptions && state.log.at(-1)?.stepId === 'back') {
        interruptions += 1
        state = await advance(state, doc(), adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now })
      }
    }
    expect(interruptions).toBeGreaterThanOrEqual(4)
    expect(state.status).toBe('succeeded')
    expect(rowsOf(state)).toEqual([1, 2, 3, 4, 5, 6].map(adUrl))
    expect(state.restartCount).toBeLessThanOrEqual(1)
  })

  test('an unfinished item gives its rows back and is done again from its first step', async () => {
    const { adapter } = makeAdapter(site(3))
    const now = () => adapter.clock.now()
    // Stop right after the row of item 2 was added, before the item finished.
    const mid = await drive(await start(adapter), adapter, (s) => s.log.filter((entry) => entry.stepId === 'row').length === 2 && s.log.at(-1)?.stepId === 'row')
    expect(rowsOf(mid)).toEqual([adUrl(1), adUrl(2)])
    const restarted = await advance(mid, doc(), adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now })
    expect(rowsOf(restarted)).toEqual([adUrl(1)])
    const done = await drive(restarted, adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(2), adUrl(3)])
  })
})

describe('one bad item does not end the job', () => {
  test('an ad that is not there is set aside, tried once more at the end and left out', async () => {
    const { adapter } = makeAdapter(site(4, [2]))
    const done = await drive(await start(adapter), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(3), adUrl(4)])
    expect(done.progress?.leftOut).toHaveLength(1)
    expect(done.progress?.leftOut[0]?.link).toBe(adUrl(2))
    expect(done.progress?.aside).toEqual([])
    expect(done.log.some((entry) => (entry.warnings ?? []).some((w) => /1 item was left out/.test(w)))).toBe(true)
  })

  test('an ad that works when tried at the end is done and leaves no warning', async () => {
    const pages = site(3, [2])
    const { adapter } = makeAdapter(pages)
    const aside = await drive(await start(adapter), adapter, (s) => (s.progress?.aside.length ?? 0) === 1)
    expect(aside.progress?.aside[0]?.link).toBe(adUrl(2))
    // The site is back: the ad's page shows its heading now.
    pages.find((p) => p.urlPrefix === adUrl(2))?.elements?.push({ locators: ['css=h1'], text: 'Ad 2' })
    const done = await drive(aside, adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done).sort()).toEqual([adUrl(1), adUrl(2), adUrl(3)])
    expect(done.progress?.leftOut).toEqual([])
    expect(done.progress?.done).toHaveLength(3)
    expect(done.log.some((entry) => (entry.warnings ?? []).some((w) => /left out/.test(w)))).toBe(false)
  })

  test('a page that did not load is tried again after 30 s, 2 min and 10 min, then set aside', async () => {
    const s = steps()
    s.splice(3, 0, { id: 'page', type: 'navigate', url: `${BASE}/missing/`, expect: { textVisible: 'never there' } } as WorkflowStep)
    ;(s.find((step) => step.id === 'each') as Extract<WorkflowStep, { type: 'loop' }>).steps = ['open', 'page', 'row', 'back']
    const withPage = makeDoc(s, { inputs: {} })
    const { adapter } = makeAdapter([...site(2), { urlPrefix: `${BASE}/missing/`, elements: [{ locators: ['css=h1'], text: 'Not found' }] }])
    const now = () => adapter.clock.now()
    let state = await startRun(withPage, {}, makeState({ resolvedInputs: {} }), { adapter, now, succeededKeys: new Set<string>() })
    const pauses: number[] = []
    for (let guard = 0; guard < 4000 && !isTerminal(state.status) && !isWaiting(state.status); guard++) {
      const before = state.progress?.retryAt
      state = JSON.parse(JSON.stringify(await advance(state, withPage, adapter, { type: 'step-completed' }, { now }))) as RunState
      const at = state.progress?.retryAt
      if (at !== undefined && at !== before) pauses.push(Date.parse(at) - now().getTime())
    }
    expect(pauses.slice(0, 3)).toEqual([30_000, 120_000, 600_000])
    expect(state.status).toBe('succeeded')
    expect(state.progress?.leftOut).toHaveLength(2)
    expect(rowsOf(state)).toEqual([])
  })

  test('with no connection the pause waits for the computer to be online and counts no attempt', async () => {
    const s = steps()
    s.splice(3, 0, { id: 'page', type: 'navigate', url: `${BASE}/missing/`, expect: { textVisible: 'never there' } } as WorkflowStep)
    ;(s.find((step) => step.id === 'each') as Extract<WorkflowStep, { type: 'loop' }>).steps = ['open', 'page', 'row', 'back']
    const withPage = makeDoc(s, { inputs: {} })
    const { adapter } = makeAdapter([...site(1), { urlPrefix: `${BASE}/missing/`, elements: [] }])
    const now = () => adapter.clock.now()
    let state = await startRun(withPage, {}, makeState({ resolvedInputs: {} }), { adapter, now, succeededKeys: new Set<string>(), isOffline: () => true })
    for (let guard = 0; guard < 60 && !state.progress?.waitingOnline; guard++) {
      state = JSON.parse(JSON.stringify(await advance(state, withPage, adapter, { type: 'step-completed' }, { now, isOffline: () => true }))) as RunState
    }
    expect(state.progress?.waitingOnline).toBe(true)
    expect(state.loop?.attempt ?? 0).toBe(0)
    expect(Date.parse(state.progress?.retryAt ?? '') - now().getTime()).toBe(60_000)
  })
})

describe('many bad items stop the job', () => {
  test('five ads in a row that lack what a step needs: the run waits for a repair and keeps its progress', async () => {
    const { adapter } = makeAdapter(site(10, [3, 4, 5, 6, 7]))
    const done = await drive(await start(adapter), adapter)
    expect(done.status).toBe('ask-human')
    expect(done.failure?.pageChanged).toBe('not-found')
    expect(done.progress?.done).toHaveLength(2)
    // The items of that last row are not "set aside": a continued or repaired job does them.
    expect(done.progress?.aside).toEqual([])
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(2)])
  })

  test('one in the middle of many is only set aside', async () => {
    const { adapter } = makeAdapter(site(8, [4, 6]))
    const done = await drive(await start(adapter), adapter)
    expect(done.status).toBe('succeeded')
    expect(done.progress?.leftOut).toHaveLength(2)
  })
})
