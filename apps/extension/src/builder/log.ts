/**
 * The session log (add-guided-builder task 3.4, design decision 6): every
 * EXECUTED AND CONFIRMED step is appended in the recorder's capture format —
 * the schema step plus `capture` metadata (url, ranked locator candidates,
 * a11y context, data-sent flag, the effect answer) — and REJECTED steps are
 * dropped by construction: only `stepFromRanStep` after a confirm ever
 * builds an entry, so a rejection cannot reach the log without a bug (the
 * service tests pin that).
 *
 * At done, `sessionRecordingFrom` shapes the log as the RecordingDocument
 * `createDraftFromRecording` accepts (its input contract: kind/schema/id/
 * workflowId/name/capturedAt/domains/inputs/steps — no sign-in preamble,
 * every value already masked) so the existing draft path runs UNCHANGED and
 * the cold replay compares against this log as the recording baseline
 * (`recordedBaselineFrom`).
 *
 * VALUES stay masked: a `{{vN}}` placeholder rides verbatim (the mapping
 * store resolves it at draft time); a bare input name is wrapped as
 * `{{name}}` and marked `capture.valueInput` — the draft declares the typed
 * input instead of inlining a value (teaching-loop spec: "Every value the
 * user marked as changing MUST become a named typed input").
 */

import type { CaptureMeta, InputType, RecordingDocument, RecordingStep, WorkflowDocument } from '@bwa/workflow-schema'
import type { OutlineEntry } from '../content/outline'
import { soundsLikeMoney } from '../recorder/review'
import { conditionSentence, toCondition, type StoredCondition } from './condition'

const WHOLE_PLACEHOLDER = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/

/** The information a confirmed step contributes to the log (plain data). */
export interface ConfirmedStepInput {
  /** 1-based step number within the session (ids are `s1`, `s2`, …). */
  step: number
  kind: string
  /** The element's ranked locator candidates (recorder capture shape). */
  locators: Array<{ locator: string; matches: number; within?: string }>
  /** The masked outline entry (the a11y context). */
  entry: OutlineEntry | null
  /** The page URL the action ran on. */
  url: string
  dataSent: boolean
  /** The effect question's answer, when the hold asked it. */
  effectAnswer?: 'changes' | 'show-only'
  answeredBy?: 'ai'
  /** AI-led: see the capture fields of the same names. */
  currentItem?: true
  openAddress?: true
  newOnly?: true
  /** A value not every item has. */
  optional?: true
  /** The action's value: a `{{vN}}` placeholder or a bare input name. */
  value?: string
  /** An extract step's variable name (the model's `value` for extract). */
  extractName?: string
  /** The download's declared MIME type, when the goal expects one (rides the draft's expect). */
  expectMime?: string
  /** The download's save name (masked placeholder or input name), when given. */
  saveAs?: string
  /** A navigate step's resolved URL (from the target link's href). */
  navigateUrl?: string
  /** The step opens one item of this list; the steps from here on are done for each. */
  each?: { locator: string; count: number }
  /** The navigate step goes back to the list and ends the repeated steps. */
  endsEach?: true
  /** The step reads inside the current item of a list, on the list's own page. */
  inItem?: true
  /** An extract step that is a condition on the shown item. */
  condition?: StoredCondition
  /** A further comparison: this extract reads a value of the condition step with this id. */
  conditionOf?: string
  /** The step belongs to one path of the condition step with this id. */
  path?: { condition: string; side: 'then' | 'else' }
}

/** The log entry for "one row for each item": a collect step that needs no page element. */
export function rowLogStep(input: {
  step: number
  url: string
  columns: ReadonlyArray<{ name: string; from: string }>
  file: string
  /** A Google file the rows are added to: `file` then names the collection and no CSV is written. */
  to?: 'google_sheet' | 'google_doc'
  /** Columns of a Sheet whose filled cells the newest value may replace. */
  overwrite?: string[]
  /**
   * The row is made inside a repeat. Only then does the page's address work as a key, so an ad seen before is
   * skipped; outside a repeat every run adds its row, also with the same values as before.
   */
  inRepeat: boolean
}): RecordingStep {
  const values: Record<string, string> = {}
  for (const column of input.columns) values[column.name] = `{{${column.from}}}`
  const keyed = input.inRepeat ? input.columns.find((column) => column.from === 'page_url') : undefined
  return {
    id: `s${input.step}`,
    type: 'collect',
    values,
    mode: 'append',
    ...(keyed !== undefined ? { key: [keyed.name] } : {}),
    saveAs: input.file,
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(input.to === 'google_sheet' && input.overwrite !== undefined && input.overwrite.length > 0 ? { overwrite: input.overwrite } : {}),
    capture: { url: input.url, mainFrame: true, locators: [{ locator: 'css=body', matches: 1 }], dataSent: false },
  }
}

/**
 * The action's value as the log carries it: a whole `{{vN}}` placeholder
 * verbatim; a bare input name wrapped as `{{name}}` (marked as the step's
 * valueInput, so the draft declares the input). Returns the value plus the
 * wrapped input name when one was minted.
 */
export function logValueFor(actionValue: string | undefined): { value?: string; valueInput?: string } {
  if (actionValue === undefined || actionValue === '') return {}
  const whole = WHOLE_PLACEHOLDER.exec(actionValue)
  if (whole !== null && whole[1] !== undefined) return { value: `{{${whole[1]}}}` }
  return { value: `{{${actionValue}}}`, valueInput: actionValue }
}

/** The a11y context from the masked outline entry (nearby splits on the outline's separator). */
function a11yFromEntry(entry: OutlineEntry | null): CaptureMeta['a11y'] {
  if (entry === null) return undefined
  const nearby = entry.nearby === '' ? [] : entry.nearby.split(' | ')
  return {
    ...(entry.role !== '' ? { role: entry.role } : {}),
    ...(entry.name !== '' ? { name: entry.name } : {}),
    ...(nearby.length > 0 ? { nearbyText: [...nearby] } : {}),
  }
}

const LOCATOR_STEP_KINDS = new Set(['click', 'type', 'select', 'check', 'extract', 'download', 'save_page', 'wait_for'])

/**
 * Builds ONE log step from a confirmed ran step. Returns null for an action
 * kind the log cannot express (never reached with the schema vocabulary —
 * a `null` is the honest refusal instead of a broken step).
 */
export function stepFromRanStep(input: ConfirmedStepInput): RecordingStep | null {
  const capture: CaptureMeta = {
    url: input.url,
    mainFrame: true,
    locators: input.locators.map((candidate) => ({
      locator: candidate.locator,
      matches: candidate.matches,
      ...(candidate.within !== undefined ? { within: candidate.within } : {}),
    })),
    ...(a11yFromEntry(input.entry) !== undefined ? { a11y: a11yFromEntry(input.entry) } : {}),
    dataSent: input.dataSent,
    ...(input.each !== undefined ? { each: input.each } : {}),
    ...(input.endsEach === true ? { endsEach: true as const } : {}),
    ...(input.inItem === true ? { inItem: true as const } : {}),
    ...(input.currentItem === true ? { currentItem: true as const } : {}),
    ...(input.openAddress === true ? { openAddress: true as const } : {}),
    ...(input.newOnly === true ? { newOnly: true as const } : {}),
    ...(input.answeredBy !== undefined ? { answeredBy: input.answeredBy } : {}),
    ...(input.condition !== undefined ? { condition: input.condition } : {}),
    ...(input.conditionOf !== undefined ? { conditionOf: input.conditionOf } : {}),
    ...(input.path !== undefined ? { path: input.path } : {}),
    // The money lock never reaches a confirmed step (blocked outright at
    // proposal time), so no moneyLocked field is ever written here.
    ...(input.effectAnswer !== undefined
      ? {
          effectAnswer: input.effectAnswer,
          effect: input.effectAnswer === 'changes' ? ('write' as const) : ('read' as const),
        }
      : {}),
  }
  const id = `s${input.step}`
  const target = { locators: input.locators.map((candidate) => candidate.locator) }
  const { value, valueInput } = logValueFor(input.value)
  if (valueInput !== undefined) capture.valueInput = valueInput

  switch (input.kind) {
    case 'navigate':
      // A navigate has no target element; the resolved link href is the URL
      // (recorder/session.ts's convention: css=body as the honest stand-in).
      return input.navigateUrl !== undefined && input.navigateUrl !== ''
        ? {
            id,
            type: 'navigate',
            url: input.navigateUrl,
            capture: {
              ...capture,
              locators: [{ locator: 'css=body', matches: 1 }],
              ...(input.entry !== null ? { a11y: a11yFromEntry(input.entry) } : {}),
            },
          }
        : null
    case 'click':
      return { id, type: 'click', target, capture }
    case 'type':
    case 'select':
    case 'check':
      return { id, type: input.kind, target, ...(value !== undefined ? { value } : {}), capture } as RecordingStep
    case 'extract':
      return {
        id,
        type: 'extract',
        ...(input.extractName !== undefined ? { set: input.extractName } : {}),
        ...(input.optional === true || input.condition !== undefined || input.conditionOf !== undefined ? { optional: true as const } : {}),
        target,
        capture,
      }
    case 'download':
      return {
        id,
        type: 'download',
        target,
        ...(input.saveAs !== undefined ? { saveAs: input.saveAs } : {}),
        capture,
      }
    case 'save_page':
      return {
        id,
        type: 'save_page',
        target,
        ...(input.saveAs !== undefined ? { saveAs: input.saveAs } : {}),
        capture,
      }
    case 'wait_for':
      return { id, type: 'wait_for', target, capture }
    default:
      return null
  }
}

/** True when the action's value names a NEW typed input (a bare name, not an existing {{vN}}). */
export function declaresInput(actionValue: string | undefined): { name: string; type: InputType } | null {
  if (actionValue === undefined || actionValue === '') return null
  if (WHOLE_PLACEHOLDER.test(actionValue)) return null
  return { name: actionValue, type: 'text' }
}

/**
 * Shapes the confirmed log as the RecordingDocument `createDraftFromRecording`
 * accepts. `declaredInputs` are the session's builder-declared typed inputs
 * (bare value names seen so far). Note the EXPECT field is deliberately left
 * to the draft path's honest synthesis (`synthesizeExpect` — every
 * synthesized expectation was true at session time).
 */
export function sessionRecordingFrom(state: {
  workflowId: string
  name: string
  origin: string
  /** Further sites the session was allowed onto (a link led there). */
  extraOrigins?: readonly string[]
  startedAt: string
  /** The page the session began on: the workflow opens it first. */
  startUrl?: string
  log: ReadonlyArray<RecordingStep>
  declaredInputs: Record<string, { type: InputType }>
  capturedAt: string
}): RecordingDocument {
  return {
    kind: 'recording',
    schema: '1.0',
    id: state.workflowId,
    workflowId: state.workflowId,
    name: state.name,
    source: 'guided',
    capturedAt: state.capturedAt,
    domains: [state.origin, ...(state.extraOrigins ?? []).filter((origin) => origin !== state.origin)],
    inputs: { ...state.declaredInputs },
    steps: [...openStartPage(state.startUrl, state.log), ...state.log.map(withAnswer).map(withUniqueTarget)],
  }
}

/** How long a run waits for the next step's target after opening a page or clicking (ms). */
const NEXT_TARGET_WAIT_MS = 30_000

/** The id of the step that opens the page a guided session began on. */
export const OPEN_START_STEP_ID = 'open-start-page'

/**
 * Whether the guided builder made this recording. Ones saved before the
 * `source` marker existed are known by their first step: a stand-alone
 * recording always opens its page first, as step "s1".
 */
export function isGuidedRecording(recording: RecordingDocument): boolean {
  if (recording.source === 'guided') return true
  const first = recording.steps[0]
  return first !== undefined && (first.type !== 'navigate' || first.id === OPEN_START_STEP_ID)
}

/**
 * The session begins on a page the user already had open; a run has no page
 * until a navigate step opens one. Empty when the log opens its own page.
 */
function openStartPage(startUrl: string | undefined, log: ReadonlyArray<RecordingStep>): RecordingStep[] {
  if (startUrl === undefined || log.length === 0 || log[0]?.type === 'navigate') return []
  return [
    {
      id: OPEN_START_STEP_ID,
      type: 'navigate',
      url: startUrl,
      capture: { url: startUrl, mainFrame: true, locators: [{ locator: 'css=body', matches: 1 }], dataSent: false },
    },
  ]
}

/**
 * Sessions saved before the answer was stored: a data-sent step reaches the
 * log ONLY after the user answered "it only shows results" (the other answer
 * drops the step), so that answer is known. A step that only has a money word
 * in its name was judged by the AI and confirmed by the user: it only reads,
 * and nobody is asked again.
 */
function withAnswer(step: RecordingStep): RecordingStep {
  if (step.capture.effectAnswer !== undefined) return step
  if (step.capture.dataSent !== true) return soundsLikeMoney(step) ? { ...step, capture: { ...step.capture, effect: 'read' } } : step
  return { ...step, capture: { ...step.capture, effectAnswer: 'show-only', effect: 'read' } }
}

/**
 * The candidates a step may act through. A page with several look-alikes
 * ("View invoice" in every row) answers the name of one with all of them: a
 * run refuses that, and the first answer may be another row. So only the
 * candidates that meant exactly ONE element count — and, among look-alikes,
 * not the screen position, which can fall on another row. Without any
 * unique candidate the list stays whole (the step's checks say so).
 */
export function actingLocators(candidates: ReadonlyArray<{ locator: string; matches: number }>): string[] {
  const unique = candidates.filter((candidate) => candidate.matches === 1)
  const alike = candidates.some((candidate) => candidate.matches > 1)
  const exact = alike ? unique.filter((candidate) => !candidate.locator.startsWith('pos=')) : unique
  const chosen = exact.length > 0 ? exact : unique.length > 0 ? unique : candidates
  return chosen.map((candidate) => candidate.locator)
}

/** The recorded step acting through `actingLocators` (`capture` keeps every candidate). */
export function withUniqueTarget(step: RecordingStep): RecordingStep {
  if (!('target' in step) || step.target === undefined) return step
  return { ...step, target: { ...step.target, locators: actingLocators(step.capture.locators) } } as RecordingStep
}

/** How long a read waits for any of its captions; a page without the field costs this much for each item. */
const SEVERAL_CAPTIONS_WAIT_MS = 5_000

function hasSeveralCaptions(step: WorkflowDocument['steps'][number]): step is Extract<WorkflowDocument['steps'][number], { type: 'extract' }> {
  return step.type === 'extract' && step.optional === true && step.target.locators.length > 1 && step.target.locators.every((locator) => locator.startsWith('beside='))
}

/**
 * The first target behind a step that every page it leads to has: a value that may be missing (also the one a
 * condition reads) is looked past, with the conditions.
 */
function certainTargetAfter(steps: WorkflowDocument['steps'], index: number): string | undefined {
  for (const step of steps.slice(index + 1)) {
    if (step.type === 'branch' || (step.type === 'extract' && step.optional === true)) continue
    return 'target' in step ? step.target?.locators[0] : undefined
  }
  return undefined
}

/**
 * A step that opens a page or clicks is done when the NEXT step's target is
 * there — true when the session ran, whether the click changed the page or
 * not, and it makes the run wait for pages that fill in slowly. (The
 * recorder's own checks are too strict after a click — "the clicked element
 * is still present" is false on another page — and too weak after opening
 * one: an error page has a body too.)
 *
 * A field with several captions may be missing, and which caption a page has is not known before: then the read itself
 * waits for any of them.
 */
export function withNextTargetExpects(doc: WorkflowDocument): WorkflowDocument {
  return {
    ...doc,
    steps: doc.steps.map((step, index) => {
      if (hasSeveralCaptions(step)) return { ...step, expect: { ...step.expect, timeoutMs: SEVERAL_CAPTIONS_WAIT_MS } }
      if (step.type !== 'click' && step.type !== 'navigate') return step
      const next = doc.steps[index + 1]
      const nextTarget = next !== undefined && 'target' in next ? next.target?.locators[0] : undefined
      // A value that may be missing is missing on some pages: a later one that every page has is the better sign.
      const mayLack = step.type === 'click' && next?.type === 'extract' && next.optional === true
      const locator = next !== undefined && hasSeveralCaptions(next) ? undefined : mayLack ? (certainTargetAfter(doc.steps, index) ?? nextTarget) : nextTarget
      if (locator === undefined && step.type === 'navigate') return step
      // Another site may open slowly after the click: wait longer than the default.
      return { ...step, expect: { elementPresent: locator ?? 'css=body', timeoutMs: NEXT_TARGET_WAIT_MS } }
    }),
  }
}

/** The goal-log view of one recording step (the done gate reads this shape). */
export function goalLogStepOf(step: RecordingStep): { type: string; set?: string; expectMime?: string } {
  const set = step.type === 'extract' ? (step.set as string | undefined) : undefined
  const expectMime = step.type === 'download' && step.expect !== undefined ? step.expect.mime : undefined
  return { type: step.type, ...(set !== undefined ? { set } : {}), ...(expectMime !== undefined ? { expectMime } : {}) }
}

/** True when the kind acts on an element (locators required). */
export function needsLocators(kind: string): boolean {
  return LOCATOR_STEP_KINDS.has(kind)
}

const STEP_VERBS: Readonly<Record<string, string>> = {
  navigate: 'Open',
  click: 'Click',
  type: 'Type into',
  select: 'Choose in',
  check: 'Tick',
  extract: 'Read',
  download: 'Download',
  save_page: 'Save the page',
  wait_for: 'Wait for',
}

/**
 * One confirmed log step in plain words for the "What next?" list: the
 * action and the name of what it acted on (masked page text, as the outline
 * shows it). Never the locators.
 */
export function stepLineOf(step: RecordingStep): string {
  if (step.capture.pages !== undefined) return 'On to the next result pages'
  if (step.capture.condition !== undefined) {
    const condition = toCondition(step.id, step.capture.condition)
    const sentence = conditionSentence(condition)
    return condition.otherwise === 'path' ? `If ${sentence}` : `Go on only if ${sentence}`
  }
  if (step.capture.conditionOf !== undefined) return 'Read a further value for the condition'
  if (step.type === 'collect') return `Save a row for each item to “${step.saveAs}”`
  const verb = STEP_VERBS[step.type] ?? step.type
  const name = step.capture.a11y?.name
  const base = name !== undefined && name !== '' ? `${verb} “${name}”` : step.type === 'navigate' ? `${verb} a page` : verb
  return step.capture.each !== undefined ? `${base} (for each item)` : step.capture.endsEach === true ? 'Back to the list' : base
}
