import { describe, expect, test } from 'vitest'
import { FakeClock, FakePageAdapter, advance, isTerminal, createRunState, startRun, type FakePageScript, type RunState } from '@bwa/interpreter'
import { validateWorkflow, type RecordingStep, type WorkflowStep } from '@bwa/workflow-schema'
import { createDraftFromRecording } from '../recorder/draft'
import { rowLogStep, sessionRecordingFrom, stepFromRanStep, type ConfirmedStepInput } from './log'
import { canBeTried, closedRepeatAtEnd, logStepIdOf, onlyOpensItems, openRepeat, renameSteps, repeatsOf, withItemStep, withRepeats } from './repeat'

const LIST = 'https://shop.example/items'
const ITEM = 'https://shop.example/items/17'
const EACH = { locator: 'css=ul > li > a', count: 24 }

function step(input: Partial<ConfirmedStepInput> & { step: number; kind: string }): RecordingStep {
  return stepFromRanStep({ locators: [], entry: null, url: ITEM, dataSent: false, ...input }) as RecordingStep
}

const open = step({
  step: 1,
  kind: 'click',
  url: LIST,
  each: EACH,
  locators: [{ locator: 'role=link[name=Oak table]', matches: 1 }],
  entry: { id: 'e1', role: 'link', name: 'Oak table', nearby: '' },
})
const read = step({
  step: 2,
  kind: 'extract',
  extractName: 'price',
  locators: [{ locator: 'role=heading[name=120 EUR]', matches: 1 }, { locator: 'css=main > h2', matches: 1 }],
})
const download = step({
  step: 3,
  kind: 'download',
  locators: [{ locator: 'role=link[name=Download]', matches: 1 }, { locator: 'attr:href=/f/17.pdf', matches: 1 }, { locator: 'css=main > a', matches: 1 }],
})
const back = step({ step: 4, kind: 'navigate', url: LIST, navigateUrl: LIST, endsEach: true })

async function draft(log: RecordingStep[]) {
  const recording = sessionRecordingFrom({
    workflowId: 'wf_1', name: 'Shop: items', origin: 'shop.example', startedAt: '', startUrl: LIST, log, declaredInputs: {}, capturedAt: '2026-12-15T00:00:00.000Z',
  })
  const made = await createDraftFromRecording(recording, async () => ({}))
  if (!made.ok) throw new Error(made.errors.join(' '))
  const doc = withRepeats(made.doc, recording.steps)
  const validation = validateWorkflow(doc)
  if (!validation.ok) throw new Error(JSON.stringify(validation.errors))
  return doc
}
const byId = (steps: WorkflowStep[], id: string) => steps.find((candidate) => candidate.id === id) as WorkflowStep & { target: { locators: string[] }; expect: unknown }

describe('withRepeats', () => {
  test('repeats the steps of one item for the whole list, and keeps what is read as rows', async () => {
    const { steps } = await draft([open, read, download, back])
    expect(steps.map((s) => s.id)).toEqual(['open-start-page', 'repeat_s1', 's1', 's2', 's3', 'rows_s1', 's4'])
    expect(byId(steps, 'repeat_s1')).toMatchObject({ each: [EACH.locator], steps: ['s1', 's2', 's3', 'rows_s1', 's4'] })
    expect(byId(steps, 's1').target.locators).toEqual(['nth={{repeat_s1_item}}|css=ul > li > a'])
    // What names this one item is gone; the rest holds for the others too.
    expect(byId(steps, 's2').target.locators).toEqual(['css=main > h2'])
    expect(byId(steps, 's3').target.locators).toEqual(['role=link[name=Download]', 'css=main > a'])
    expect(byId(steps, 'rows_s1')).toMatchObject({ values: { price: '{{price}}' }, saveAs: 'Shop items.csv' })
    expect(byId(steps, 'open-start-page').expect).toMatchObject({ elementPresent: EACH.locator })
    expect(byId(steps, 's4').expect).toMatchObject({ elementPresent: EACH.locator })
  })

  test('an item page is never waited for by a block a rule reads, which other items may not have', async () => {
    const value = (n: number, locator: string, extra: Partial<ConfirmedStepInput> = {}) =>
      step({ step: n, kind: 'extract', extractName: `v${n}`, locators: [{ locator, matches: 1 }], ...extra })
    const rule = value(2, 'css=aside > ul > li:nth-of-type(6)', { condition: { join: 'all', otherwise: 'skip', comparisons: [{ read: 's2', is: 'contains', value: 'React' }] } })
    for (const opener of [open, step({ ...{ step: 1, kind: 'click' }, url: LIST, each: EACH, openAddress: true, locators: [{ locator: 'css=ul > li > a', matches: 24 }] })]) {
      const withLater = await draft([opener, rule, value(3, 'css=h1'), step({ step: 4, kind: 'navigate', url: LIST, navigateUrl: LIST, endsEach: true })])
      expect(byId(withLater.steps, 's1').expect).toMatchObject({ elementPresent: 'css=h1' })
    }
    const byAddress = step({ step: 1, kind: 'click', url: LIST, each: EACH, openAddress: true, locators: [{ locator: 'css=ul > li > a', matches: 24 }] })
    const only = await draft([byAddress, rule, step({ step: 3, kind: 'navigate', url: LIST, navigateUrl: LIST, endsEach: true })])
    expect(byId(only.steps, 's1')).toMatchObject({ open: 'address', expect: { elementPresent: 'css=body' } })
  })

  test('goes back by itself when the session ended on the item page', async () => {
    const { steps } = await draft([open, download])
    expect(steps.map((s) => s.id)).toEqual(['open-start-page', 'repeat_s1', 's1', 's3', 'back_s1'])
    expect(byId(steps, 'back_s1')).toMatchObject({ type: 'navigate', url: LIST })
  })

  test('a download in every row needs no way back', async () => {
    const { steps } = await draft([step({ step: 1, kind: 'download', url: LIST, each: EACH, locators: [{ locator: 'css=ul > li:nth-of-type(2) > a', matches: 1 }] })])
    expect(byId(steps, 'repeat_s1')).toMatchObject({ steps: ['s1'] })
  })
})

test('openRepeat follows the log; made steps lead back to the step they came from', () => {
  expect(openRepeat([open, read])).toEqual({ firstId: 's1', steps: [open, read], closed: false, listUrl: LIST, each: EACH, inItem: false, depth: 0 })
  expect(openRepeat([open, read, back])).toBeNull()
  expect(['repeat_s1', 'back_s1', 'rows_s1', 's2'].map(logStepIdOf)).toEqual(['s1', 's1', 's1', 's2'])
})

test('a repeat that only opens its items does nothing yet; one with a read can be tried', () => {
  const [opened] = repeatsOf([open])
  const [reading] = repeatsOf([open, read, back])
  expect(opened !== undefined && onlyOpensItems(opened)).toBe(true)
  expect(reading !== undefined && onlyOpensItems(reading)).toBe(false)
  expect(reading !== undefined && canBeTried(reading)).toBe(true)
})

test('renameSteps keeps the loop and its current item together', async () => {
  const { steps } = await draft([open, download, back])
  const renamed = renameSteps(steps, new Map([['repeat_s1', 'u1'], ['s1', 'u2']]))
  expect(byId(renamed, 'u1')).toMatchObject({ steps: ['u2', 's3', 's4'] })
  expect(byId(renamed, 'u2').target.locators).toEqual(['nth={{u1_item}}|css=ul > li > a'])
})

describe('conditions, rows and result pages', () => {
  const caption = step({ step: 2, kind: 'extract', extractName: 'cond_1', locators: [{ locator: 'beside=Töö tüüp', matches: 1 }], condition: { is: 'contains', text: 'osaline' } })
  const title = step({ step: 3, kind: 'extract', extractName: 'title', locators: [{ locator: 'css=main > h1', matches: 1 }] })
  const row = rowLogStep({ step: 4, url: ITEM, columns: [{ name: 'URL', from: 'page_url' }, { name: 'Title', from: 'title' }], file: 'ads.csv', inRepeat: true })
  const goBack = step({ step: 5, kind: 'navigate', url: LIST, navigateUrl: LIST, endsEach: true })

  test('a condition becomes an optional read and a branch that skips the other items', async () => {
    const { steps } = await draft([open, caption, title, row, goBack])
    expect(byId(steps, 's2')).toMatchObject({ type: 'extract', set: 'cond_1', optional: true, target: { locators: ['beside=Töö tüüp'] } })
    expect(byId(steps, 'check_s2')).toMatchObject({ type: 'branch', left: '{{cond_1}}', op: 'contains', right: 'osaline', ignoreCase: true, thenStep: 's3', elseStep: 's5' })
    expect(byId(steps, 'repeat_s1')).toMatchObject({ steps: ['s1', 's2', 'check_s2', 's3', 's4', 's5'] })
  })

  test('"does not contain" swaps the two ways', async () => {
    const other = step({ step: 2, kind: 'extract', extractName: 'cond_1', locators: [{ locator: 'beside=Töö tüüp', matches: 1 }], condition: { is: 'not_contains', text: 'osaline' } })
    const { steps } = await draft([open, other, title, row, goBack])
    expect(byId(steps, 'check_s2')).toMatchObject({ op: 'not_contains', thenStep: 's3', elseStep: 's5' })
  })

  test('a row of its own replaces the automatic one, keyed by the page address', async () => {
    const { steps } = await draft([open, caption, title, row, goBack])
    expect(steps.some((candidate) => candidate.id === 'rows_s1')).toBe(false)
    expect(byId(steps, 's4')).toMatchObject({ type: 'collect', values: { URL: '{{page_url}}', Title: '{{title}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' })
  })

  test('result pages go on in the loop and the way back returns to the page it is on', async () => {
    const pages = step({ step: 6, kind: 'click', url: LIST, locators: [{ locator: 'css=ul.pager', matches: 1 }] })
    pages.capture.pages = { by: 'number', count: 12 }
    const { steps } = await draft([open, caption, title, row, goBack, pages])
    expect(steps.some((candidate) => candidate.id === 's6')).toBe(false)
    expect(byId(steps, 'repeat_s1')).toMatchObject({ pages: { by: 'number', target: ['css=ul.pager'], max: 10_000 } })
    expect(byId(steps, 's5')).toMatchObject({ type: 'navigate', url: '{{repeat_s1_page_url}}' })
  })

  test('the document runs on the fake adapter and saves the rows of the matching items only', async () => {
    const list = 'https://shop.example/items'
    const ad = (n: number): string => `https://shop.example/items/${n}`
    const pages: FakePageScript[] = [
      {
        urlPrefix: `${list}`,
        elements: [1, 2].map((n) => ({ locators: ['css=ul > li > a', `nth=${n}|css=ul > li > a`], text: `ad ${n}`, onEvent: { goto: ad(n), switchPage: true } })),
      },
      ...[ 'Osaline', 'Täistööaeg' ].map((kind, index): FakePageScript => ({
        urlPrefix: ad(index + 1),
        elements: [{ locators: ['beside=Töö tüüp'], text: kind }, { locators: ['css=main > h1'], text: `Title ${index + 1}` }],
      })),
    ]
    const { steps } = await draft([open, caption, title, row, goBack])
    const doc = { id: 'wf_1', schema: '1.0' as const, version: 1, name: 'Shop: items', kind: 'fetch' as const, permissions: { domains: ['shop.example'], writes: false as const }, inputs: {}, steps }
    const clock = new FakeClock('2026-03-01T06:00:01.000Z')
    const adapter = new FakePageAdapter({ clock, pages })
    const now = () => clock.now()
    let state: RunState = createRunState({
      runId: 'run-1', workflowId: 'wf_1', trigger: 'scheduled', startedAtDueRef: '2026-03-01T06:00:00.000Z',
      occurrence: { id: 'wf_1@x', dueTimeIso: '2026-03-01T06:00:00.000Z' }, resolvedInputs: {},
    })
    state = await startRun(doc, {}, state, { adapter, now, succeededKeys: new Set<string>() })
    for (let guard = 0; guard < 500 && !isTerminal(state.status); guard++) {
      state = await advance(state, doc, adapter, { type: 'step-completed' }, { now })
    }
    expect(state.status).toBe('succeeded')
    const saved = (state.collectPending ?? []).flatMap((entry) => entry.rows)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ URL: ad(1), Title: 'Title 1' })
  })
})

describe('withItemStep — a workflow that does not end with a download can be approved', () => {
  const base = { id: 'w', schema: '1.0', version: 1, name: 'W', kind: 'fetch', permissions: { domains: ['shop.example'], writes: false }, inputs: {} } as const
  const doc = (steps: unknown[], cases?: unknown) => ({ ...base, steps, ...(cases !== undefined ? { cases } : {}) }) as unknown as import('@bwa/workflow-schema').WorkflowDocument
  const nav = { id: 'open', type: 'navigate', url: LIST }
  const read = (id: string) => ({ id, type: 'extract', target: { locators: ['css=h1'] }, set: id })

  test('names the last read when there is no download', () => {
    expect(withItemStep(doc([nav, read('a'), read('b')])).cases?.item).toBe('b')
  })
  test('prefers the last download, then a click', () => {
    const download = { id: 'd', type: 'download', target: { locators: ['css=a'] }, saveAs: 'f.pdf' }
    expect(withItemStep(doc([nav, download, read('a')])).cases?.item).toBe('d')
    expect(withItemStep(doc([nav, { id: 'c', type: 'click', target: { locators: ['css=a'] } }])).cases?.item).toBe('c')
  })
  test('keeps a valid item, replaces a missing one, leaves a document with nothing to name', () => {
    expect(withItemStep(doc([nav, read('a'), read('b')], { item: 'a' })).cases?.item).toBe('a')
    expect(withItemStep(doc([nav, read('a')], { item: 'gone' })).cases?.item).toBe('a')
    expect(withItemStep(doc([nav])).cases).toBeUndefined()
  })
})

describe('withRepeats — reading inside the rows of the list the page shows (add-point-first-building 6.5)', () => {
  const ROWS = { locator: 'css=ul.products > li', count: 20 }
  const title = step({
    step: 1,
    kind: 'extract',
    extractName: 'title',
    url: LIST,
    each: ROWS,
    inItem: true,
    locators: [{ locator: 'css=h3', matches: 1 }],
  })
  const price = step({ step: 2, kind: 'extract', extractName: 'price', url: LIST, inItem: true, locators: [{ locator: 'css=.price', matches: 1 }] })
  const end = step({ step: 3, kind: 'wait_for', url: LIST, endsEach: true, inItem: true, locators: [{ locator: 'css=body', matches: 1 }] })

  test('the loop reads inside each row, nothing is opened, and the list is checked at the end', async () => {
    const { steps } = await draft([title, price, end])
    expect(steps.map((s) => s.id)).toEqual(['open-start-page', 'repeat_s1', 's1', 's2', 'rows_s1', 's3'])
    expect(byId(steps, 'repeat_s1')).toMatchObject({ each: [ROWS.locator], steps: ['s1', 's2', 'rows_s1', 's3'] })
    expect(byId(steps, 's1').target).toEqual({ locators: ['css=h3'], item: 'repeat_s1' })
    expect(byId(steps, 's2').target).toEqual({ locators: ['css=.price'], item: 'repeat_s1' })
    expect(byId(steps, 's3')).toMatchObject({ type: 'wait_for', expect: { elementPresent: ROWS.locator } })
    expect(steps.some((s) => s.type === 'click' || (s.type === 'navigate' && s.id !== 'open-start-page'))).toBe(false)
  })

  test('a repeat left open on the list gets the same end, without loading the page again', async () => {
    const { steps } = await draft([title, price])
    expect(steps.map((s) => s.id)).toEqual(['open-start-page', 'repeat_s1', 's1', 's2', 'rows_s1', 'back_s1'])
    expect(byId(steps, 'back_s1')).toMatchObject({ type: 'wait_for', expect: { elementPresent: ROWS.locator } })
  })

  test('twenty products, three without a price: twenty rows, the empty prices empty and in the right rows', async () => {
    const { steps } = await draft([title, price, end])
    const missing = new Set([4, 9, 15])
    const elements = Array.from({ length: 20 }, (_, index) => index + 1).flatMap((n) => [
      { id: `card${n}`, locators: [ROWS.locator], text: `P${n}` },
      { inside: `card${n}`, locators: ['css=h3'], text: `P${n}` },
      ...(missing.has(n) ? [] : [{ inside: `card${n}`, locators: ['css=.price'], text: String(n * 10) }]),
    ])
    const doc = { id: 'wf_1', schema: '1.0' as const, version: 1, name: 'Shop: items', kind: 'fetch' as const, permissions: { domains: ['shop.example'], writes: false as const }, inputs: {}, steps }
    const clock = new FakeClock('2026-03-01T06:00:01.000Z')
    const adapter = new FakePageAdapter({ clock, pages: [{ urlPrefix: LIST, elements }] })
    const now = () => clock.now()
    let state: RunState = createRunState({
      runId: 'run-1', workflowId: 'wf_1', trigger: 'scheduled', startedAtDueRef: '2026-03-01T06:00:00.000Z',
      occurrence: { id: 'wf_1@x', dueTimeIso: '2026-03-01T06:00:00.000Z' }, resolvedInputs: {},
    })
    state = await startRun(doc, {}, state, { adapter, now, succeededKeys: new Set<string>() })
    for (let guard = 0; guard < 2000 && !isTerminal(state.status); guard++) {
      state = await advance(state, doc, adapter, { type: 'step-completed' }, { now })
    }
    expect(state.failure).toBeUndefined()
    expect(state.status).toBe('succeeded')
    const saved = (state.collectPending ?? []).flatMap((entry) => entry.rows)
    expect(saved).toHaveLength(20)
    expect(saved.map((row) => row['price'])).toEqual(Array.from({ length: 20 }, (_, index) => (missing.has(index + 1) ? '' : String((index + 1) * 10))))
    expect(saved.map((row) => row['title'])).toEqual(Array.from({ length: 20 }, (_, index) => `P${index + 1}`))
    expect(adapter.openedUrls.filter((url) => url.startsWith(LIST))).toHaveLength(1)
  })
})

test('renameSteps renames the jumps and paths of a condition', () => {
  const steps = [
    { id: 'c', type: 'branch', left: 'a', op: '==', right: 'a', thenStep: 't', elseStep: 'e', paths: { then: ['t'], else: ['e'] } },
    { id: 't', type: 'navigate', url: 'https://x.example', expect: {} },
    { id: 'e', type: 'navigate', url: 'https://x.example', expect: {} },
  ] as unknown as Parameters<typeof renameSteps>[0]
  const [branch] = renameSteps(steps, new Map([['t', 'a1'], ['e', 'b1']]))
  expect(branch).toMatchObject({ thenStep: 'a1', elseStep: 'b1', paths: { then: ['a1'], else: ['b1'] } })
})

describe('repeats inside repeats (add-nested-repeats-pauses-and-live-rows 7.1)', () => {
  const AD = 'https://shop.example/items/17'
  const FILES = { locator: 'css=ul.files > li > a', count: 3 }
  const openAd = step({ step: 1, kind: 'click', url: LIST, each: EACH, locators: [{ locator: 'role=link[name=Oak table]', matches: 1 }], entry: { id: 'e1', role: 'link', name: 'Oak table', nearby: '' } })
  const title = step({ step: 2, kind: 'extract', extractName: 'title', locators: [{ locator: 'css=main > h1', matches: 1 }] })
  const openFile = step({ step: 3, kind: 'click', url: AD, each: FILES, locators: [{ locator: 'role=link[name=plan.pdf]', matches: 1 }], entry: { id: 'e2', role: 'link', name: 'plan.pdf', nearby: '' } })
  const fileName = step({ step: 4, kind: 'extract', extractName: 'file', url: 'https://shop.example/f/1', locators: [{ locator: 'css=h2', matches: 1 }] })
  const backFile = step({ step: 5, kind: 'navigate', url: AD, navigateUrl: AD, endsEach: true })
  const backAd = step({ step: 6, kind: 'navigate', url: LIST, navigateUrl: LIST, endsEach: true })
  const nested = [openAd, title, openFile, fileName, backFile, backAd]

  test('the log holds an inner repeat inside the outer one, and the stack shows what is open', () => {
    expect(repeatsOf(nested).map((r) => [r.firstId, r.depth, r.closed])).toEqual([['s1', 0, true], ['s3', 1, true]])
    expect(openRepeat(nested.slice(0, 4))?.firstId).toBe('s3')
    expect(openRepeat([...nested.slice(0, 5)])?.firstId).toBe('s1')
    expect(openRepeat(nested)).toBeNull()
  })

  test('makes an inner loop inside the outer one, with the inner way back on the inner list\'s page', async () => {
    const { steps } = await draft(nested)
    const outer = byId(steps, 'repeat_s1') as unknown as { steps: string[] }
    const inner = byId(steps, 'repeat_s3') as unknown as { steps: string[]; each: string[] }
    expect(inner.each).toEqual([FILES.locator])
    expect(inner.steps.at(-1)).toBe('s5')
    expect(outer.steps.indexOf('repeat_s3')).toBeGreaterThan(outer.steps.indexOf('s2'))
    expect(outer.steps.at(-1)).toBe('s6')
    expect(byId(steps, 's5')).toMatchObject({ type: 'navigate', url: '{{repeat_s3_page_url}}' })
    expect(byId(steps, 's3').target.locators).toEqual(['nth={{repeat_s3_item}}|css=ul.files > li > a'])
    expect(byId(steps, 's1').target.locators).toEqual(['nth={{repeat_s1_item}}|css=ul > li > a'])
  })

  test('the saved row sits in the inner repeat and holds what the outer one read', async () => {
    const { steps } = await draft(nested)
    const rows = steps.find((s) => s.type === 'collect') as unknown as { id: string; values: Record<string, string> }
    expect(rows.values).toEqual({ title: '{{title}}', file: '{{file}}' })
    expect((byId(steps, 'repeat_s3') as unknown as { steps: string[] }).steps).toContain(rows.id)
  })

  test('result pages after the inner repeat belong to the inner loop (7.2)', async () => {
    const pager = step({ step: 6, kind: 'click', url: AD, locators: [{ locator: 'role=link[name=Next]', matches: 1 }] })
    pager.capture.pages = { by: 'link', count: 3 }
    const log = [openAd, title, openFile, fileName, backFile, pager, { ...backAd, id: 's7' } as RecordingStep]
    expect(closedRepeatAtEnd(log.slice(0, 5))).toMatchObject({ each: FILES })
    const { steps } = await draft(log)
    expect((byId(steps, 'repeat_s3') as unknown as { pages?: unknown }).pages).toMatchObject({ by: 'link', target: ['role=link[name=Next]'] })
    expect((byId(steps, 'repeat_s1') as unknown as { pages?: unknown }).pages).toBeUndefined()
  })

  test('a fourth level is not started', () => {
    const level = (n: number, depth: number) => step({ step: n, kind: 'click', url: AD, each: { locator: `css=.l${depth}`, count: 2 }, locators: [{ locator: `css=.l${depth}`, matches: 1 }] })
    const log = [level(1, 1), level(2, 2), level(3, 3), level(4, 4)]
    expect(repeatsOf(log).map((r) => r.depth)).toEqual([0, 1, 2])
  })
})
