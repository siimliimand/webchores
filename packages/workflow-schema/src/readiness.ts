import { extractPlaceholderNames } from './interpolate'
import { NOTHING_FOUND_ANSWERS, SEVERAL_ANSWERS } from './render'
import { ACTING_STEP_TYPES, type WorkflowDocument, type WorkflowStep } from './schema'

/**
 * The readiness gate (task 1.2 of add-readiness-check): ready when a FIXED
 * list of checks passes, never when something looks confident.
 *
 * Pure and deterministic: the only inputs are the workflow document (what the
 * version declares) and the stored per-version evidence (what has been proven
 * by running it — design decision 5 of add-readiness-check: a new version
 * starts with no evidence, because the criteria describe THIS document). No
 * storage, no clock, no AI — the side panel renders whatever this returns.
 *
 * Statuses, per criterion: `pass` (checked and good), `fail` (checked and not
 * good — the document or the evidence contradicts the criterion) and `missing`
 * (not checkable yet — an answer or a run has not happened). A pending item is
 * `missing`, never `fail`: the checklist separates "wrong" from "not yet
 * answered" so the fix is obvious.
 *
 * The report lists SEVEN lines: the proposal's six buckets read out one by
 * one, with the empty and several cases split (each has its own standing
 * question and its own fix) and the two-trial rule as its own line (its fix is
 * running a trial, not answering a question).
 */

export type ReadinessStatus = 'pass' | 'fail' | 'missing'

export type ReadinessItemId =
  | 'inputs-named'
  | 'results-defined'
  | 'effects-settled'
  | 'empty-case-answered'
  | 'several-case-answered'
  | 'replay-passed'
  | 'trials-confirmed'

export interface ReadinessItem {
  id: ReadinessItemId
  /** The short plain-language name the readiness view shows. */
  label: string
  status: ReadinessStatus
  /** What was checked and what to do about it, in plain language. */
  reason: string
}

export interface ReadinessReport {
  /** True only when EVERY item passes. */
  ready: boolean
  items: ReadinessItem[]
}

/**
 * The stored self-test result for one version (task 3.2 stores it; this
 * module only reads it). Absent means the self-test has not run for this
 * version yet.
 */
export interface SelfTestEvidence {
  outcome: 'pass' | 'fail'
  /** The first step and check that differed, as stored by the self-test. */
  firstMismatch?: string
}

/** One trial run on other input values, with the user's answer stored. */
export interface TrialEvidence {
  /** The input values this trial ran with, e.g. `{ month: "2026-08" }`. */
  inputs: Record<string, string>
  /** True when the user confirmed the result was the right one. */
  confirmed: boolean
}

/**
 * The evidence stored against one (workflow, version): the self-test result,
 * the effect confirmations for steps without a recorded answer (design
 * decision 7), the trial-run confirmations and the "there are no other items"
 * answer (teaching-loop spec: the two-more-items criterion passes after two
 * confirmed trials OR the no-other-items answer). Everything optional — a new
 * version carries none of it.
 */
export interface ReadinessEvidence {
  selfTest?: SelfTestEvidence
  /** Ids of steps whose "only shows results" confirmation is stored for this version. */
  effectConfirmedStepIds?: readonly string[]
  /** Trial runs on other inputs, each with the user's confirmation. */
  trials?: readonly TrialEvidence[]
  /** True when the user recorded that no other items exist for this workflow. */
  noOtherItems?: boolean
}

// ---------------------------------------------------------------------------
// Document helpers
// ---------------------------------------------------------------------------

type ActingStep = Extract<WorkflowStep, { type: (typeof ACTING_STEP_TYPES)[number] }>

function isActingStep(step: WorkflowStep): step is ActingStep {
  return (ACTING_STEP_TYPES as readonly string[]).includes(step.type)
}

/** The step `cases.item` names, or undefined when the document names none. */
function itemStepOf(doc: WorkflowDocument): WorkflowStep | undefined {
  const id = doc.cases?.item
  if (id === undefined) return undefined
  return doc.steps.find((step) => step.id === id)
}

/**
 * The placeholder names an item step (download, extract or click) can need at
 * run time — the same surfaces the placeholder pass in `validate.ts` scans for
 * these step types. Locators are literal text and `extract.set` is an output,
 * so neither is a needed input.
 */
function itemStepPlaceholders(step: WorkflowStep): string[] {
  const names: string[] = []
  const collect = (value: string | undefined): void => {
    for (const name of value === undefined ? [] : extractPlaceholderNames(value)) {
      if (!names.includes(name)) names.push(name)
    }
  }
  if (step.type === 'download') collect(step.saveAs)
  const target = 'target' in step ? step.target : undefined
  if (target?.within !== undefined) collect(target.within.containsText)
  const expect = 'expect' in step ? step.expect : undefined
  if (expect !== undefined) {
    collect(expect.textVisible)
    collect(expect.fieldEquals)
    collect(expect.elementPresent)
  }
  return names
}

/**
 * The names the item step may resolve placeholders against: declared inputs
 * plus variables set by EARLIER transform/extract steps — the same rule the
 * placeholder pass in `validate.ts` applies, so readiness never fails a
 * document the validator accepts.
 */
function namesAvailableBefore(doc: WorkflowDocument, itemIndex: number): Set<string> {
  const available = new Set(Object.keys(doc.inputs))
  doc.steps.slice(0, itemIndex).forEach((step) => {
    if (step.type === 'transform') available.add(step.set)
    if (step.type === 'extract' && step.set !== undefined) available.add(step.set)
  })
  return available
}

/** The item step's position, or -1 when `cases.item` names no step in the list. */
function itemStepIndex(doc: WorkflowDocument): number {
  const id = doc.cases?.item
  if (id === undefined) return -1
  return doc.steps.findIndex((step) => step.id === id)
}

/** "month \"2026-08\", label \"Q3\"" — names a trial run in reasons and reports. */
function describeTrialInputs(inputs: Record<string, string>): string {
  const parts = Object.keys(inputs)
    .sort()
    .map((name) => `${name} "${inputs[name]}"`)
  return parts.length === 0 ? 'no input values' : parts.join(', ')
}

// ---------------------------------------------------------------------------
// The criteria
// ---------------------------------------------------------------------------

/**
 * 1. Inputs named: every value the item step interpolates resolves to a
 * declared input or an earlier variable — the run then knows what to ask for
 * before it starts.
 */
function inputsNamedItem(doc: WorkflowDocument): ReadinessItem {
  const label = 'Inputs named'
  if (doc.cases?.item === undefined) {
    return {
      id: 'inputs-named',
      label,
      status: 'missing',
      reason:
        'No item step is named yet; set cases.item to the download, extract or click step that picks the item to fetch.',
    }
  }
  const index = itemStepIndex(doc)
  const step = doc.steps[index]
  if (step === undefined) {
    return {
      id: 'inputs-named',
      label,
      status: 'missing',
      reason: `cases.item names "${String(doc.cases.item)}", but no step with that id exists.`,
    }
  }
  const needed = itemStepPlaceholders(step)
  if (needed.length === 0) {
    return {
      id: 'inputs-named',
      label,
      status: 'pass',
      reason: `Step "${step.id}" needs no input values.`,
    }
  }
  const available = namesAvailableBefore(doc, index)
  const unnamed = needed.filter((name) => !available.has(name))
  if (unnamed.length === 0) {
    return {
      id: 'inputs-named',
      label,
      status: 'pass',
      reason: `Step "${step.id}" uses only named values: ${needed.join(', ')}.`,
    }
  }
  return {
    id: 'inputs-named',
    label,
    status: 'fail',
    reason: `Step "${step.id}" uses values that are not declared: ${unnamed
      .map((name) => `{{${name}}}`)
      .join(', ')}. Declare each as an input.`,
  }
}

/**
 * 2. Results defined: the item step declares what result it waits for (a
 * non-empty `expect`, or a download, which waits for its file), so an empty or broken page cannot pass for a result.
 */
function resultsDefinedItem(doc: WorkflowDocument): ReadinessItem {
  const label = 'Results defined'
  // A collect step is a defined result (add-workflow-memory design decision
  // 10): it fails the run when its list is missing, empty or short of a column.
  const collecting = doc.steps.find((candidate) => candidate.type === 'collect')
  if (collecting !== undefined) {
    return {
      id: 'results-defined',
      label,
      status: 'pass',
      reason: `Step "${collecting.id}" collects rows and fails the run when the list or a column is missing.`,
    }
  }
  if (doc.cases?.item === undefined) {
    return {
      id: 'results-defined',
      label,
      status: 'missing',
      reason:
        'No item step is named yet; set cases.item to the download, extract or click step that picks the item to fetch.',
    }
  }
  const step = itemStepOf(doc)
  if (step === undefined) {
    return {
      id: 'results-defined',
      label,
      status: 'missing',
      reason: `cases.item names "${String(doc.cases.item)}", but no step with that id exists.`,
    }
  }
  const expect = 'expect' in step ? step.expect : undefined
  if (expect !== undefined && Object.keys(expect).length > 0) {
    return {
      id: 'results-defined',
      label,
      status: 'pass',
      reason: `Step "${step.id}" declares what result it waits for.`,
    }
  }
  // A download has its result built in: the step fails unless a file arrives.
  if (step.type === 'download') {
    return {
      id: 'results-defined',
      label,
      status: 'pass',
      reason: `Step "${step.id}" waits for its file and fails when none arrives.`,
    }
  }
  return {
    id: 'results-defined',
    label,
    status: 'fail',
    reason: `Step "${step.id}" does not say what result it waits for; add an expect to the item step.`,
  }
}

/**
 * 3. Effects settled: every acting step has its recorded effect answer, or the
 * steps without one carry a stored "only shows results" confirmation for this
 * version (design decision 7: recorder answers cover recorded steps; steps
 * added later are confirmed one tap at a time).
 */
function effectsSettledItem(doc: WorkflowDocument, evidence: ReadinessEvidence): ReadinessItem {
  const label = 'Effects settled'
  const confirmed = new Set(evidence.effectConfirmedStepIds ?? [])
  const pending: string[] = []
  const declared: string[] = []
  for (const step of doc.steps) {
    if (!isActingStep(step)) continue
    if (step.effect === 'write') {
      return {
        id: 'effects-settled',
        label,
        status: 'fail',
        reason: `Step "${step.id}" declares it writes to the page; this build refuses write steps.`,
      }
    }
    if (step.effect === 'read') {
      declared.push(step.id)
    } else if (confirmed.has(step.id)) {
      declared.push(step.id)
    } else {
      pending.push(step.id)
    }
  }
  if (pending.length === 0) {
    if (declared.length === 0) {
      return {
        id: 'effects-settled',
        label,
        status: 'pass',
        reason: 'There are no acting steps, so no effect answers are needed.',
      }
    }
    return {
      id: 'effects-settled',
      label,
      status: 'pass',
      reason:
        confirmed.size === 0
          ? `Every acting step has its effect answer: ${declared.join(', ')}.`
          : `Every acting step is settled; the steps without a recorded answer were confirmed to only show results: ${[
              ...confirmed,
            ].join(', ')}.`,
    }
  }
  const names = pending.map((id) => `"${id}"`).join(', ')
  return {
    id: 'effects-settled',
    label,
    status: 'missing',
    reason: `Step${pending.length === 1 ? '' : 's'} ${names} ha${pending.length === 1 ? 's' : 've'} no recorded effect answer; confirm in the readiness view that it only shows results.`,
  }
}

/** 4. Empty case answered: the standing nothing-found question has an answer. */
function emptyCaseItem(doc: WorkflowDocument): ReadinessItem {
  const label = 'Empty case answered'
  const answer = doc.cases?.nothingFound
  if (answer === undefined) {
    return {
      id: 'empty-case-answered',
      label,
      status: 'missing',
      reason:
        'The standing question "what if nothing is found?" is not answered yet; answer it in the readiness view.',
    }
  }
  return {
    id: 'empty-case-answered',
    label,
    status: 'pass',
    reason: `Answered: if nothing is found, ${NOTHING_FOUND_ANSWERS[answer]}.`,
  }
}

/** 5. Several case answered: the standing several-match question has an answer. */
function severalCaseItem(doc: WorkflowDocument): ReadinessItem {
  const label = 'Several case answered'
  const answer = doc.cases?.several
  if (answer === undefined) {
    return {
      id: 'several-case-answered',
      label,
      status: 'missing',
      reason:
        'The standing question "what if several match?" is not answered yet; answer it in the readiness view.',
    }
  }
  return {
    id: 'several-case-answered',
    label,
    status: 'pass',
    reason: `Answered: if several match, ${SEVERAL_ANSWERS[answer]}.`,
  }
}

/** 6. Replay passed: the stored self-test report for THIS version passed. */
function replayItem(evidence: ReadinessEvidence): ReadinessItem {
  const label = 'Replay passed'
  const selfTest = evidence.selfTest
  if (selfTest === undefined) {
    return {
      id: 'replay-passed',
      label,
      status: 'missing',
      reason: 'The self-test has not run for this version yet; run it from the readiness view.',
    }
  }
  if (selfTest.outcome === 'pass') {
    return {
      id: 'replay-passed',
      label,
      status: 'pass',
      reason: 'The self-test replay matched the recording.',
    }
  }
  return {
    id: 'replay-passed',
    label,
    status: 'fail',
    reason:
      selfTest.firstMismatch === undefined
        ? 'The self-test replay differs from the recording.'
        : `The self-test replay differs from the recording: ${selfTest.firstMismatch}.`,
  }
}

/**
 * Two more items passed: two confirmed trial runs on other input values, or
 * the stored "there are no other items" answer (teaching-loop spec). A
 * workflow without inputs has no other items by construction: a trial would
 * only repeat the self-test (decision 033).
 *
 * Order of checks: a REJECTED trial names that run and keeps the criterion
 * failed even when enough other trials were confirmed or "no other items" was
 * recorded afterwards — a rejected result is the strongest signal the draft
 * picks the wrong item, and the report must keep naming it.
 */
function trialsItem(doc: WorkflowDocument, evidence: ReadinessEvidence): ReadinessItem {
  const label = 'Two more items passed'
  const trials = evidence.trials ?? []
  const rejected = trials.find((trial) => !trial.confirmed)
  if (rejected !== undefined) {
    return {
      id: 'trials-confirmed',
      label,
      status: 'fail',
      reason: `The trial run with ${describeTrialInputs(rejected.inputs)} was not confirmed as the right result.`,
    }
  }
  if (evidence.noOtherItems === true) {
    return {
      id: 'trials-confirmed',
      label,
      status: 'pass',
      reason: 'You recorded that there are no other items to try.',
    }
  }
  // Remembered inputs are no "other items" (decision 033, add-workflow-memory
  // design decision 10): their value moves by itself, so a workflow with only
  // remembered inputs is treated like one without inputs.
  const askedInputs = Object.values(doc.inputs).filter((input) => input.remember === undefined)
  if (askedInputs.length === 0) {
    return {
      id: 'trials-confirmed',
      label,
      status: 'pass',
      reason: 'Nothing to try: this workflow has no values to fill in, so every run does the same thing.',
    }
  }
  const confirmedCount = trials.length
  if (confirmedCount >= 2) {
    return {
      id: 'trials-confirmed',
      label,
      status: 'pass',
      reason: 'Two trial runs on other items were confirmed as the right result.',
    }
  }
  return {
    id: 'trials-confirmed',
    label,
    status: 'missing',
    reason:
      confirmedCount === 0
        ? 'No trial runs confirmed yet; run a trial with other input values from the readiness view.'
        : 'One of two trial runs confirmed; run one more trial with other input values.',
  }
}

/**
 * Evaluates the readiness checklist for one workflow version. Pure: same
 * document and evidence always give the same report.
 */
export function evaluateReadiness(doc: WorkflowDocument, evidence: ReadinessEvidence): ReadinessReport {
  const items: ReadinessItem[] = [
    inputsNamedItem(doc),
    resultsDefinedItem(doc),
    effectsSettledItem(doc, evidence),
    emptyCaseItem(doc),
    severalCaseItem(doc),
    replayItem(evidence),
    trialsItem(doc, evidence),
  ]
  return { ready: items.every((item) => item.status === 'pass'), items }
}
