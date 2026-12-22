/**
 * Conditions, optional reads and result pages of a repeat (add-builder-
 * conditions-and-paging, groups 3.2 to 3.5), driven through the fake adapter.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakeElement, FakePageAdapter, FakePageScript } from './fakeAdapter'
import { SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const BASE = `https://${SITE}`
const pageUrl = (n: number): string => `${BASE}/ads/${n}/`
const adUrl = (page: number, k: number): string => `${BASE}/ad/p${page}k${k}/`

type Kind = string | null // null: the ad has no "Töö tüüp"

function listPage(page: number, kinds: Kind[], opts: { pager?: 'number' | 'link' | 'none'; nextOn?: boolean; nextGoes?: string; disabled?: boolean } = {}): FakePageScript[] {
  const items: FakeElement[] = kinds.map((_, index) => ({
    locators: ['css=li a', `nth=${index + 1}|css=li a`],
    text: `ad ${index + 1}`,
    onEvent: { goto: adUrl(page, index + 1), switchPage: true },
  }))
  const elements: FakeElement[] = [...items]
  const pager = opts.pager ?? 'number'
  const next = opts.nextOn ?? true
  if (pager === 'number') {
    elements.push({ id: 'pager', locators: ['css=ul.pager'], text: 'pager' })
    if (next) {
      elements.push({
        inside: 'pager',
        text: String(page + 1),
        locators: ['css=ul.pager a'],
        disabled: opts.disabled,
        onEvent: { goto: opts.nextGoes ?? pageUrl(page + 1), switchPage: true },
      })
    }
  } else if (pager === 'link' && next) {
    elements.push({ locators: ['role=link[name=Next]'], text: 'Next', disabled: opts.disabled, onEvent: { goto: opts.nextGoes ?? pageUrl(page + 1), switchPage: true } })
  }
  const list: FakePageScript = { urlPrefix: pageUrl(page), elements }
  const ads: FakePageScript[] = kinds.map((kind, index) => ({
    urlPrefix: adUrl(page, index + 1),
    elements: kind === null ? [{ locators: ['css=h1'], text: 'Ad' }] : [{ locators: ['css=h1'], text: 'Ad' }, { locators: ['beside=Töö tüüp'], text: kind }],
  }))
  return [list, ...ads]
}

function steps(pages: { by: 'number' | 'link'; target: string[]; max?: number } | undefined, extra: Partial<Extract<WorkflowStep, { type: 'loop' }>> = {}): WorkflowStep[] {
  return [
    { id: 'go', type: 'navigate', url: pageUrl(1), expect: { elementPresent: 'css=li a' } },
    { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 10, ...(pages !== undefined ? { pages } : {}), steps: ['open', 'kind', 'cond', 'row', 'back'], ...extra },
    { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
    { id: 'kind', type: 'extract', set: 'kind', optional: true, target: { locators: ['beside=Töö tüüp'] }, expect: {} },
    { id: 'cond', type: 'branch', left: '{{kind}}', op: 'contains', right: 'osaline', ignoreCase: true, thenStep: 'row', elseStep: 'back' },
    { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' },
    { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
  ] as WorkflowStep[]
}
const PAGER = { by: 'number' as const, target: ['css=ul.pager'], max: 5 }

async function drive(state: RunState, doc: WorkflowDocument, adapter: FakePageAdapter, roundTrip = false): Promise<RunState> {
  let current = state
  const now = () => adapter.clock.now()
  if (current.status === 'queued') current = await startRun(doc, {}, current, { adapter, now, succeededKeys: new Set<string>() })
  for (let guard = 0; guard < 1000; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now })
    // The service worker may stop at any step boundary: the saved state is plain JSON.
    if (roundTrip) current = JSON.parse(JSON.stringify(current)) as RunState
  }
  throw new Error('run did not settle')
}
const doc = (s: WorkflowStep[]): WorkflowDocument => makeDoc(s, { inputs: {} })
const rowsOf = (state: RunState): string[] => (state.collectPending ?? []).flatMap((c) => c.rows.map((r) => r['URL'] ?? ''))

describe('conditions and optional reads', () => {
  test('only matching items make a row, over two result pages, ignoring case', async () => {
    const { adapter } = makeAdapter([
      ...listPage(1, ['täistööaeg või osaline tööaeg', 'täistööaeg', null]),
      ...listPage(2, ['OSALINE tööaeg', 'täistööaeg', 'osaline'], { nextOn: false }),
    ])
    const done = await drive(makeState(), doc(steps(PAGER)), adapter)
    expect(done.failure).toBeUndefined()
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1), adUrl(2, 1), adUrl(2, 3)])
    expect(done.log.filter((e) => e.stepId === 'open')).toHaveLength(6)
    expect(JSON.stringify(done.log.filter((e) => e.stepId === 'kind'))).toContain('was missing')
  })

  test('an item without the value does not inherit the one before', async () => {
    const { adapter } = makeAdapter(listPage(1, ['osaline', null, 'täis', 'osaline'], { pager: 'none' }))
    const done = await drive(makeState(), doc(steps(undefined)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1), adUrl(1, 4)])
  })

  test('a value missing on every item is a changed page', async () => {
    const { adapter } = makeAdapter(listPage(1, [null, null, null, null], { pager: 'none' }))
    const done = await drive(makeState(), doc(steps(undefined)), adapter)
    // A changed page waits for a repair offer; it is never a success with no rows.
    expect(done.status).toBe('ask-human')
    expect(done.failure?.pageChanged).toBe('not-found')
    expect(done.failure?.message).toMatch(/no value on any of the 3 items/)
  })

  test('a field under captions of two languages is read under either, waited for, and is no changed page', async () => {
    const { adapter } = makeAdapter([
      ...listPage(1, [null, null, null], { pager: 'none' }).slice(0, 1),
      { urlPrefix: adUrl(1, 1), elements: [{ locators: ['css=h1'], text: 'Ad' }, { locators: ['beside=Töö tüüp'], text: 'täistööaeg' }] },
      { urlPrefix: adUrl(1, 2), elements: [{ locators: ['css=h1'], text: 'Ad' }, { locators: ['beside=Job type'], text: 'Full-time' }] },
      { urlPrefix: adUrl(1, 3), elements: [{ locators: ['css=h1'], text: 'Ad' }] },
    ])
    const both = steps(undefined).map((step) =>
      step.id === 'kind'
        ? { ...step, target: { locators: ['beside=Töö tüüp', 'beside=Job type'] }, expect: { timeoutMs: 5000 } }
        : step.id === 'cond'
          ? { ...step, op: '==', right: 'täistööaeg', any: [{ left: '{{kind}}', op: '==', right: 'Full-time', ignoreCase: true }] }
          : step,
    ) as WorkflowStep[]
    const done = await drive(makeState(), doc(both), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1), adUrl(1, 2)])
    expect(JSON.stringify(done.log)).not.toContain('fallback locator')
  })

  test('a field under several captions waits through a page that answers nothing yet', async () => {
    const { adapter } = makeAdapter([
      ...listPage(1, [null], { pager: 'none' }).slice(0, 1),
      { urlPrefix: adUrl(1, 1), waitForUnanswered: 2, elements: [{ locators: ['css=h1'], text: 'Ad' }, { locators: ['beside=Job type'], text: 'Full-time' }] },
    ])
    const both = steps(undefined).map((step) =>
      step.id === 'kind'
        ? { ...step, target: { locators: ['beside=Töö tüüp', 'beside=Job type'] }, expect: { timeoutMs: 5000 } }
        : step.id === 'cond'
          ? { ...step, op: '==', right: 'Full-time' }
          : step.id === 'open'
            ? { ...step, expect: {} } // the click cannot wait for one of several captions: the read waits
            : step,
    ) as WorkflowStep[]
    const done = await drive(makeState(), doc(both), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1)])
  })

  test('one missing of three is only logged', async () => {
    const { adapter } = makeAdapter(listPage(1, ['osaline', null, 'osaline'], { pager: 'none' }))
    const done = await drive(makeState(), doc(steps(undefined)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toHaveLength(2)
  })

  test('an optional read that is ambiguous is never guessed: the item is left out, the others go on', async () => {
    const pages = listPage(1, ['osaline', 'osaline'], { pager: 'none' })
    const ad = pages.find((p) => p.urlPrefix === adUrl(1, 1))
    ad?.elements?.push({ locators: ['beside=Töö tüüp'], text: 'täis' })
    const { adapter } = makeAdapter(pages)
    const done = await drive(makeState(), doc(steps(undefined)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 2)])
    expect(done.progress?.leftOut).toHaveLength(1)
  })
})

describe('result pages', () => {
  test('a numbers-only pager is followed to the last page and the log says how many', async () => {
    const { adapter } = makeAdapter([
      ...listPage(1, ['osaline']),
      ...listPage(2, ['osaline']),
      ...listPage(3, ['osaline'], { nextOn: false }),
    ])
    const done = await drive(makeState(), doc(steps(PAGER)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1), adUrl(2, 1), adUrl(3, 1)])
    expect(JSON.stringify(done.log)).toContain('did 3 items on 3 result pages')
  })

  test('the link form follows a next link; a disabled one ends the repeat without a warning', async () => {
    const link = { by: 'link' as const, target: ['role=link[name=Next]'], max: 5 }
    const { adapter } = makeAdapter([...listPage(1, ['osaline'], { pager: 'link' }), ...listPage(2, ['osaline'], { pager: 'link', disabled: true })])
    const done = await drive(makeState(), doc(steps(link)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1), adUrl(2, 1)])
    expect(done.log.some((e) => e.status === 'warned' && e.stepId === 'each')).toBe(false)
  })

  test('a search with one page has no pager and ends without a warning', async () => {
    const { adapter } = makeAdapter(listPage(1, ['osaline', 'osaline'], { pager: 'none' }))
    const done = await drive(makeState(), doc(steps(PAGER)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toHaveLength(2)
    expect(done.log.filter((e) => e.stepId === 'each').some((e) => e.status === 'warned')).toBe(false)
  })

  test('a pager that was there and is gone is a changed page', async () => {
    const { adapter } = makeAdapter([...listPage(1, ['osaline']), ...listPage(2, ['osaline'], { pager: 'none' })])
    const done = await drive(makeState(), doc(steps(PAGER)), adapter)
    expect(done.status).toBe('ask-human')
    expect(done.failure?.message).toMatch(/pager on an earlier result page/)
  })

  test('the next page leading back to a page done ends the repeat with a warning', async () => {
    const { adapter } = makeAdapter([...listPage(1, ['osaline']), ...listPage(2, ['osaline'], { nextGoes: pageUrl(1) })])
    const done = await drive(makeState(), doc(steps(PAGER)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1), adUrl(2, 1)])
    expect(JSON.stringify(done.log)).toContain('already done')
  })

  test('an unchanged address ends the repeat with a warning', async () => {
    const { adapter } = makeAdapter(listPage(1, ['osaline'], { nextGoes: pageUrl(1) }))
    const done = await drive(makeState(), doc(steps(PAGER)), adapter)
    expect(done.status).toBe('succeeded')
    expect(JSON.stringify(done.log)).toContain('the next page did not open')
  })

  test('the most pages ends the repeat with a warning while a next control exists', async () => {
    const { adapter } = makeAdapter([...listPage(1, ['osaline']), ...listPage(2, ['osaline']), ...listPage(3, ['osaline'])])
    const done = await drive(makeState(), doc(steps({ ...PAGER, max: 2 })), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1, 1), adUrl(2, 1)])
    expect(JSON.stringify(done.log)).toContain('the most this run opens')
  })

  test('a list that is missing on the next page is a changed page', async () => {
    const { adapter } = makeAdapter([...listPage(1, ['osaline']), ...listPage(2, [], { pager: 'none' })])
    const done = await drive(makeState(), doc(steps(PAGER)), adapter)
    expect(done.status).toBe('ask-human')
    expect(done.failure?.pageChanged).toBe('not-found')
  })

  test('a trial does at most three items on a page and two pages', async () => {
    const five: Kind[] = ['osaline', 'osaline', 'osaline', 'osaline', 'osaline']
    const { adapter } = makeAdapter([...listPage(1, five), ...listPage(2, five), ...listPage(3, five)])
    const done = await drive(makeState({ eachLimit: 3 }), doc(steps(PAGER)), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toHaveLength(6)
    expect(rowsOf(done).filter((url) => url.includes('p2'))).toHaveLength(3)
  })

  test('a run saved as JSON after every step carries on with the same page and item', async () => {
    const make = () => makeAdapter([...listPage(1, ['osaline', 'osaline']), ...listPage(2, ['osaline', null, 'osaline'], { nextOn: false })]).adapter
    const straight = await drive(makeState(), doc(steps(PAGER)), make())
    const resumed = await drive(makeState(), doc(steps(PAGER)), make(), true)
    expect(rowsOf(resumed)).toEqual(rowsOf(straight))
    expect(rowsOf(resumed)).toHaveLength(4)
    expect(resumed.status).toBe('succeeded')
  })
})

describe('a long job', () => {
  test('1,000 items over 34 pages keep the run state small', async () => {
    const perPage = 30
    const pages: FakePageScript[] = []
    for (let page = 1; page <= 34; page++) {
      const count = page === 34 ? 1000 - 33 * perPage : perPage
      pages.push(...listPage(page, Array.from({ length: count }, () => 'osaline'), { nextOn: page < 34 }))
    }
    const { adapter } = makeAdapter(pages)
    const longDoc = doc(steps({ ...PAGER, max: 40 }, { maxIterations: 30 }))
    let current = await startRun(longDoc, {}, makeState(), { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() })
    let biggest = 0
    for (let guard = 0; guard < 20000 && !isTerminal(current.status) && !isWaiting(current.status); guard++) {
      current = await advance(current, longDoc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
      if (guard % 25 === 0) biggest = Math.max(biggest, JSON.stringify(current).length)
    }
    biggest = Math.max(biggest, JSON.stringify(current).length)
    console.info(`run state after 1,000 items over 34 pages: ${biggest} bytes, log entries ${current.log.length}`)
    expect(current.status).toBe('succeeded')
    expect(rowsOf(current)).toHaveLength(1000)
    expect(biggest).toBeLessThan(2 * 1024 * 1024)
  }, 120_000)
})
