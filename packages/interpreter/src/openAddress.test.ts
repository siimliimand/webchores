/**
 * A click step with `open: "address"` (ai-acts-and-investigates-on-its-own,
 * design decision 8): nothing is clicked, the item's own address is loaded in
 * the run's tab, inside the allowed sites.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { PAGE_NOT_READABLE, advance, startRun, type MachineOptions } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { FakeElement, FakePageAdapter, FakePageScript } from './fakeAdapter'
import { SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const BASE = `https://${SITE}`
const listUrl = `${BASE}/ads/`
const adUrl = (k: number): string => `${BASE}/ad/${k}/`

/** A list whose rows only show a preview on click: each has an address, clicking changes nothing. */
function site(hrefs: Array<string | undefined>): FakePageScript[] {
  const items: FakeElement[] = hrefs.map((href, index) => ({
    locators: ['css=li a', `nth=${index + 1}|css=li a`],
    text: `ad ${index + 1}`,
    ...(href !== undefined ? { href } : {}),
  }))
  const ads: FakePageScript[] = hrefs.flatMap((href, index) => (href === adUrl(index + 1) ? [{ urlPrefix: href, elements: [{ locators: ['css=h1'], text: `Ad ${index + 1}` }] }] : []))
  return [{ urlPrefix: listUrl, elements: items }, ...ads]
}

const addresses = (count: number): string[] => Array.from({ length: count }, (_, index) => adUrl(index + 1))

const open: WorkflowStep = { id: 'open', type: 'click', effect: 'read', open: 'address', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } }

const loopDoc = (): WorkflowDocument =>
  makeDoc(
    [
      { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
      { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 100, pause: { items: { unit: 'seconds', min: 0 } }, steps: ['open', 'row', 'back'] },
      open,
      { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' },
      { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
    ],
    { inputs: {} },
  )

/** One row of the list, no repeat. */
const singleDoc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument =>
  makeDoc(
    [
      { id: 'go', type: 'navigate', url: listUrl, expect: { elementPresent: 'css=li a' } },
      { ...open, target: { locators: ['css=li a'] } } as WorkflowStep,
    ],
    { inputs: {}, ...overrides },
  )

const rowsOf = (state: RunState): string[] => (state.collectPending ?? []).flatMap((c) => c.rows.map((r) => r['URL'] ?? ''))

async function run(doc: WorkflowDocument, adapter: FakePageAdapter, extra: Partial<MachineOptions> = {}, initial: RunState = makeState({ resolvedInputs: {} })): Promise<RunState> {
  const opts = { now: () => adapter.clock.now(), ...extra }
  let state = await startRun(doc, {}, initial, { ...opts, adapter, succeededKeys: new Set<string>() })
  for (let guard = 0; guard < 500; guard++) {
    if (isTerminal(state.status) || isWaiting(state.status) || state.progress?.retryAt !== undefined) return state
    if (state.pause !== undefined) adapter.clock.advance(state.pause.seconds * 1000)
    state = JSON.parse(JSON.stringify(await advance(state, doc, adapter, { type: 'step-completed' }, opts))) as RunState
  }
  throw new Error('run did not settle')
}

describe('opening an item by its own address', () => {
  test('each item\'s address is loaded, and the rows carry it as page_url', async () => {
    const { adapter } = makeAdapter(site(addresses(3)))
    const done = await run(loopDoc(), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual(addresses(3))
    expect(adapter.openedUrls.filter((url) => url.includes('/ad/'))).toEqual(addresses(3))
    expect(done.openingAddress).toBeUndefined()
  })

  test.each([
    ['no link', undefined],
    ['an e-mail link', 'mailto:someone@example.com'],
    ['a script link', 'javascript:void(0)'],
  ])('%s fails the step', async (_name, href) => {
    const { adapter } = makeAdapter(site([href]))
    const state = await run(singleDoc(), adapter, { diagnostic: true })
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure).toMatchObject({ code: 'LOCATOR_MISS', stepId: 'open' })
    expect(state.failure?.message).toContain('no link address')
    expect(adapter.openedUrls).toEqual([listUrl])
  })

  test('outside a repeat, an address off the sites loads nothing and the run fails', async () => {
    const { adapter } = makeAdapter(site(['https://elsewhere.example.org/job/7?ref=secret']))
    const state = await run(singleDoc(), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure).toMatchObject({ code: 'OFF_SITE', stepId: 'open' })
    expect(state.failure?.message).toContain('elsewhere.example.org')
    expect(state.failure?.message).not.toContain('secret')
    expect(adapter.openedUrls).toEqual([listUrl])
  })

  test('in a repeat, an address off the sites fails that item only', async () => {
    const { adapter } = makeAdapter(site([adUrl(1), 'https://elsewhere.example.org/job/2', adUrl(3)]))
    const done = await run(loopDoc(), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(3)])
    expect(done.progress?.leftOut).toHaveLength(1)
    expect(adapter.openedUrls.some((url) => url.includes('elsewhere'))).toBe(false)
  })

  test('five addresses off the sites in a row stop the job, without calling the site changed', async () => {
    const { adapter } = makeAdapter(site(Array.from({ length: 6 }, (_, index) => `https://elsewhere.example.org/job/${index}`)))
    const state = await run(loopDoc(), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe('ITEMS_FAILING')
    expect(state.failure?.message).toContain('outside the declared sites')
  })

  test('a redirect that lands off the sites is not read', async () => {
    const pages = site(addresses(1))
    ;(pages[1] as FakePageScript).redirectsTo = 'https://elsewhere.example.org/landing'
    const { adapter } = makeAdapter(pages)
    const state = await run(singleDoc(), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe('OFF_SITE')
    expect(state.failure?.message).toContain('led to')
  })

  /** Opening `from` ends on a page of another site, which the real adapter cannot read. */
  function redirecting(adapter: FakePageAdapter, from: string, to: string | undefined): void {
    const openPage = adapter.openPage.bind(adapter)
    adapter.openPage = async (url, options) => {
      if (url === from) throw Object.assign(new Error('page-ready got no reply'), { name: PAGE_NOT_READABLE, url: to })
      return openPage(url, options)
    }
  }

  test.each([
    ['whose address the extension may not see', undefined],
    ['on another site', 'https://elsewhere.example.org/apply'],
  ])('a redirect to a page %s skips that item only', async (_name, to) => {
    const { adapter } = makeAdapter(site(addresses(3)))
    redirecting(adapter, adUrl(2), to)
    const done = await run(loopDoc(), adapter)
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(3)])
    expect(done.progress?.leftOut.map((item) => item.reason)).toEqual([expect.stringContaining('led to')])
  })

  test('a test run skips such an item and does not fail', async () => {
    const { adapter } = makeAdapter(site(addresses(3)))
    redirecting(adapter, adUrl(3), undefined)
    const done = await run(loopDoc(), adapter, {}, makeState({ resolvedInputs: {}, eachLimit: 3 }))
    expect(done.status).toBe('succeeded')
    expect(rowsOf(done)).toEqual([adUrl(1), adUrl(2)])
    expect(done.log.filter((entry) => entry.status === 'failed')).toEqual([])
    expect(done.log.some((entry) => entry.warnings?.some((warning) => warning.includes('skipped')))).toBe(true)
  })

  test('an unreadable page on an allowed site is still a page that did not load', async () => {
    const { adapter } = makeAdapter(site(addresses(1)))
    redirecting(adapter, adUrl(1), adUrl(1))
    const state = await run(singleDoc(), adapter, { diagnostic: true })
    expect(state.failure?.code).toBe('BROKEN_PAGE')
  })

  test('an item page without the expected result is waited for, as after navigate', async () => {
    const pages = site(addresses(2))
    ;(pages[1] as FakePageScript).elements = []
    const { adapter } = makeAdapter(pages)
    const state = await run(loopDoc(), adapter)
    expect(state.status).toBe('running')
    expect(state.progress?.retryAt).toBeDefined()
    expect(state.progress?.aside).toEqual([])
  })

  test('a retry loads the same address again instead of looking for the list on the item page', async () => {
    const pages = site(addresses(1))
    ;(pages[1] as FakePageScript).elements = []
    const { adapter } = makeAdapter(pages)
    const state = await run(singleDoc({ onFailure: { retry: 2, then: 'stop' } }), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe('EXPECT_MISMATCH')
    expect(adapter.openedUrls).toEqual([listUrl, adUrl(1), adUrl(1), adUrl(1)])
  })

  test('a captcha pauses; the resumed step loads the address again', async () => {
    const pages = site(addresses(1))
    ;(pages[1] as FakePageScript).captcha = true
    const { adapter } = makeAdapter(pages)
    const doc = singleDoc()
    const waiting = await run(doc, adapter)
    expect(waiting.status).toBe('ask-human')
    expect(waiting.openingAddress).toEqual({ stepId: 'open', url: adUrl(1) })
    ;(pages[1] as FakePageScript).captcha = false
    const done = await advance(JSON.parse(JSON.stringify(waiting)) as RunState, doc, adapter, { type: 'resume' }, { now: () => adapter.clock.now() })
    expect(done.status).toBe('succeeded')
    expect(done.openingAddress).toBeUndefined()
  })
})
