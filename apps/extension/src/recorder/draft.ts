/**
 * Draft creation from a recording (task 4.3 of add-recorder; design.md
 * decisions 7, 9, 10; spec "A recording becomes a draft version on the
 * device"). PURE + one injected lookup: no storage, no messaging, no
 * `chrome.*` — the background's `recorder-create-draft` handler wires the
 * device-only mapping store in as `mappingLookup` and imports the returned
 * document itself (via `importWorkflow`); this module NEVER imports.
 *
 * What version 1 allows shapes every decision here:
 *
 * - MONEY/WRITE/UNANSWERED REFUSAL (spec "Pay button"; fix task 3.1): a
 *   step whose capture effect is `write`, whose money wording locked it
 *   (`moneyLocked`), which the user answered "changes", or which sent data
 *   with the effect question UNANSWERED refuses the draft — version 1
 *   cannot repeat an action that changes anything, and an unanswered
 *   question is not a "no". The refusal TELLS the user this.
 * - EXPECT SYNTHESIS: `validateWorkflow` requires `expect` on page steps
 *   (EXPECT_MISSING) and `effect` on acting steps (EFFECT_MISSING);
 *   recordings carry neither (validate.ts deliberately skips those passes —
 *   capture records what happened, it does not declare a plan). The
 *   synthesized expectations are HONEST: each was true at capture time.
 *   Verified against the interpreter before choosing:
 *   - `textVisible` — substring match on visible text (machine.ts);
 *   - `fieldEquals` — SOME visible field carries the value; placeholders in
 *     it resolve at run time (machine.ts `interpolateOr`);
 *   - `elementPresent` — resolved through the SAME ranked-locator machinery
 *     as target locators (content/inpageCore.ts `resolveLocator`), so any
 *     captured candidate string (`css=…` included) is a valid presence
 *     check, hidden elements counting (includeHidden).
 * - VALUES (design decisions 6/7): every captured value is masked into
 *   `{{name}}` at storage time. A WHOLE `{{name}}` value the user MARKED as
 *   an input (`capture.valueInput === name`) stays the placeholder — the
 *   recording declares the typed input. Every OTHER placeholder is inlined
 *   from the mapping store (the raw captured value); an inlined value that
 *   still contains `{{` refuses — it would break placeholder validation.
 * - SIGN-IN (task 2.10, design decision 10): when capture suspended for a
 *   sign-in, the draft PREPENDS the post-sign-in check with
 *   `onFail: 'request_sign_in'` — a missing session raises a sign-in
 *   request exactly like a workflow run.
 * - INPUTS: declared inputs keep their type (marked month inputs stay
 *   `month` — time-relative resolution already works) and gain
 *   `default: <captured value>` from the mapping entry, so the draft
 *   replays with what was recorded; the pilot edits defaults by hand.
 * - ITEM STEP (add-readiness-check task 4.3): when the draft has a
 *   `download` step, `cases.item` PRE-FILLS with the LAST one — the step
 *   that picks the item to fetch. The two standing questions
 *   (`nothingFound`/`several`) stay UNSET on purpose: the user answers
 *   them in the side panel's readiness view, where each answer is
 *   explained. No download step → no `cases` at all (the field is
 *   optional in schema 1).
 *
 * The finished document runs through `validateWorkflow` — the one validator
 * the interpreter re-runs — so failures surface HERE as named errors,
 * never as a doomed version.
 */

import {
  validateWorkflow,
  type CaptureMeta,
  type Expectations,
  type InputType,
  type RecordingDocument,
  type RecordingStep,
  type WorkflowDocument,
  type WorkflowStep,
} from '@bwa/workflow-schema'
import { MONEY_LOCK_NOTICE, needsEffectAnswer } from './review'

/** One captured value in the device-only mapping store (design decision 6). */
export type DraftMappingEntry = { value: string; type: InputType }

/** workflowId → placeholder name → captured value (the mapping store's record). */
export type DraftMappingRecord = Record<string, DraftMappingEntry>

/** The seam the background wires to the device-only mapping store (decision 6). */
export type DraftMappingLookup = (workflowId: string) => Promise<DraftMappingRecord>

export type DraftResult =
  | { ok: true; doc: WorkflowDocument }
  | { ok: false; errors: string[] }

/* ------------------------------------------------------------------ */
/* Refusals: what version 1 cannot repeat (spec "Pay button")          */
/* ------------------------------------------------------------------ */

/**
 * The honest refusal, one message per offending step: a capture effect of
 * `write`, a money-wording lock, a "changes" answer, or a data-sent step
 * whose effect question is still UNANSWERED (fix task 3.1 — without the
 * answer the step would sneak into the draft as `effect: 'read'`, counting
 * as read-only when nobody said so) all block the draft. The unanswered
 * case is decided by the SAME predicate the review screen asks with
 * (`needsEffectAnswer`, design decision 3 of fix-offline-and-recorder-
 * review), so the gate and the question cannot disagree. Exported so the
 * review screen can preview the refusal with the same words the create
 * attempt will report.
 */
export function draftBlockers(recording: RecordingDocument): string[] {
  const errors: string[] = []
  for (const step of recording.steps) {
    const capture = step.capture
    if (capture.moneyLocked === true) {
      errors.push(
        `Step "${step.id}" is a money-moving action (${captureContextWords(capture)}) — ${MONEY_LOCK_NOTICE} The draft is refused: this workflow cannot include this action in version 1.`,
      )
    } else if (capture.effect === 'write') {
      errors.push(
        `Step "${step.id}" changes the page (its captured effect is "write") — version 1 cannot repeat it, so this workflow cannot include this action and the draft is refused.`,
      )
    } else if (capture.effectAnswer === 'changes') {
      errors.push(
        `Step "${step.id}" changes the page (you answered "changes") — version 1 cannot repeat it, so this workflow cannot include this action and the draft is refused.`,
      )
    } else if (needsEffectAnswer(step)) {
      errors.push(
        step.capture.dataSent !== true
          ? `Step "${step.id}" (${captureContextWords(capture)}) sounds like it has to do with money, but the effect question is unanswered — answer whether this action changes anything on the review screen first; the draft is refused until it is answered.`
          : `Step "${step.id}" made the page send data but the effect question is unanswered — answer whether this action changes anything on the review screen first; the draft is refused until it is answered.`,
      )
    }
  }
  return errors
}

/** Short capture context for refusal messages: what the user clicked/typed. */
function captureContextWords(capture: CaptureMeta): string {
  const name = capture.a11y?.name
  return name !== undefined && name !== '' ? `"${name}"` : (capture.locators[0]?.locator ?? 'captured action')
}

/* ------------------------------------------------------------------ */
/* Value inlining (design decisions 6/7)                               */
/* ------------------------------------------------------------------ */

const WHOLE_PLACEHOLDER_PATTERN = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/
const ANY_PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

/**
 * One captured string as the draft carries it. A WHOLE `{{name}}` the user
 * marked as an input stays the placeholder (it resolves at run time);
 * every other placeholder is inlined from the mapping record. An inlined
 * value that still contains `{{` pushes an error — it would break
 * placeholder validation, and a half-constant template is never honest.
 */
function inlineValue(
  raw: string,
  capture: CaptureMeta,
  mapping: DraftMappingRecord,
  stepId: string,
  field: string,
  errors: string[],
): string {
  if (!raw.includes('{{')) return raw
  const whole = WHOLE_PLACEHOLDER_PATTERN.exec(raw)
  if (whole !== null && whole[1] !== undefined && capture.valueInput === whole[1]) return raw

  const before = errors.length
  const inlined = raw.replace(ANY_PLACEHOLDER_PATTERN, (match: string, name: string) => {
    const entry = mapping[name]
    if (entry === undefined) {
      errors.push(
        `Step "${stepId}" ${field}: placeholder {{${name}}} has no captured value on this device, and only a value marked as an input can stay a placeholder in a draft.`,
      )
      return match
    }
    return entry.value
  })
  if (errors.length === before && inlined.includes('{{')) {
    errors.push(
      `Step "${stepId}" ${field}: the captured value contains "{{" after inlining — it would break placeholder validation, so the draft is refused.`,
    )
  }
  return inlined
}

/* ------------------------------------------------------------------ */
/* Expect synthesis (validateWorkflow requires it on page steps)       */
/* ------------------------------------------------------------------ */

/** First CSS candidate whose capture-time match count is exactly 1, else the first CSS candidate. */
function cssCandidate(capture: CaptureMeta): string | null {
  const css = capture.locators.filter((candidate) => candidate.locator.startsWith('css='))
  const unique = css.find((candidate) => candidate.matches === 1)
  return (unique ?? css[0])?.locator ?? null
}

/**
 * A presence check from the captured candidates: the CSS candidate first
 * (the contract's chain), else the first candidate that matched exactly one
 * element at capture time, else the first candidate. Honest either way —
 * `elementPresent` resolves through the same ranked-locator machinery as
 * target locators (inpageCore.ts), so every candidate class is a real
 * existence check against the captured page.
 */
function presenceExpect(capture: CaptureMeta): Expectations {
  const css = cssCandidate(capture)
  if (css !== null) return { elementPresent: css }
  const unique = capture.locators.find((candidate) => candidate.matches === 1)
  const first = capture.locators[0]
  // Unreachable: captureMetaSchema requires at least one candidate.
  if (first === undefined) return {}
  return { elementPresent: (unique ?? first).locator }
}

/**
 * The honest expectation for one recorded action — satisfied at capture
 * time (task 4.3). navigate → the captured page title; click → presence of
 * the captured CSS candidate; type → the (masked) typed value; select and
 * check → the selected/checked value. A value-less acting step falls back
 * to presence of its target. These four kinds are everything the capture
 * produces (captureTypes.ts); the remaining vocabulary cannot occur in a
 * recording and gets the replay path's empty expectation (machine.ts treats
 * "no declared checks" as pass-through), so the refusal branch the design
 * worries about is unreachable for captured steps.
 */
export function synthesizeExpect(step: RecordingStep): Expectations {
  const value = step.type === 'type' || step.type === 'select' || step.type === 'check' ? step.value : undefined
  return expectFor(step.type, value, step.capture)
}

/** The expectation for one action, given its FINAL type/value/capture. */
function expectFor(type: RecordingStep['type'], value: string | undefined, capture: CaptureMeta): Expectations {
  switch (type) {
    case 'navigate':
      return capture.title !== undefined && capture.title !== ''
        ? { textVisible: capture.title }
        : { elementPresent: 'css=body' }
    case 'click':
      return presenceExpect(capture)
    case 'type':
    case 'select':
    case 'check':
      return value !== undefined && value !== '' ? { fieldEquals: value } : presenceExpect(capture)
    default:
      // Not produced by capture (captureTypes.ts); same convention as the
      // replay doc (host/replay.ts): an empty expectation is honest here.
      return {}
  }
}

/** The recording step minus its capture metadata (the draft's step body). */
function stepWithoutCapture(step: RecordingStep): WorkflowStep {
  const rest = { ...step }
  delete (rest as { capture?: CaptureMeta }).capture
  return rest
}

/* ------------------------------------------------------------------ */
/* Item-step pre-fill (add-readiness-check task 4.3)                    */
/* ------------------------------------------------------------------ */

/**
 * The step id `cases.item` PRE-FILLS with, or undefined when the draft has
 * no download step: the LAST `download` step — the one that picks the item
 * to fetch (a recording captures actions in order, so the last download is
 * the item itself, earlier downloads being intermediate files). Pure so
 * vitest pins the choice; the standing questions stay unanswered here —
 * the readiness view asks them.
 */
export function prefillItemStepId(steps: readonly WorkflowStep[]): string | undefined {
  let last: string | undefined
  for (const step of steps) {
    if (step.type === 'download') last = step.id
  }
  return last
}

/** One draft step: capture stripped, value inlined where needed, effect + expect synthesized. */
function draftStep(step: RecordingStep, mapping: DraftMappingRecord, errors: string[]): WorkflowStep {
  const capture = step.capture
  let out: WorkflowStep = stepWithoutCapture(step)

  // Values (and captured strings on the placeholder scan surfaces) inline
  // from the mapping unless the whole value is a MARKED placeholder.
  if (out.type === 'navigate') {
    const url = inlineValue(out.url, capture, mapping, step.id, 'url', errors)
    if (url !== out.url) out = { ...out, url }
  }
  if (out.type === 'type' || out.type === 'select' || out.type === 'check') {
    if (out.value !== undefined) {
      const value = inlineValue(out.value, capture, mapping, step.id, 'value', errors)
      if (value !== out.value) out = { ...out, value }
    }
  }
  if (out.type === 'download' || out.type === 'save_page') {
    if (out.saveAs !== undefined) {
      const saveAs = inlineValue(out.saveAs, capture, mapping, step.id, 'saveAs', errors)
      if (saveAs !== out.saveAs) out = { ...out, saveAs }
    }
  }

  // A saved row is not a page step: it has no expected result and no effect.
  if (out.type === 'collect' || out.type === 'tab') return out

  // Acting steps (click/type/select/check/download) must declare their
  // effect (EFFECT_MISSING); everything the refusals rejected would have
  // been a write, so the draft's surviving actions are read.
  if (out.type === 'click' || out.type === 'type' || out.type === 'select' || out.type === 'check' || out.type === 'download') {
    out = { ...out, effect: 'read' }
  }

  const expect = expectFor(out.type, out.type === 'type' || out.type === 'select' || out.type === 'check' ? out.value : undefined, capture)
  return { ...out, expect } as WorkflowStep
}

/* ------------------------------------------------------------------ */
/* The entry point                                                     */
/* ------------------------------------------------------------------ */

/**
 * Builds the draft workflow document from a recording (task 4.3). Never
 * imports or stores anything: the background's handler imports the returned
 * document via `importWorkflow` after an `ok` result. All refusals are
 * honest strings naming the step and the reason.
 */
export async function createDraftFromRecording(recording: RecordingDocument, mappingLookup: DraftMappingLookup): Promise<DraftResult> {
  // Version-1 refusals first (spec "Pay button"): money/write/changes steps.
  const blockers = draftBlockers(recording)
  if (blockers.length > 0) return { ok: false, errors: blockers }

  if (recording.steps.length === 0) {
    return { ok: false, errors: [`The recording "${recording.name}" captured no steps; there is nothing to turn into a workflow.`] }
  }

  // Sign-in preamble (task 2.10, design decision 10): the draft must START
  // with the post-sign-in check. A captured step already named
  // sign-in-check would collide (DUPLICATE_STEP_ID) — refuse honestly.
  let signInPreamble: WorkflowStep | null = null
  if (recording.signInSuspended === true) {
    const postSignInUrl = recording.postSignInUrl
    if (postSignInUrl === undefined || postSignInUrl === '') {
      return {
        ok: false,
        errors: [
          `The recording "${recording.name}" suspended capture for a sign-in but stores no post-sign-in URL; the draft cannot start with the signed-in check.`,
        ],
      }
    }
    if (recording.steps.some((step) => step.id === 'sign-in-check')) {
      return {
        ok: false,
        errors: [`The recording "${recording.name}" already has a step named "sign-in-check"; the sign-in preamble cannot be added.`],
      }
    }
    const postSignInTitle = recording.postSignInTitle
    signInPreamble = {
      id: 'sign-in-check',
      type: 'navigate',
      url: postSignInUrl,
      expect:
        postSignInTitle !== undefined && postSignInTitle !== ''
          ? { textVisible: postSignInTitle }
          // Honest minimal check, verified: elementPresent resolves through
          // the ranked-locator machinery (inpageCore.ts) and css=body is a
          // valid css locator — the signed-in page exists.
          : { elementPresent: 'css=body' },
      onFail: 'request_sign_in',
    }
  }

  const mapping = await mappingLookup(recording.workflowId)

  const errors: string[] = []
  const steps: WorkflowStep[] = []
  if (signInPreamble !== null) {
    steps.push(signInPreamble)
  }
  for (const step of recording.steps) {
    steps.push(draftStep(step, mapping, errors))
  }
  if (errors.length > 0) return { ok: false, errors }

  // Declared inputs keep their type (marked month inputs stay `month`) and
  // gain the captured value as the default: the draft replays with what was
  // recorded; the pilot edits defaults by hand (task 4.3).
  const inputs: WorkflowDocument['inputs'] = {}
  for (const [name, input] of Object.entries(recording.inputs)) {
    const entry = mapping[name]
    inputs[name] = entry === undefined ? { ...input } : { ...input, default: entry.value }
  }

  // Item-step pre-fill (add-readiness-check task 4.3): `cases.item` points
  // at the LAST download step, when there is one. `nothingFound`/`several`
  // stay unset — the readiness view asks those two standing questions, so
  // the answers are given with the explanation next to them.
  const itemStepId = prefillItemStepId(steps)
  const candidate: WorkflowDocument = {
    id: recording.workflowId,
    schema: '1.0',
    version: 1,
    name: recording.name,
    kind: 'fetch',
    permissions: { domains: recording.domains, writes: false },
    inputs,
    steps,
    ...(itemStepId !== undefined ? { cases: { item: itemStepId } } : {}),
  }
  const validation = validateWorkflow(candidate)
  if (!validation.ok) {
    return {
      ok: false,
      errors: validation.errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`),
    }
  }
  return { ok: true, doc: validation.doc }
}
