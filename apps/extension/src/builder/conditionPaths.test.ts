import { describe, expect, test } from 'vitest'
import { FakeClock, FakePageAdapter, advance, isTerminal, createRunState, startRun, type FakePageScript, type RunState } from '@bwa/interpreter'
import { validateWorkflow, type RecordingStep, type WorkflowDocument } from '@bwa/workflow-schema'
import { createDraftFromRecording } from '../recorder/draft'
import { sessionRecordingFrom, stepFromRanStep, type ConfirmedStepInput } from './log'
import { withRepeats } from './repeat'
import { withChosenTexts } from './fieldLook'
import type { Condition } from './condition'

const PAGE = 'https://shop.example/ads'

function step(input: Partial<ConfirmedStepInput> & { step: number; kind: string }): RecordingStep {
  return stepFromRanStep({ locators: [], entry: null, url: PAGE, dataSent: false, ...input }) as RecordingStep
}
const loc = (locator: string) => [{ locator, matches: 1 }]

async function draft(log: RecordingStep[]): Promise<WorkflowDocument> {
  const recording = sessionRecordingFrom({ workflowId: 'wf_1', name: 'Ads', origin: 'shop.example', startedAt: '', startUrl: PAGE, log, declaredInputs: {}, capturedAt: '2026-12-16T00:00:00.000Z' })
  const made = await createDraftFromRecording(recording, async () => ({}))
  if (!made.ok) throw new Error(made.errors.join(' '))
  const doc = withRepeats(made.doc, recording.steps)
  const validation = validateWorkflow(doc)
  if (!validation.ok) throw new Error(JSON.stringify(validation.errors))
  return doc
}

async function run(doc: WorkflowDocument, pages: FakePageScript[]): Promise<RunState> {
  const clock = new FakeClock('2026-03-01T06:00:01.000Z')
  const adapter = new FakePageAdapter({ clock, pages })
  const now = () => clock.now()
  let state: RunState = createRunState({
    runId: 'run-1', workflowId: 'wf_1', trigger: 'scheduled', startedAtDueRef: '2026-03-01T06:00:00.000Z',
    occurrence: { id: 'wf_1@x', dueTimeIso: '2026-03-01T06:00:00.000Z' }, resolvedInputs: {},
  })
  state = await startRun(doc, {}, state, { adapter, now, succeededKeys: new Set<string>() })
  for (let guard = 0; guard < 300 && !isTerminal(state.status); guard++) state = await advance(state, doc, adapter, { type: 'step-completed' }, { now })
  return state
}
const pageWith = (price: string): FakePageScript[] => [
  { urlPrefix: PAGE, elements: [{ locators: ['css=.price'], text: price }, { locators: ['css=.town'], text: 'Tartu' }, { locators: ['css=.a'], text: 'cheap one' }, { locators: ['css=.b'], text: 'dear one' }, { locators: ['css=.c'], text: 'common' }] },
]

const condition: Condition = {
  join: 'all',
  otherwise: 'path',
  comparisons: [
    { read: 's1', is: 'less', value: '1500', as: 'number', decimal: ',' },
    { read: 's2', is: 'equals', value: 'Tartu' },
  ],
}
const price = step({ step: 1, kind: 'extract', extractName: 'price', locators: loc('css=.price'), condition })
const town = step({ step: 2, kind: 'extract', extractName: 'town', locators: loc('css=.town'), conditionOf: 's1' })
const yes = step({ step: 3, kind: 'extract', extractName: 'yes', locators: loc('css=.a'), path: { condition: 's1', side: 'then' } })
const no = step({ step: 4, kind: 'extract', extractName: 'no', locators: loc('css=.b'), path: { condition: 's1', side: 'else' } })
const common = step({ step: 5, kind: 'extract', extractName: 'common', locators: loc('css=.c') })

describe('conditions with paths outside a repeat (tasks 3.3 and 3.6)', () => {
  test('the document has one branch with both comparisons, both blocks and a common step, and validates', async () => {
    const doc = await draft([price, town, yes, no, common])
    const branch = doc.steps.find((candidate) => candidate.type === 'branch')
    expect(branch).toMatchObject({
      id: 'check_s1', left: '{{price}}', op: '<', right: '1500', as: 'number', decimal: ',',
      all: [{ left: '{{town}}', op: '==', right: 'Tartu', ignoreCase: true }],
      thenStep: 's3', elseStep: 's4', paths: { then: ['s3'], else: ['s4'] },
    })
    expect(doc.steps.map((candidate) => candidate.id)).toEqual(['open-start-page', 's1', 's2', 'check_s1', 's3', 's4', 's5'])
  })

  test('runs the yes path and the common step', async () => {
    const state = await run(await draft([price, town, yes, no, common]), pageWith('1 299,00 €'))
    expect(state.status).toBe('succeeded')
    expect(Object.keys(state.vars)).toEqual(expect.arrayContaining(['yes', 'common']))
    expect(state.vars.no).toBeUndefined()
  })

  test('runs the otherwise path and the common step', async () => {
    const state = await run(await draft([price, town, yes, no, common]), pageWith('2 100,00 €'))
    expect(state.status).toBe('succeeded')
    expect(state.vars.no).toBe('dear one')
    expect(state.vars.yes).toBeUndefined()
    expect(state.vars.common).toBe('common')
  })

  test('an empty otherwise goes straight on', async () => {
    const doc = await draft([price, town, yes, common])
    expect(doc.steps.find((candidate) => candidate.type === 'branch')).toMatchObject({ thenStep: 's3', paths: { then: ['s3'] } })
    const state = await run(doc, pageWith('2 100,00 €'))
    expect(state.status).toBe('succeeded')
    expect(state.vars.yes).toBeUndefined()
    expect(state.vars.common).toBe('common')
  })

  test('"go on only if" outside a repeat: the steps behind it are its first path and the other way ends the run', async () => {
    const only: Condition = { ...condition, otherwise: 'skip' }
    const gate = step({ step: 1, kind: 'extract', extractName: 'price', locators: loc('css=.price'), condition: only })
    const second = step({ step: 2, kind: 'extract', extractName: 'town', locators: loc('css=.town'), conditionOf: 's1' })
    const doc = await draft([gate, second, step({ step: 3, kind: 'extract', extractName: 'yes', locators: loc('css=.a') })])
    const held = await run(doc, pageWith('1 299,00 €'))
    expect(held.status).toBe('succeeded')
    expect(held.vars.yes).toBe('cheap one')
    const left = await run(doc, pageWith('2 100,00 €'))
    expect(left.status).toBe('succeeded')
    expect(left.vars.yes).toBeUndefined()
  })
})

describe('conditions with paths inside a repeat (task 3.6)', () => {
  const ITEM = 'https://shop.example/ads/1'
  const each = { locator: 'css=ul > li > a', count: 5 }
  const open = step({ step: 1, kind: 'click', url: PAGE, each, locators: loc('role=link[name=Ad]') })
  const cond = { ...condition, comparisons: [{ read: 's2', is: 'less' as const, value: '1500', as: 'number' as const }], otherwise: 'path' as const }
  const priceRead = step({ step: 2, kind: 'extract', url: ITEM, extractName: 'price', locators: loc('css=.price'), condition: cond })
  const yesRead = step({ step: 3, kind: 'extract', url: ITEM, extractName: 'yes', locators: loc('css=.a'), path: { condition: 's2', side: 'then' } })
  const noRead = step({ step: 4, kind: 'extract', url: ITEM, extractName: 'no', locators: loc('css=.b'), path: { condition: 's2', side: 'else' } })
  const goBack = step({ step: 5, kind: 'navigate', url: ITEM, navigateUrl: PAGE, endsEach: true })

  test('the paths stand inside the loop body, the way back is common, and the document validates', async () => {
    const doc = await draft([open, priceRead, yesRead, noRead, goBack])
    const loop = doc.steps.find((candidate) => candidate.type === 'loop')
    expect(loop).toMatchObject({ steps: ['s1', 's2', 'check_s2', 's3', 's4', 'rows_s1', 's5'] })
    expect(doc.steps.find((candidate) => candidate.id === 'check_s2')).toMatchObject({ thenStep: 's3', elseStep: 's4', paths: { then: ['s3'], else: ['s4'] } })
  })
})

describe('a field under captions of two languages (add-ai-led-building 9.4)', () => {
  const read = withChosenTexts(step({ step: 1, kind: 'extract', extractName: 'job_type', locators: loc('beside=Töö tüüp') }), ['Töö tüüp', 'Job type'], ['täistööaeg', 'Full-time'])
  const each = { locator: 'css=li a', count: 2 }
  const open = step({ step: 1, kind: 'click', locators: loc('css=li a'), each })
  const log = [
    open,
    { ...read, id: 's2', capture: { ...read.capture, condition: { ...(read.capture.condition as Condition), comparisons: (read.capture.condition as Condition).comparisons.map((entry) => ({ ...entry, read: 's2' })) } } } as RecordingStep,
    step({ step: 3, kind: 'extract', extractName: 'title', locators: loc('css=h1') }),
    step({ step: 4, kind: 'navigate', navigateUrl: PAGE, endsEach: true }),
  ]

  test('the workflow validates, tries both captions, and goes on with either text', async () => {
    const doc = await draft(log)
    const steps = JSON.stringify(doc.steps)
    expect(steps).toContain('"locators":["beside=Töö tüüp","beside=Job type"]')
    // Opening an item must not wait for one caption: the other language would fail the run.
    expect(doc.steps.find((entry) => entry.type === 'click')).toMatchObject({ expect: { elementPresent: 'css=body' } })
    expect(doc.steps.find((entry) => entry.type === 'extract' && entry.set === 'job_type')).toMatchObject({ optional: true, expect: { timeoutMs: 5000 } })
    expect(steps).toContain('"right":"täistööaeg"')
    expect(steps).toContain('"any":[{"left":"{{job_type}}","op":"==","right":"Full-time","ignoreCase":true}]')
  })
})
