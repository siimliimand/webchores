/**
 * Plain-language tests (tasks 3.2 / 4.4): recorded steps become sentences —
 * "Click button "Pay now"", "Type the captured value {{month_1}} into …" —
 * with the effect answer, the money lock notice and the typed note
 * surfaced, and masked values rendered as placeholders (raw captured values
 * NEVER appear — design decision 6). The inspect-view detail mappers are
 * pinned too.
 */

import { describe, expect, test } from 'vitest'
import type { CaptureMeta, RecordingStep, WorkflowStep } from '@bwa/workflow-schema'
import {
  effectAnswerSentence,
  stepSentence,
  toCaptureDetailView,
  toDraftStepView,
} from './plainLanguage'

function capture(overrides: Partial<CaptureMeta> = {}): CaptureMeta {
  return {
    url: 'https://portal.supplier.example/statements',
    title: 'Statements',
    locators: [{ locator: 'css=#search-button', matches: 1 }],
    dataSent: false,
    ...overrides,
  }
}

function step(type: RecordingStep['type'], overrides: Partial<RecordingStep> & { id?: string } = {}, captureOverrides: Partial<CaptureMeta> = {}): RecordingStep {
  const { id, ...rest } = overrides
  return {
    id: id ?? 's1',
    type,
    target: { locators: ['css=#search-button'] },
    capture: capture(captureOverrides),
    ...rest,
  } as RecordingStep
}

describe('stepSentence', () => {
  test('navigate reads the URL and nothing else', () => {
    expect(stepSentence(step('navigate', { url: 'https://portal.supplier.example/statements' }))).toBe(
      'Open https://portal.supplier.example/statements.',
    )
  })

  test('click names the button from the accessibility context', () => {
    const click = step('click', {}, { a11y: { role: 'button', name: 'Pay now' } })
    expect(stepSentence(click)).toBe('Click button "Pay now".')
  })

  test('a click that opens the item by its address says so', () => {
    const click = step('click', { open: 'address' } as Partial<RecordingStep>, { a11y: { role: 'link', name: 'Senior developer' } })
    expect(stepSentence(click)).toBe('Open each item\'s own page: the address of the link in link "Senior developer".')
  })

  test('a click without a11y context describes the first captured locator', () => {
    const click = step('click', {}, { locators: [{ locator: 'css=#search-button', matches: 1 }], a11y: undefined })
    expect(stepSentence(click)).toBe('Click the element matching "#search-button".')
  })

  test('type into "Month" — masked values render as placeholders, never raw', () => {
    const typeStep = step('type', { value: '{{month_1}}' }, { a11y: { role: 'textbox', name: 'Month' } })
    expect(stepSentence(typeStep)).toBe('Type the captured value {{month_1}} into field "Month".')
  })

  test('select reads the chosen value', () => {
    const select = step('select', { value: '{{v2}}' }, { a11y: { role: 'combobox', name: 'Month' } })
    expect(stepSentence(select)).toBe('Select the captured value {{v2}} in dropdown "Month".')
  })

  test('check ticks; value false unticks', () => {
    expect(stepSentence(step('check', { value: 'true' }, { a11y: { role: 'checkbox', name: 'Email me' } }))).toBe(
      'Tick checkbox "Email me".',
    )
    expect(stepSentence(step('check', { value: 'false' }, { a11y: { role: 'checkbox', name: 'Email me' } }))).toBe(
      'Untick checkbox "Email me".',
    )
  })

  test('a masked value mixed with text renders each placeholder readably', () => {
    const typeStep = step('type', { value: 'Account {{v1}} (primary)' }, { a11y: { role: 'textbox', name: 'Note' } })
    expect(stepSentence(typeStep)).toBe('Type Account the captured value {{v1}} (primary) into field "Note".')
  })
})

describe('stepSentence — capture context surfaced (task 3.2)', () => {
  test('the effect answer appears in the text', () => {
    const select = step('select', { value: '{{v2}}' }, { dataSent: true, effectAnswer: 'show-only' })
    expect(stepSentence(select)).toBe(
      'Select the captured value {{v2}} in the element matching "#search-button". The page sent data; you said this action only shows results.',
    )
    const click = step('click', {}, { dataSent: true, effectAnswer: 'changes' })
    expect(stepSentence(click)).toContain('you said this action changes something.')
  })

  test('a money-locked step carries the version-1 warning, never the effect answer', () => {
    const click = step('click', {}, { moneyLocked: true, effect: 'write', dataSent: true, effectAnswer: undefined })
    const sentence = stepSentence(click)
    expect(sentence).toContain('money-moving action')
    expect(sentence).toContain('version 1 cannot repeat it')
    expect(sentence).toContain('the read-only answer is not available')
  })

  test('the typed note is surfaced', () => {
    const click = step('click', {}, { note: 'This opens the PDF list' })
    expect(stepSentence(click)).toContain('Note: This opens the PDF list')
  })

  test('answer, note and money lock compose in order', () => {
    const click = step('click', {}, { moneyLocked: true, effect: 'write', note: 'careful' })
    const sentence = stepSentence(click)
    expect(sentence).toContain('money-moving action — version 1 cannot repeat it, and the read-only answer is not available. Note: careful')
  })

  test('the effect-answer helper is pinned word for word', () => {
    expect(effectAnswerSentence('changes', true)).toBe('The page sent data; you said this action changes something.')
    expect(effectAnswerSentence('show-only', true)).toBe('The page sent data; you said this action only shows results.')
    // Asked because of a money word in the name: no sent data is claimed.
    expect(effectAnswerSentence('show-only', false)).toBe('You said this action only shows results.')
  })

  test('a plain step carries no context sentences', () => {
    expect(stepSentence(step('click'))).toBe('Click the element matching "#search-button".')
  })
})

/* ------------------------------------------------------------------ */
/* Inspect-view detail (task 4.4)                                      */
/* ------------------------------------------------------------------ */

describe('toCaptureDetailView', () => {
  test('carries every candidate with matches and the within proposal', () => {
    const detail = toCaptureDetailView(
      step('click', {}, {
        locators: [
          { locator: 'role=button[name=Search]', matches: 1 },
          { locator: 'css=table tr > button', matches: 4, within: 'css=table tbody tr' },
        ],
        a11y: { role: 'button', name: 'Search' },
      }),
    )
    expect(detail.candidates).toEqual([
      { locator: 'role=button[name=Search]', matches: 1, within: null },
      { locator: 'css=table tr > button', matches: 4, within: 'css=table tbody tr' },
    ])
    expect(detail.a11yLine).toBe('role button · name "Search"')
    expect(detail.url).toBe('https://portal.supplier.example/statements')
    expect(detail.title).toBe('Statements')
    expect(detail.note).toBeNull()
    expect(detail.effectAnswer).toBeNull()
    expect(detail.moneyLocked).toBe(false)
    expect(detail.sentence).toBe('Click button "Search".')
  })

  test('note, effect answer, value input and money lock pass through', () => {
    const detail = toCaptureDetailView(
      step('type', { value: '{{month_1}}' }, {
        note: 'the month filter',
        effectAnswer: 'show-only',
        valueInput: 'month_1',
        screenshot: 'shot_1',
      }),
    )
    expect(detail.note).toBe('the month filter')
    expect(detail.effectAnswer).toBe('show-only')
    expect(detail.valueInput).toBe('month_1')
    expect(detail.screenshot).toBe('shot_1')
  })
})

describe('toDraftStepView', () => {
  test('carries the draft locators and the expectations line', () => {
    const draftStep: WorkflowStep = {
      id: 'search',
      type: 'click',
      effect: 'read',
      target: { locators: ['role=button[name=Search]', 'css=#search-button'] },
      expect: { elementPresent: 'css=#search-button', textVisible: 'Results' },
    }
    const view = toDraftStepView(draftStep)
    expect(view.locators).toEqual(['role=button[name=Search]', 'css=#search-button'])
    expect(view.expectLine).toContain('text "Results" is visible')
    expect(view.expectLine).toContain('the element matching "#search-button" is present')
  })

  test('an empty expectation reads as "no declared checks"; a target-less step has none', () => {
    expect(toDraftStepView({ id: 'go', type: 'navigate', url: 'https://a.example/', expect: {} }).expectLine).toBe('no declared checks')
    expect(toDraftStepView({ id: 'ask', type: 'ask_human', question: 'Continue?' }).locators).toEqual([])
  })
})
