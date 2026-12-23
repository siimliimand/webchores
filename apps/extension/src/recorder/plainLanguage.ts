/**
 * Plain-language sentences for RECORDING steps (tasks 3.2, 4.4 of
 * add-recorder) and for draft steps in the inspect view (task 4.4, design
 * decision 9).
 *
 * The workflow document has its renderer in `@bwa/workflow-schema`
 * (`renderWorkflow`); a recording is NOT a workflow document — its steps
 * carry `capture` metadata (notes, effect answers, the money lock) that must
 * surface in the review screen's step list, and its values are MASKED
 * placeholders (design decision 6), so raw captured values never appear here.
 * This module is the recording-side counterpart, kept deliberately close to
 * `render.ts`'s wording so the two views read alike.
 *
 * Pure over its inputs — no react, no `chrome.*`, import-safe in plain Node
 * (vitest, node env), exactly like the sidepanel view models.
 */

import { parseLocator, type CaptureMeta, type Expectations, type RecordingStep, type WorkflowStep } from '@bwa/workflow-schema'

/** Whole-value placeholder: the entire string is one `{{name}}`. */
const WHOLE_PLACEHOLDER_PATTERN = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/

/** Any `{{name}}` occurrence (masked values render as the placeholder itself). */
const ANY_PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

const ROLE_NOUNS: Record<string, string> = {
  button: 'button',
  combobox: 'dropdown',
  link: 'link',
  textbox: 'field',
  checkbox: 'checkbox',
  radio: 'option',
  tab: 'tab',
  menuitem: 'menu item',
}

/**
 * The stored value as the user should read it. Values are masked on the
 * device before storage (design decision 6), so what comes in here is a
 * `{{name}}` placeholder or plain structure — the raw captured value lives
 * only in the device-only mapping store and is NEVER rendered.
 */
function renderMaskedValue(value: string): string {
  const whole = WHOLE_PLACEHOLDER_PATTERN.exec(value)
  if (whole !== null) return `the captured value ${value}`
  return value.replace(ANY_PLACEHOLDER_PATTERN, (_match: string, name: string) => `the captured value {{${name}}}`)
}

/** Human target description, a11y name first (the recorder stores both). */
function describeCaptureTarget(step: RecordingStep): string {
  const capture = step.capture
  const a11y = capture.a11y
  if (a11y?.role !== undefined && a11y.name !== undefined && a11y.role !== '') {
    const noun = ROLE_NOUNS[a11y.role] ?? a11y.role
    return `${noun} "${a11y.name}"`
  }
  const first = capture.locators[0]
  if (first === undefined) return 'the element'
  const described = describeLocator(first.locator)
  if (described !== null) return described
  // Fall back to the accessible name alone, then the bare locator string.
  if (a11y?.name !== undefined && a11y.name !== '') return `"${a11y.name}"`
  return `the element at "${first.locator}"`
}

/** One locator as readable words — null for an unknown locator class. */
function describeLocator(locator: string): string | null {
  const parsed = parseLocator(locator)
  if (parsed === null) return null
  const value = locator.slice(locator.indexOf('=') + 1)
  switch (parsed.kind) {
    case 'role': {
      const match = /^([a-z]+)(?:\[name=([^\]]+)\])?$/.exec(value)
      if (match === null) return `the element with role ${value}`
      const role = match[1] ?? value
      const name = match[2]
      const noun = ROLE_NOUNS[role] ?? role
      return name === undefined ? `the ${noun}` : `the "${name}" ${noun}`
    }
    case 'label':
      return `the field labelled "${value}"`
    case 'beside':
      return `the value next to "${value}"`
    case 'attr': {
      const eq = value.indexOf('=')
      return `the element with attribute ${value.slice(0, eq)}="${value.slice(eq + 1)}"`
    }
    case 'text':
      return `the element near "${value}"`
    case 'css':
      return `the element matching "${value}"`
    case 'pos': {
      const comma = value.indexOf(',')
      return `the point (${value.slice(0, comma)}, ${value.slice(comma + 1)})`
    }
  }
}

/* ------------------------------------------------------------------ */
/* Capture context lines (effect answer, money lock, note)             */
/* ------------------------------------------------------------------ */

/** Task 3.3: the money lock notice — exactly what the review screen shows. */
export const MONEY_LOCK_SENTENCE =
  'This is a payment button, so it is a money-moving action — version 1 cannot repeat it, and the read-only answer is not available.'

/** The effect answer in plain words (task 3.2). */
export function effectAnswerSentence(answer: 'changes' | 'show-only', dataSent: boolean): string {
  if (!dataSent) return answer === 'changes' ? 'You said this action changes something.' : 'You said this action only shows results.'
  return answer === 'changes'
    ? 'The page sent data; you said this action changes something.'
    : 'The page sent data; you said this action only shows results.'
}

/** Capture context appended after the action sentence (task 3.2). */
export function captureContextSentences(capture: CaptureMeta): string[] {
  const lines: string[] = []
  if (capture.moneyLocked === true) lines.push(MONEY_LOCK_SENTENCE)
  else if (capture.answeredBy === 'ai' && capture.dataSent === true) lines.push('This step sent data to the site while the AI built the workflow. Check that it changes nothing.')
  else if (capture.effectAnswer !== undefined) lines.push(effectAnswerSentence(capture.effectAnswer, capture.dataSent === true))
  if (capture.note !== undefined && capture.note !== '') lines.push(`Note: ${capture.note}`)
  return lines
}

/* ------------------------------------------------------------------ */
/* The recording step sentence                                         */
/* ------------------------------------------------------------------ */

/**
 * One plain-language sentence per recorded action, in capture order, with
 * the effect answer, the money lock notice and the typed note surfaced
 * (task 3.2). Masked values render as `{{name}}` placeholders — never raw.
 */
export function stepSentence(step: RecordingStep): string {
  const target = 'target' in step ? describeCaptureTarget(step) : 'the element'
  let action: string
  switch (step.type) {
    case 'navigate':
      action = `Open ${step.url}.`
      break
    case 'click':
      action = step.open === 'address' ? `Open each item's own page: the address of the link in ${target}.` : `Click ${target}.`
      break
    case 'type':
      action =
        step.value === undefined
          ? `Type text into ${target}.`
          : `Type ${renderMaskedValue(step.value)} into ${target}.`
      break
    case 'select':
      action =
        step.value === undefined
          ? `Select a value in ${target}.`
          : `Select ${renderMaskedValue(step.value)} in ${target}.`
      break
    case 'check':
      action = step.value === 'false' ? `Untick ${target}.` : `Tick ${target}.`
      break
    case 'wait_for':
      action = 'Wait for the page.'
      break
    case 'extract':
      action = `Read ${target} and remember it.`
      break
    case 'download':
      action = `Download ${target}.`
      break
    case 'save_page':
      action = 'Save the current page.'
      break
    case 'assert':
      action = `Check ${target}.`
      break
    default:
      action = `Run a ${step.type} action.`
  }
  const context = captureContextSentences(step.capture)
  return context.length === 0 ? action : `${action} ${context.join(' ')}`
}

/* ------------------------------------------------------------------ */
/* Inspect view (task 4.4, design decision 9)                          */
/* ------------------------------------------------------------------ */

/** One recorded step with FULL capture detail, as the inspect view's left column renders it. */
export interface CaptureDetailView {
  /** The plain-language sentence (same words as the review screen). */
  sentence: string
  /** Every locator candidate: the locator, its capture-time match count, and the proposed `within` scope. */
  candidates: Array<{ locator: string; matches: number; within: string | null }>
  /** "role button · name "Search"" — null when no accessibility context was captured. */
  a11yLine: string | null
  /** Page URL and title when the action happened. */
  url: string
  title: string | null
  note: string | null
  effectAnswer: string | null
  moneyLocked: boolean
  dataSent: boolean
  valueInput: string | null
  screenshot: string | null
}

/** The left column's detail for one recorded step (pure, tested). */
export function toCaptureDetailView(step: RecordingStep): CaptureDetailView {
  const capture = step.capture
  return {
    sentence: stepSentence(step),
    candidates: capture.locators.map((candidate) => ({
      locator: candidate.locator,
      matches: candidate.matches,
      within: candidate.within ?? null,
    })),
    a11yLine:
      capture.a11y === undefined
        ? null
        : [
            capture.a11y.role !== undefined ? `role ${capture.a11y.role}` : null,
            capture.a11y.name !== undefined ? `name "${capture.a11y.name}"` : null,
          ]
            .filter((part): part is string => part !== null)
            .join(' · ') || null,
    url: capture.url,
    title: capture.title ?? null,
    note: capture.note ?? null,
    effectAnswer: capture.effectAnswer ?? null,
    moneyLocked: capture.moneyLocked === true,
    dataSent: capture.dataSent,
    valueInput: capture.valueInput ?? null,
    screenshot: capture.screenshot ?? null,
  }
}

/** One draft step, as the inspect view's right column renders it (task 4.4). */
export interface DraftStepView {
  /** The workflow-side sentence comes from `renderWorkflow`; this carries structure. */
  locators: string[]
  /** The synthesized expectations as one line, null when the step declares none. */
  expectLine: string | null
}

/** The right column's detail for one draft step (pure, tested). */
export function toDraftStepView(step: WorkflowStep): DraftStepView {
  const target = 'target' in step ? step.target : undefined
  const expect = 'expect' in step ? step.expect : undefined
  return {
    locators: target === undefined ? [] : [...target.locators],
    expectLine: expect === undefined ? null : describeExpectations(expect),
  }
}

/** Expectations as one readable line (kept close to render.ts's wording). */
function describeExpectations(expect: Expectations): string {
  const parts: string[] = []
  if (expect.textVisible !== undefined) parts.push(`text "${expect.textVisible}" is visible`)
  if (expect.fieldEquals !== undefined) parts.push(`a field shows "${expect.fieldEquals}"`)
  if (expect.elementPresent !== undefined) parts.push(`${describeLocator(expect.elementPresent) ?? `"${expect.elementPresent}"`} is present`)
  if (expect.mime !== undefined) parts.push(`the file is of type ${expect.mime}`)
  if (expect.minBytes !== undefined) parts.push(`the file is at least ${expect.minBytes} bytes`)
  if (expect.maxBytes !== undefined) parts.push(`the file is at most ${expect.maxBytes} bytes`)
  return parts.length === 0 ? 'no declared checks' : parts.join(' and ')
}
