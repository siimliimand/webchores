/**
 * Review-screen logic tests (tasks 2.6, 2.8, 2.9, 3.1, 3.3 of add-recorder):
 * which steps need the effect question, structure ambiguity (the
 * screenshot-consent gate), mark-as-input validation, masked-value
 * detection, and the record-start form validation.
 */

import { captureContextSentences } from './plainLanguage'
import { describe, expect, test } from 'vitest'
import type { CaptureMeta, RecordingStep, WorkflowStep } from '@bwa/workflow-schema'
import {
  EFFECT_QUESTION,
  MONEY_LOCK_NOTICE,
  SCREENSHOT_PROMPT,
  effectAnnotationFor,
  effectByStepFromRecording,
  effectQuestionFor,
  isMaskedValue,
  isStructureAmbiguous,
  needsEffectAnswer,
  needsScreenshot,
  normalizeRecordHost,
  recordOriginPair,
  unsettledEffectSteps,
  validateMarkInput,
  validateRecordForm,
} from './review'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function capture(overrides: Partial<CaptureMeta> = {}): CaptureMeta {
  return {
    url: 'https://portal.supplier.example/statements',
    locators: [{ locator: 'css=#search-button', matches: 1 }],
    dataSent: false,
    ...overrides,
  }
}

function clickStep(captureOverrides: Partial<CaptureMeta> = {}, value?: string): RecordingStep {
  return {
    id: 'search',
    type: 'click',
    target: { locators: ['css=#search-button'] },
    capture: capture(captureOverrides),
    ...(value !== undefined ? { value } : {}),
  } as RecordingStep
}

/* ------------------------------------------------------------------ */
/* Effect question (tasks 3.1 / 3.2 / 3.3)                             */
/* ------------------------------------------------------------------ */

describe('needsEffectAnswer', () => {
  test('a data-sent step without an answer needs the question', () => {
    expect(needsEffectAnswer(clickStep({ dataSent: true }))).toBe(true)
  })

  test('an answered step does not (task 3.2 — the answer shows instead)', () => {
    expect(needsEffectAnswer(clickStep({ dataSent: true, effectAnswer: 'show-only' }))).toBe(false)
    expect(needsEffectAnswer(clickStep({ dataSent: true, effectAnswer: 'changes' }))).toBe(false)
  })

  test('a step where nothing was sent never asks', () => {
    expect(needsEffectAnswer(clickStep({ dataSent: false }))).toBe(false)
  })

  test('a money-locked step NEVER gets the question (task 3.3) — even unanswered and data-sent', () => {
    expect(needsEffectAnswer(clickStep({ dataSent: true, moneyLocked: true }))).toBe(false)
  })

  test('a money word in the own name asks, also when nothing was sent, with words that fit', () => {
    const step = clickStep({ a11y: { role: 'button', name: 'Payment history' } })
    expect(needsEffectAnswer(step)).toBe(true)
    expect(effectQuestionFor(step)).toBe('“Payment history” sounds like it has to do with money. Does it change anything, or only show results?')
    expect(effectQuestionFor(clickStep({ dataSent: true, a11y: { role: 'button', name: 'Payment history' } }))).toBe(EFFECT_QUESTION)
    expect(needsEffectAnswer(clickStep({ a11y: { role: 'button', name: 'Payment history' }, effectAnswer: 'show-only', effect: 'read' }))).toBe(false)
  })

  test('links, text near the element and steps that only read are not asked about because of a name', () => {
    expect(needsEffectAnswer(clickStep({ a11y: { role: 'link', name: 'Payment specialist' } }))).toBe(false)
    expect(needsEffectAnswer(clickStep({ a11y: { role: 'link', name: 'Payment specialist' }, dataSent: true }))).toBe(true)
    expect(needsEffectAnswer(clickStep({ a11y: { role: 'button', name: 'Download PDF', nearbyText: ['Payment due'] } }))).toBe(false)
    const read = { ...clickStep({ a11y: { role: 'cell', name: 'Payment due' } }), type: 'extract' } as unknown as RecordingStep
    expect(needsEffectAnswer(read)).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* Screenshot consent gate (task 2.9)                                  */
/* ------------------------------------------------------------------ */

describe('isStructureAmbiguous / needsScreenshot', () => {
  test('every candidate matching ≠ 1 element is ambiguous', () => {
    expect(isStructureAmbiguous(capture({ locators: [{ locator: 'css=a', matches: 0 }, { locator: 'css=b', matches: 5 }] }))).toBe(true)
    expect(isStructureAmbiguous(capture({ locators: [{ locator: 'css=a', matches: 0 }] }))).toBe(true)
  })

  test('one candidate with exactly one match makes the structure clear', () => {
    expect(
      isStructureAmbiguous(capture({ locators: [{ locator: 'css=a', matches: 0 }, { locator: 'css=b', matches: 1 }] })),
    ).toBe(false)
  })

  test('the screenshot is offered only when ambiguous AND not captured yet', () => {
    expect(needsScreenshot(clickStep({ locators: [{ locator: 'css=a', matches: 3 }] }))).toBe(true)
    expect(needsScreenshot(clickStep({ locators: [{ locator: 'css=a', matches: 1 }] }))).toBe(false)
    expect(needsScreenshot(clickStep({ locators: [{ locator: 'css=a', matches: 3 }], screenshot: 'shot_1' }))).toBe(false)
  })

  test('the screen texts are pinned (what the user reads)', () => {
    expect(EFFECT_QUESTION).toBe('This action made the page send data. Does it change anything, or only show results?')
    expect(SCREENSHOT_PROMPT).toBe('Capture a masked screenshot of this page? (only the structure is unclear)')
    expect(MONEY_LOCK_NOTICE).toContain('money-moving action')
    expect(MONEY_LOCK_NOTICE).toContain('version 1 cannot repeat it')
    expect(MONEY_LOCK_NOTICE).toContain('the read-only answer is not available')
  })
})

/* ------------------------------------------------------------------ */
/* Masked values + mark-as-input (task 2.8)                            */
/* ------------------------------------------------------------------ */

describe('isMaskedValue', () => {
  test('a value starting with a placeholder is masked', () => {
    expect(isMaskedValue('{{month_1}}')).toBe(true)
    expect(isMaskedValue('{{ v1 }}')).toBe(true)
    expect(isMaskedValue('2026-03')).toBe(false)
    expect(isMaskedValue(undefined)).toBe(false)
    expect(isMaskedValue('')).toBe(false)
  })
})

describe('validateMarkInput', () => {
  test('a good name + type passes (identifierPattern)', () => {
    expect(validateMarkInput(clickStep(), 'month_1', 'month')).toEqual({ ok: true })
    expect(validateMarkInput(clickStep(), '_v2', 'text')).toEqual({ ok: true })
  })

  test('a placeholder-unsafe name refuses with the naming rule', () => {
    const result = validateMarkInput(clickStep(), '1month', 'month')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('letters, digits and underscore')
  })

  test('an empty name refuses (the placeholder must have a name)', () => {
    expect(validateMarkInput(clickStep(), '', 'month').ok).toBe(false)
  })

  test('an unknown type refuses with the supported list', () => {
    const result = validateMarkInput(clickStep(), 'month_1', 'datetime')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('month')
  })

  test('mark-as-input is FORBIDDEN on money-locked steps (task 3.3) — the money notice answers', () => {
    const moneyStep = clickStep({ moneyLocked: true, effect: 'write' })
    const result = validateMarkInput(moneyStep, 'pay_1', 'text')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toBe(MONEY_LOCK_NOTICE)
  })
})

/* ------------------------------------------------------------------ */
/* Record-start form (task 2.1, panel part)                            */
/* ------------------------------------------------------------------ */

describe('validateRecordForm / normalizeRecordHost', () => {
  test('a bare hostname + name passes', () => {
    expect(validateRecordForm('portal.supplier.example', 'Monthly statement')).toEqual({
      ok: true,
      host: 'portal.supplier.example',
      name: 'Monthly statement',
    })
  })

  test('a pasted URL is normalized down to its hostname', () => {
    expect(normalizeRecordHost('  https://Portal.Supplier.example/statements?x=1 ')).toBe('portal.supplier.example')
    expect(normalizeRecordHost('http://portal.supplier.example')).toBe('portal.supplier.example')
    expect(normalizeRecordHost('portal.supplier.example.')).toBe('portal.supplier.example')
  })

  test('a pasted URL validates via the normalized hostname', () => {
    const form = validateRecordForm('https://portal.supplier.example/home', 'Monthly statement')
    expect(form).toMatchObject({ ok: true, host: 'portal.supplier.example' })
  })

  test('an empty host refuses with the example hint', () => {
    const form = validateRecordForm('   ', 'Monthly statement')
    expect(form.ok).toBe(false)
    if (form.ok) return
    expect(form.error).toContain('portal.supplier.example')
  })

  test('a hostname with a port or underscore refuses; a pasted path is normalized away (the grant is hostname-shaped)', () => {
    expect(validateRecordForm('portal.supplier.example:8080', 'x').ok).toBe(false)
    // The path is stripped by normalizeRecordHost, so this one is fine:
    expect(validateRecordForm('portal.supplier.example/x', 'x')).toMatchObject({ ok: true, host: 'portal.supplier.example' })
    expect(validateRecordForm('under_score.example', 'x').ok).toBe(false)
    expect(validateRecordForm('localhost', 'x').ok).toBe(false)
  })

  test('an empty name refuses', () => {
    expect(validateRecordForm('portal.supplier.example', '  ').ok).toBe(false)
  })

  test('the origin request is a per-scheme pair (Chrome 158 convention, lib/approval.ts)', () => {
    expect(recordOriginPair('portal.supplier.example')).toEqual([
      'http://*.portal.supplier.example/*',
      'https://*.portal.supplier.example/*',
    ])
  })
})

/* ------------------------------------------------------------------ */
/* Effect annotations on the approval screen (task 3.2)                */
/* ------------------------------------------------------------------ */

describe('effectByStepFromRecording / effectAnnotationFor (task 3.2)', () => {
  /** A minimal recording body — only `steps` matters to the map builder. */
  function recording(steps: RecordingStep[]): Pick<import('@bwa/workflow-schema').RecordingDocument, 'steps'> {
    return { steps }
  }

  const silentClick = clickStep()
  const answered = clickStep({ dataSent: true, effectAnswer: 'show-only' }, undefined)
  const changed = clickStep({ dataSent: true, effectAnswer: 'changes' }, undefined)
  const unanswered = clickStep({ dataSent: true }, undefined)
  const moneyStep = clickStep({ dataSent: true, moneyLocked: true, effect: 'write' }, undefined)

  test('the map keys capture meta by step id; silent fields stay absent', () => {
    const silent: RecordingStep = { ...silentClick, id: 's_silent' }
    const pay: RecordingStep = { ...moneyStep, id: 's_pay' }
    const map = effectByStepFromRecording(recording([silent, pay]))
    // Silent steps get an entry with nothing to say; capture fields that
    // are absent stay absent (no false/undefined noise).
    expect(map).toEqual({
      s_silent: {},
      s_pay: { dataSent: true, moneyLocked: true },
    })
  })

  test('answered dataSent steps annotate with the user answer', () => {
    const answeredStep: RecordingStep = { ...answered, id: 's_answered' }
    const map = effectByStepFromRecording(recording([answeredStep]))
    expect(map.s_answered).toEqual({ answer: 'show-only', dataSent: true })
    expect(effectAnnotationFor('s_answered', map)).toBe(
      'The page sent data when this ran — you answered: this action only shows results.',
    )

    const changedStep: RecordingStep = { ...changed, id: 's_changed' }
    expect(effectAnnotationFor('s_changed', effectByStepFromRecording(recording([changedStep])))).toBe(
      'The page sent data when this ran — you answered: this action changes something.',
    )
  })

  test('a step that sent data while the AI built the workflow is marked, never as the user’s answer', () => {
    const step: RecordingStep = { ...answered, id: 's_ai', capture: { ...answered.capture, answeredBy: 'ai' } }
    const map = effectByStepFromRecording(recording([step]))
    expect(effectAnnotationFor('s_ai', map)).toBe('This step sent data to the site while the AI built the workflow. Check that it changes nothing.')
    const lines = captureContextSentences(step.capture).join(' ')
    expect(lines).toContain('while the AI built the workflow')
    expect(lines).not.toContain('You answered')
  })

  test('an unanswered dataSent step says the question is unanswered', () => {
    const step: RecordingStep = { ...unanswered, id: 's_open' }
    const map = effectByStepFromRecording(recording([step]))
    expect(map.s_open).toEqual({ dataSent: true })
    expect(effectAnnotationFor('s_open', map)).toBe('The page sent data when this ran — the effect question is unanswered.')
  })

  test('a money-locked step annotates with the money notice, answer or not', () => {
    const step: RecordingStep = { ...moneyStep, id: 's_pay' }
    const map = effectByStepFromRecording(recording([step]))
    expect(map.s_pay).toEqual({ dataSent: true, moneyLocked: true })
    expect(effectAnnotationFor('s_pay', map)).toBe(MONEY_LOCK_NOTICE)

    // Money beats an answer if one was ever stored.
    const answeredMoney: RecordingStep = { ...moneyStep, id: 's_pay2', capture: { ...moneyStep.capture, effectAnswer: 'show-only' } }
    expect(effectAnnotationFor('s_pay2', effectByStepFromRecording(recording([answeredMoney])))).toBe(MONEY_LOCK_NOTICE)
  })

  test('no entry, a silent step, or NO MAP (workflow-list path) annotate nothing', () => {
    const map = effectByStepFromRecording(recording([silentClick]))
    expect(map.search).toEqual({})
    expect(effectAnnotationFor('search', map)).toBeNull()
    expect(effectAnnotationFor('unknown-step', map)).toBeNull()
    // The undefined map is the existing workflow-list / import path.
    expect(effectAnnotationFor('search', undefined)).toBeNull()
  })

  test('a dataSent=false entry with an answer tells the answer without claiming that data was sent', () => {
    const step: RecordingStep = { ...answered, id: 's_quiet', capture: { ...answered.capture, dataSent: false } }
    const map = effectByStepFromRecording(recording([step]))
    expect(map.s_quiet).toEqual({ answer: 'show-only' })
    expect(effectAnnotationFor('s_quiet', map)).toBe('You answered: this action only shows results.')
  })
})

/* ------------------------------------------------------------------ */
/* Unsettled effect steps (add-readiness-check task 3.4, decision 7)    */
/* ------------------------------------------------------------------ */

describe('unsettledEffectSteps', () => {
  /** A doc-step fixture (no capture metadata — the draft's shape). */
  function docStep(id: string, type: string, effect?: string): WorkflowStep {
    const target = { locators: ['css=#x'] }
    switch (type) {
      case 'navigate':
        return { id, type: 'navigate', url: 'https://portal.supplier.example/', expect: {}, onFail: 'stop' }
      case 'extract':
        return { id, type: 'extract', target, expect: {}, onFail: 'stop' }
      default:
        return { id, type, effect, target, expect: {}, onFail: 'stop' } as WorkflowStep
    }
  }

  test('a step the recording covers with an answer is settled; a hand-added step is not', () => {
    const steps = [docStep('recorded-answered', 'click', 'read'), docStep('hand-added', 'click', 'read')]
    const recorded = { 'recorded-answered': { answer: 'show-only' as const, dataSent: true } }
    expect(unsettledEffectSteps(steps, recorded, new Set())).toEqual(['hand-added'])
  })

  test('a recorded step that never sent data needs no answer (nothing was asked)', () => {
    const steps = [docStep('quiet', 'click', 'read')]
    expect(unsettledEffectSteps(steps, { quiet: { dataSent: false } }, new Set())).toEqual([])
  })

  test('a recorded data-sent step whose question went unanswered stays unsettled', () => {
    const steps = [docStep('unanswered', 'click', 'read')]
    expect(unsettledEffectSteps(steps, { unanswered: { dataSent: true } }, new Set())).toEqual(['unanswered'])
  })

  test('a one-tap confirmation settles a hand-added step (and money-locked counts as answered)', () => {
    const steps = [docStep('hand-added', 'download', 'read'), docStep('locked', 'click', 'write')]
    const recorded = { locked: { moneyLocked: true, dataSent: true } }
    expect(unsettledEffectSteps(steps, recorded, new Set())).toEqual(['hand-added'])
    expect(unsettledEffectSteps(steps, recorded, new Set(['hand-added']))).toEqual([])
  })

  test('non-acting steps are never listed', () => {
    const steps = [docStep('nav', 'navigate'), docStep('grab', 'extract')]
    expect(unsettledEffectSteps(steps, {}, new Set())).toEqual([])
  })
})
