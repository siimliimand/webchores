/*
 * The session log's tests (task 3.4, design decision 6): the confirmed-step
 * entry shape (recorder capture format), the masked value handling
 * ({{vN}} verbatim; bare input names wrapped + marked), the recording shape
 * `createDraftFromRecording` accepts, and the rejected-step rule the
 * service enforces by construction.
 */

import { draftBlockers } from '../recorder/draft'
import { describe, expect, test } from 'vitest'
import { validateRecording } from '@bwa/workflow-schema'
import { declaresInput, goalLogStepOf, rowLogStep, logValueFor, sessionRecordingFrom, stepFromRanStep, needsLocators, withNextTargetExpects, isGuidedRecording, actingLocators } from './log'
import type { OutlineEntry } from '../content/outline'

const ENTRY: OutlineEntry = { id: 'e3', role: 'button', name: 'Search', nearby: 'Invoices | {{v1}}' }

describe('logValueFor (masked values only)', () => {
  test('a whole {{vN}} placeholder rides verbatim, unmarked (the mapping inlines at draft time)', () => {
    expect(logValueFor('{{v1}}')).toEqual({ value: '{{v1}}' })
  })
  test('a bare input name is wrapped and marked (the draft declares the typed input)', () => {
    expect(logValueFor('month_1')).toEqual({ value: '{{month_1}}', valueInput: 'month_1' })
  })
  test('an absent value contributes nothing', () => {
    expect(logValueFor(undefined)).toEqual({})
  })
})

describe('declaresInput', () => {
  test('only bare input names declare typed inputs', () => {
    expect(declaresInput('month_1')).toEqual({ name: 'month_1', type: 'text' })
    expect(declaresInput('{{v1}}')).toBeNull()
    expect(declaresInput(undefined)).toBeNull()
  })
})

describe('stepFromRanStep', () => {
  test('a confirmed click carries the recorder capture shape', () => {
    const step = stepFromRanStep({
      step: 2,
      kind: 'click',
      locators: [{ locator: 'role=button[name="Search"]', matches: 1 }, { locator: 'css=#go', matches: 1 }],
      entry: ENTRY,
      url: 'https://portal.supplier.example/invoices',
      dataSent: false,
    })
    expect(step).not.toBeNull()
    if (step === null) return
    expect(step.id).toBe('s2')
    if (step.type !== 'click') throw new Error(`expected a click, got ${step.type}`)
    expect(step.target.locators).toEqual(['role=button[name="Search"]', 'css=#go'])
    expect(step.capture.url).toBe('https://portal.supplier.example/invoices')
    expect(step.capture.a11y?.name).toBe('Search')
    expect(step.capture.a11y?.role).toBe('button')
    expect(step.capture.dataSent).toBe(false)
    expect(step.capture.locators[0]).toEqual({ locator: 'role=button[name="Search"]', matches: 1 })
  })

  test('a data-sent step with a show-only answer records both (the draft gate reads them)', () => {
    const step = stepFromRanStep({
      step: 1,
      kind: 'click',
      locators: [{ locator: 'css=a', matches: 1 }],
      entry: ENTRY,
      url: 'https://x.example/',
      dataSent: true,
      effectAnswer: 'show-only',
    })
    if (step === null || step.type !== 'click') throw new Error('expected a click step')
    expect(step.capture.dataSent).toBe(true)
    expect(step.capture.effectAnswer).toBe('show-only')
    expect(step.capture.effect).toBe('read')
  })

  test('a type step carries the masked placeholder and the input marking', () => {
    const step = stepFromRanStep({
      step: 3,
      kind: 'type',
      locators: [{ locator: 'css=input[type=search]', matches: 1 }],
      entry: ENTRY,
      url: 'https://x.example/',
      dataSent: false,
      value: 'month_1',
    })
    if (step === null || step.type !== 'type') throw new Error('expected a type step')
    expect(step.value).toBe('{{month_1}}')
    expect(step.capture.valueInput).toBe('month_1')
  })

  test('a navigate step uses the resolved address with the css=body stand-in', () => {
    const step = stepFromRanStep({
      step: 1,
      kind: 'navigate',
      locators: [{ locator: 'role=link[name="Reports"]', matches: 1 }],
      entry: ENTRY,
      url: 'https://x.example/reports',
      dataSent: false,
      navigateUrl: 'https://x.example/reports',
    })
    if (step === null || step.type !== 'navigate') throw new Error('expected a navigate step')
    expect(step.url).toBe('https://x.example/reports')
    expect(step.capture.locators).toEqual([{ locator: 'css=body', matches: 1 }])
  })

  test('an extract step carries the set name and never a value', () => {
    const step = stepFromRanStep({
      step: 4,
      kind: 'extract',
      locators: [{ locator: 'css=td.total', matches: 1 }],
      entry: ENTRY,
      url: 'https://x.example/',
      dataSent: false,
      extractName: 'total',
    })
    if (step === null || step.type !== 'extract') throw new Error('expected an extract step')
    expect(step.set).toBe('total')
    expect(JSON.stringify(step)).not.toContain('"value"')
  })

  test('a navigate without an address is honestly refused (null, never a broken step)', () => {
    expect(
      stepFromRanStep({
        step: 1,
        kind: 'navigate',
        locators: [],
        entry: null,
        url: 'https://x.example/',
        dataSent: false,
      }),
    ).toBeNull()
  })
})

describe('sessionRecordingFrom (the createDraftFromRecording input contract)', () => {
  test('shapes the log as a valid recording the validator accepts', () => {
    const click = stepFromRanStep({
      step: 1,
      kind: 'click',
      locators: [{ locator: 'css=a.primary', matches: 1 }],
      entry: ENTRY,
      url: 'https://portal.supplier.example/invoices',
      dataSent: false,
    })
    const type = stepFromRanStep({
      step: 2,
      kind: 'type',
      locators: [{ locator: 'css=input[type=search]', matches: 1 }],
      entry: ENTRY,
      url: 'https://portal.supplier.example/invoices',
      dataSent: false,
      value: 'month_1',
    })
    if (click === null || type === null) throw new Error('fixture steps must build')
    const recording = sessionRecordingFrom({
      workflowId: 'wf_builder',
      name: 'Fetch invoices',
      origin: 'portal.supplier.example',
      startedAt: '2026-12-11T08:00:00.000Z',
      log: [click, type],
      declaredInputs: { month_1: { type: 'text' } },
      capturedAt: '2026-12-11T08:05:00.000Z',
    })
    expect(recording.kind).toBe('recording')
    expect(recording.workflowId).toBe('wf_builder')
    expect(recording.domains).toEqual(['portal.supplier.example'])
    expect(recording.inputs).toEqual({ month_1: { type: 'text' } })
    const validation = validateRecording(recording)
    expect(validation.ok).toBe(true)
  })

  test('the draft path produces a validating document from the session log', async () => {
    const { createDraftFromRecording } = await import('../recorder/draft')
    const click = stepFromRanStep({
      step: 1,
      kind: 'click',
      locators: [{ locator: 'css=a.primary', matches: 1 }],
      entry: ENTRY,
      url: 'https://portal.supplier.example/invoices',
      dataSent: false,
    })
    if (click === null) throw new Error('fixture step must build')
    const recording = sessionRecordingFrom({
      workflowId: 'wf_builder',
      name: 'Fetch invoices',
      origin: 'portal.supplier.example',
      startedAt: '2026-12-11T08:00:00.000Z',
      log: [click],
      declaredInputs: {},
      capturedAt: '2026-12-11T08:05:00.000Z',
    })
    const result = await createDraftFromRecording(recording, async () => ({}))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.doc.kind).toBe('fetch')
    // Decision 3's honest synthesis: the click's expectation was true at
    // session time (the element was present when it ran).
    const firstDraftStep = result.doc.steps[0] as { expect?: unknown } | undefined
    expect(firstDraftStep?.expect).toBeDefined()
  })
})

describe('goalLogStepOf', () => {
  test('carries the type, the extract set name and a declared download mime', () => {
    expect(goalLogStepOf({ id: 's1', type: 'click', target: { locators: ['css=body'] }, capture: { url: 'u', locators: [{ locator: 'css=body', matches: 1 }], dataSent: false } })).toEqual({ type: 'click' })
    const extract = stepFromRanStep({ step: 2, kind: 'extract', locators: [{ locator: 'css=td', matches: 1 }], entry: ENTRY, url: 'u', dataSent: false, extractName: 'total' })
    if (extract === null || extract.type !== 'extract') throw new Error('fixture')
    expect(goalLogStepOf(extract)).toEqual({ type: 'extract', set: 'total' })
  })
})

describe('needsLocators', () => {
  test('element steps need candidates; navigate never does', () => {
    expect(needsLocators('click')).toBe(true)
    expect(needsLocators('extract')).toBe(true)
    expect(needsLocators('navigate')).toBe(false)
  })
})

describe('a session log becomes a workflow that can run from nothing', () => {
  const step = (number: number, kind: string, name: string, dataSent = false) => {
    const built = stepFromRanStep({ step: number, kind, locators: [{ locator: `text=${name}`, matches: 1 }], entry: null, url: 'https://portal.example/credits', dataSent })
    if (built === null) throw new Error('fixture step must build')
    return built
  }
  const recordingOf = (log: ReturnType<typeof step>[]) =>
    sessionRecordingFrom({ workflowId: 'wf', name: 'Invoice', origin: 'portal.example', startedAt: '2026-12-15T08:00:00.000Z', startUrl: 'https://portal.example/credits', log, declaredInputs: {}, capturedAt: '2026-12-15T08:05:00.000Z' })

  test('it opens the start page first, and every page change waits for the next target', async () => {
    const { createDraftFromRecording } = await import('../recorder/draft')
    const result = await createDraftFromRecording(recordingOf([step(1, 'click', 'View invoice'), step(2, 'download', 'Download')]), async () => ({}))
    if (!result.ok) throw new Error(result.errors.join(' '))
    const steps = withNextTargetExpects(result.doc).steps
    expect(steps[0]).toMatchObject({ type: 'navigate', url: 'https://portal.example/credits', expect: { elementPresent: 'text=View invoice' } })
    expect(steps[1]).toMatchObject({ type: 'click', expect: { elementPresent: 'text=Download' } })
  })

  test('a step saved before its answer was stored is still accepted (it was answered to get into the log)', async () => {
    const { createDraftFromRecording } = await import('../recorder/draft')
    const result = await createDraftFromRecording(recordingOf([step(1, 'click', 'View invoice', true)]), async () => ({}))
    expect(result.ok).toBe(true)
  })

  test('a guided recording is recognised, also one saved before the marker existed', () => {
    const { source, ...unmarked } = recordingOf([step(1, 'click', 'View invoice')])
    expect(source).toBe('guided')
    expect(isGuidedRecording(unmarked)).toBe(true) // opens the start page by its own step
    expect(isGuidedRecording({ ...unmarked, steps: unmarked.steps.slice(1) })).toBe(true) // the oldest: starts with the click
    const recorded = { ...unmarked.steps[0], id: 's1' } as (typeof unmarked.steps)[number]
    expect(isGuidedRecording({ ...unmarked, steps: [recorded] })).toBe(false)
    expect(isGuidedRecording({ ...unmarked, steps: [] })).toBe(false)
  })

  test('among look-alikes a step acts only through what meant exactly one element', async () => {
    const alike = [
      { locator: 'role=button[name=View Invoice]', matches: 3 },
      { locator: 'text=View Invoice', matches: 3 },
      { locator: 'css=tr:nth-of-type(1) > td > button', matches: 1 },
      { locator: 'pos=53,90', matches: 1 },
    ]
    expect(actingLocators(alike)).toEqual(['css=tr:nth-of-type(1) > td > button'])
    expect(actingLocators(alike.slice(0, 2))).toEqual(['role=button[name=View Invoice]', 'text=View Invoice'])
    expect(actingLocators([{ locator: 'text=Pay', matches: 1 }, { locator: 'pos=1,2', matches: 1 }])).toEqual(['text=Pay', 'pos=1,2'])

    const click = stepFromRanStep({ step: 1, kind: 'click', locators: alike, entry: null, url: 'https://portal.example/credits', dataSent: false })
    if (click === null) throw new Error('fixture step must build')
    const { createDraftFromRecording } = await import('../recorder/draft')
    const draft = await createDraftFromRecording(recordingOf([click]), async () => ({}))
    if (!draft.ok) throw new Error(draft.errors.join(' '))
    const result = withNextTargetExpects(draft.doc)
    expect(result.steps[0]).toMatchObject({ type: 'navigate', expect: { elementPresent: 'css=tr:nth-of-type(1) > td > button' } })
    expect(result.steps[1]).toMatchObject({ type: 'click', target: { locators: ['css=tr:nth-of-type(1) > td > button'] } })
  })
})

describe('a confirmed step with a money word in its name', () => {
  test('is settled as reading: the draft path asks nobody again', () => {
    const step = stepFromRanStep({
      step: 1,
      kind: 'click',
      locators: [{ locator: 'css=#history', matches: 1 }],
      entry: { ...ENTRY, role: 'button', name: 'Payment history' },
      url: 'https://x.example/',
      dataSent: false,
    })
    if (step === null) throw new Error('expected a step')
    const recording = sessionRecordingFrom({ workflowId: 'wf', name: 'n', origin: 'x.example', startedAt: '2026-12-15T08:00:00.000Z', log: [step], declaredInputs: {}, capturedAt: '2026-12-15T08:05:00.000Z' })
    expect(draftBlockers(recording)).toEqual([])
    expect(recording.steps[0]?.capture.effectAnswer).toBeUndefined()
  })
})

describe('the key of a saved row', () => {
  const columns = [{ name: 'Page', from: 'page_url' }, { name: 'Price', from: 'price' }]
  test('a row in a repeat is keyed by the page address, so ads seen before are skipped', () => {
    expect(rowLogStep({ step: 3, url: 'https://x.example/ad/1', columns, file: 'ads', inRepeat: true })).toMatchObject({ key: ['Page'] })
  })
  test('a row outside a repeat has no key, so every run adds its row', () => {
    expect(rowLogStep({ step: 3, url: 'https://x.example/ad/1', columns, file: 'ads', inRepeat: false })).not.toHaveProperty('key')
  })
})
