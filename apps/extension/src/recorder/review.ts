/**
 * Pure review/review-screen logic for recordings (tasks 2.6, 2.8, 2.9, 3.1,
 * 3.2, 3.3 of add-recorder): which steps need the effect question, whether a
 * step's captured structure is ambiguous (the screenshot-consent gate),
 * mark-as-input validation, masked-value detection and the record-start
 * form validation. Everything the RecordingReview and RecordSection
 * components show or refuse is decided HERE so vitest can pin it in plain
 * Node — the components stay thin renderers over these answers.
 *
 * No react, no `chrome.*`, no messaging.
 */

import { matchesMoneyWording } from './moneyWording'
import {
  ACTING_STEP_TYPES,
  INPUT_TYPES,
  hostnamePattern,
  identifierPattern,
  type CaptureMeta,
  type RecordingDocument,
  type RecordingStep,
  type WorkflowStep,
} from '@bwa/workflow-schema'

/* ------------------------------------------------------------------ */
/* The exact screen texts (kept here so tests pin what users read)     */
/* ------------------------------------------------------------------ */

/** Task 3.1: the effect question, asked once per data-sent step without an answer. */
export const EFFECT_QUESTION = 'This action made the page send data. Does it change anything, or only show results?'

/** The same question for a step asked about only because its name holds a money word. */
export function effectQuestionFor(step: RecordingStep): string {
  if (step.capture.dataSent === true) return EFFECT_QUESTION
  return `“${step.capture.a11y?.name ?? ''}” sounds like it has to do with money. Does it change anything, or only show results?`
}

/** Task 3.3: the money lock notice shown INSTEAD of the question on money steps. */
export const MONEY_LOCK_NOTICE =
  'This is a payment button, so it is a money-moving action — version 1 cannot repeat it, and the read-only answer is not available.'

/** Task 2.9: the screenshot consent prompt, shown only when the structure is ambiguous. */
export const SCREENSHOT_PROMPT = 'Capture a masked screenshot of this page? (only the structure is unclear)'

/** Task 2.9: what a captured step shows instead of the prompt. */
export const SCREENSHOT_CAPTURED = 'screenshot captured'

/* ------------------------------------------------------------------ */
/* Effect question (tasks 3.1 / 3.2 / 3.3)                             */
/* ------------------------------------------------------------------ */

/**
 * True when the step must render the effect question: the data-sent
 * heuristic fired or the own name of something that is no link holds a money
 * word (add-ai-judged-steps design decision 5), the step is NOT money-locked (task 3.3 — the question
 * must not offer the read-only answer for money steps, and never renders
 * for them) and the user has not answered yet.
 *
 * This is ALSO the one shared gate predicate (fix task 3.1, design
 * decision 3 of fix-offline-and-recorder-review): `draftBlockers`
 * (recorder/draft.ts) and `refuseNonReadOnly` (host/replay.ts) both refuse
 * through it, so the draft/replay gate and the question on the review
 * screen are decided by the SAME function and can never disagree — a step
 * that is never asked can never be blocked for not answering, and a step
 * that is asked can never pass as read-only unanswered.
 */
export function needsEffectAnswer(step: RecordingStep): boolean {
  if (step.capture.moneyLocked === true || step.capture.effectAnswer !== undefined) return false
  return step.capture.dataSent === true || soundsLikeMoney(step)
}

/**
 * An acting step whose own name holds a money word of the wide list, with
 * nobody having said yet that it only reads. The builder settles `effect`
 * itself: there the AI judged the step and the user confirmed it.
 */
export function soundsLikeMoney(step: RecordingStep): boolean {
  if (!(ACTING_STEP_TYPES as readonly string[]).includes(step.type) || step.capture.effect !== undefined) return false
  const a11y = step.capture.a11y
  return a11y?.role !== 'link' && matchesMoneyWording([a11y?.name ?? ''])
}

/* ------------------------------------------------------------------ */
/* Screenshot consent (task 2.9)                                       */
/* ------------------------------------------------------------------ */

/**
 * Structure ambiguity (task 2.9): EVERY locator candidate matched something
 * other than exactly one element at capture time (`matches !== 1` — zero or
 * several), so replaying the step cannot rely on a unique candidate. That —
 * and only that — is when the masked screenshot may be offered.
 */
export function isStructureAmbiguous(capture: CaptureMeta): boolean {
  return capture.locators.every((candidate) => candidate.matches !== 1)
}

/** True when the screenshot consent may be offered: ambiguous AND not yet captured. */
export function needsScreenshot(step: RecordingStep): boolean {
  return step.capture.screenshot === undefined && isStructureAmbiguous(step.capture)
}

/* ------------------------------------------------------------------ */
/* Masked values and mark-as-input (task 2.8)                          */
/* ------------------------------------------------------------------ */

/**
 * True when a stored value is MASKED: it starts with a `{{name}}`
 * placeholder (design decision 6 masks every captured value before
 * storage). Only masked values can be marked as inputs.
 */
export function isMaskedValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.startsWith('{{')
}

export type MarkInputValidation = { ok: true } | { ok: false; error: string }

/**
 * Validates a mark-as-input edit BEFORE the panel sends
 * `recorder-update-step { markInput }`: the placeholder name must be
 * placeholder-safe (`identifierPattern`), the type must be one of the
 * schema's INPUT_TYPES, and the control is FORBIDDEN on money-locked steps
 * (task 3.3 — a money step cannot be turned into a repeating input;
 * version 1 cannot repeat it anyway).
 */
export function validateMarkInput(step: RecordingStep, name: string, type: string): MarkInputValidation {
  if (step.capture.moneyLocked === true) {
    return { ok: false, error: MONEY_LOCK_NOTICE }
  }
  if (!identifierPattern.test(name)) {
    return {
      ok: false,
      error: 'Placeholder names use letters, digits and underscore, starting with a letter or underscore (e.g. month_1).',
    }
  }
  if (!(INPUT_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `"${type}" is not a supported input type (${INPUT_TYPES.join(', ')}).` }
  }
  return { ok: true }
}

/* ------------------------------------------------------------------ */
/* Record-start form (task 2.1, panel part)                            */
/* ------------------------------------------------------------------ */

/**
 * Normalizes what the user typed into the origin field: surrounding
 * whitespace gone, an accidentally pasted scheme and path stripped, domain
 * lowercased (the schema's domains are lowercase hostnames). Returns the
 * bare hostname shape for `hostnamePattern` to judge.
 */
export function normalizeRecordHost(raw: string): string {
  let host = raw.trim().toLowerCase()
  // Tolerate a pasted URL: strip scheme and everything after the host.
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  const slash = host.search(/[/?#]/)
  if (slash !== -1) host = host.slice(0, slash)
  host = host.replace(/\.+$/, '')
  return host
}

export type RecordFormValidation =
  | { ok: true; host: string; name: string }
  | { ok: false; error: string }

/** Port-less hostnames only: the schema's `hostnamePattern` is the judge. */
function isHostnameShape(host: string): boolean {
  return hostnamePattern.test(host)
}

/**
 * Validates the record form BEFORE the click's permission request: the
 * origin must be a bare hostname shape (the grant and the recording's
 * `domains` are hostname-based) and the workflow name must be non-empty.
 */
export function validateRecordForm(rawHost: string, rawName: string): RecordFormValidation {
  const host = normalizeRecordHost(rawHost)
  if (host === '') {
    return { ok: false, error: 'Enter the site to record on, e.g. portal.supplier.example.' }
  }
  if (!isHostnameShape(host)) {
    return {
      ok: false,
      error: `"${host}" is not a bare hostname (lowercase, no port, no path) — e.g. portal.supplier.example.`,
    }
  }
  const name = rawName.trim()
  if (name === '') {
    return { ok: false, error: 'Give the workflow a name before recording.' }
  }
  return { ok: true, host, name }
}

/** The per-scheme origin pair a granted recording needs (lib/approval.ts convention). */
export function recordOriginPair(host: string): string[] {
  return [`http://*.${host}/*`, `https://*.${host}/*`]
}

/* ------------------------------------------------------------------ */
/* Effect answers on the approval screen (task 3.2)                    */
/* ------------------------------------------------------------------ */

/**
 * The per-step effect information the approval screen can annotate a draft
 * step with, taken from the recording's capture meta: whether the page sent
 * data, the user's answer to the effect question, and the money lock.
 * Absent fields mean "not captured" (JSON-plain, nothing guessed).
 */
export interface StepEffectInfo {
  /** The user's answer to the effect question (task 3.1), when given. */
  answer?: 'changes' | 'show-only'
  /** A clear payment button locked the effect to `write` (task 3.3). */
  moneyLocked?: boolean
  /** The data-sent heuristic fired while this step was captured (task 2.5). */
  dataSent?: boolean
  /** The AI that built the workflow answered for the user. */
  byAi?: boolean
}

/** Recording step id → the step's effect info (task 3.2). */
export type EffectByStep = Record<string, StepEffectInfo>

/** Builds the step-id-keyed map from a recording's capture meta (task 3.2). */
export function effectByStepFromRecording(recording: Pick<RecordingDocument, 'steps'>): EffectByStep {
  const map: EffectByStep = {}
  for (const step of recording.steps) {
    const info: StepEffectInfo = {}
    if (step.capture.effectAnswer !== undefined) info.answer = step.capture.effectAnswer
    if (step.capture.moneyLocked === true) info.moneyLocked = true
    if (step.capture.dataSent === true) info.dataSent = true
    if (step.capture.answeredBy === 'ai') info.byAi = true
    map[step.id] = info
  }
  return map
}

/* ------------------------------------------------------------------ */
/* Unsettled effect steps (add-readiness-check task 3.4, decision 7)    */
/* ------------------------------------------------------------------ */

/**
 * The acting steps that still lack an effect answer (task 3.4, design
 * decision 7): for a recording-origin workflow the recorder's per-step
 * effect answers ARE the confirmation, and a recorded step that never sent
 * data never needed one — both are settled. A step the recording does not
 * cover (added later by hand or by an AI edit) needs the one-tap "only
 * shows results" confirmation; so does a recorded data-sent step whose
 * question was never answered. Pure over the document's steps, the
 * recording's answers and the stored confirmations — the readiness view
 * renders the result, the store persists the taps.
 */
export function unsettledEffectSteps(steps: readonly WorkflowStep[], recorded: EffectByStep, confirmedStepIds: ReadonlySet<string>): string[] {
  const unsettled: string[] = []
  for (const step of steps) {
    if (!(ACTING_STEP_TYPES as readonly string[]).includes(step.type)) continue
    if (confirmedStepIds.has(step.id)) continue
    const info = recorded[step.id]
    if (info === undefined) {
      unsettled.push(step.id) // not part of the recording: no recorded answer exists
      continue
    }
    const answered = info.answer !== undefined || info.moneyLocked === true || info.dataSent !== true
    if (!answered) unsettled.push(step.id)
  }
  return unsettled
}

/**
 * The honest annotation line for one step on the approval screen (task
 * 3.2), or null when there is nothing to say: no map (approvals opened from
 * the workflow list), no entry for the step, or a step where nothing was
 * sent and nothing was asked. The money lock wins over an answer — money steps never carry one.
 */
export function effectAnnotationFor(stepId: string, map: EffectByStep | undefined): string | null {
  const info = map?.[stepId]
  if (info === undefined) return null
  if (info.moneyLocked === true) return MONEY_LOCK_NOTICE
  // Nobody was asked: the AI that built the workflow did not call it a change.
  if (info.byAi === true && info.dataSent === true) return 'This step sent data to the site while the AI built the workflow. Check that it changes nothing.'
  if (info.dataSent !== true) {
    if (info.answer === undefined) return null
    return info.answer === 'changes' ? 'You answered: this action changes something.' : 'You answered: this action only shows results.'
  }
  if (info.answer === 'changes') return 'The page sent data when this ran — you answered: this action changes something.'
  if (info.answer === 'show-only') return 'The page sent data when this ran — you answered: this action only shows results.'
  return 'The page sent data when this ran — the effect question is unanswered.'
}
