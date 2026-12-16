/**
 * Pure readiness-view logic (add-readiness-check tasks 4.1–4.3): the stored
 * per-version evidence → the schema's `ReadinessEvidence`, the readiness
 * report for one record version, the schedule gate by origin (design
 * decision 6), the standing-question choosers and the item picker. No react,
 * no `chrome.*`, no messaging — the ReadinessView and the ApprovalScreen's
 * gate render over these answers and vitest pins every decision in plain
 * Node (the approval-logic.ts / account-logic.ts pattern).
 */

import {
  ACTING_STEP_TYPES,
  NOTHING_FOUND_ANSWERS,
  NOTHING_FOUND_ACTIONS,
  SEVERAL_ANSWERS,
  SEVERAL_ACTIONS,
  evaluateReadiness,
  resolveInputs,
  type CasesDeclaration,
  type NothingFoundAction,
  type ReadinessEvidence,
  type ReadinessReport,
  type SeveralAction,
  type WorkflowDocument,
  type WorkflowStep,
} from '@bwa/workflow-schema'
import { unsettledEffectSteps, type EffectByStep } from '../../recorder/review'
import {
  workflowOrigin,
  type SelfTestReport,
  type TrialRunRecord,
  type VersionEvidence,
  type WorkflowOrigin,
  type WorkflowRecord,
} from '../../lib/stores'

/* ------------------------------------------------------------------ */
/* Stored evidence → readiness evidence                                 */
/* ------------------------------------------------------------------ */

/**
 * The stored self-test's first failure as ONE plain string (the schema's
 * `firstMismatch`): the step, its label, the check that differed and the
 * honest detail. Undefined on a passing report (or one without a named
 * failure — e.g. the run itself failed).
 */
export function firstMismatchText(report: SelfTestReport): string | undefined {
  const failure = report.firstFailure
  if (failure === undefined) return undefined
  return `step "${failure.stepId}" (${failure.stepLabel}), check "${failure.check}": ${failure.detail}`
}

/** The test result's note on paths the run did not take, or undefined when every path was tested. */
export function untestedPathsLine(report: SelfTestReport): string | undefined {
  const paths = report.untestedPaths
  if (paths === undefined || paths.length === 0) return undefined
  return `Not tested: ${paths.map((name) => `“${name}”`).join(', ')}. The test run never took ${paths.length === 1 ? 'that path' : 'those paths'}.`
}

/**
 * The paths of the version no test run has shown to work, for the approval: those the last self-test did not
 * take, or all of them when there was no self-test. Empty when the workflow has no two paths.
 */
export function untestedPathsFor(record: WorkflowRecord, version: number): string[] {
  const doc = record.versions[version]?.doc
  const branches = (doc?.steps ?? []).filter((step) => step.type === 'branch' && step.paths !== undefined)
  if (branches.length === 0) return []
  const report = record.versions[version]?.evidence?.selfTest
  if (report !== undefined) return report.untestedPaths ?? []
  return branches.flatMap((step, at) => {
    if (step.type !== 'branch') return []
    const suffix = branches.length > 1 ? ` of condition ${at + 1}` : ''
    return [`If yes${suffix}`, ...(step.paths?.else !== undefined && step.paths.else.length > 0 ? [`Otherwise${suffix}`] : [])]
  })
}

/**
 * Stored per-version evidence (lib/stores) → the readiness evidence the
 * schema's `evaluateReadiness` reads:
 *
 * - the self-test report becomes its outcome + the first-mismatch sentence;
 * - SUCCEEDED trials with an ANSWER become trial evidence — `confirmed`
 *   true/false; a rejected run stays in the list so the criterion fails
 *   naming that run (spec "Trial run rejected"). A succeeded trial still
 *   awaiting the user's answer is deliberately NOT evidence — it is an open
 *   question (the TrialConfirmCard asks it); a failed run is neither (it
 *   never produced a result to confirm) — both are left out, the criterion
 *   then reads "missing" and the view offers the fix;
 * - the "no other items" answer and the effect confirmations pass through.
 */
export function readinessEvidenceFrom(evidence: VersionEvidence | undefined): ReadinessEvidence {
  const selfTest = evidence?.selfTest
  const trials: ReadinessEvidence['trials'] = (evidence?.trials ?? [])
    .filter((trial) => trial.succeeded && trial.confirmation !== null)
    .map((trial) => ({ inputs: { ...trial.inputs }, confirmed: trial.confirmation === 'confirmed' }))
  const confirmedIds = evidence?.effectConfirmedStepIds ?? []
  return {
    ...(selfTest !== undefined
      ? {
          selfTest: {
            outcome: selfTest.passed ? ('pass' as const) : ('fail' as const),
            ...(firstMismatchText(selfTest) !== undefined ? { firstMismatch: firstMismatchText(selfTest) } : {}),
          },
        }
      : {}),
    ...(trials.length > 0 ? { trials } : {}),
    ...(evidence?.noOtherItems !== undefined ? { noOtherItems: true } : {}),
    ...(confirmedIds.length > 0 ? { effectConfirmedStepIds: confirmedIds } : {}),
  }
}

/**
 * The version the readiness view describes: the record's NEWEST version —
 * the one being prepared (the workflow list's Approve targets the newest
 * unapproved, and answering a standing question creates exactly this next
 * version). Decision 5: evidence is per version, so the report always
 * describes THIS document. Undefined when the record has no versions.
 */
export function readinessVersionOf(record: WorkflowRecord): number | undefined {
  const versions = Object.keys(record.versions)
    .map(Number)
    .sort((a, b) => b - a)
  return versions[0]
}

/** The readiness report for one record version, or undefined when it has no document. */
export function readinessForVersion(record: WorkflowRecord, version: number): ReadinessReport | undefined {
  const entry = record.versions[version]
  if (entry === undefined) return undefined
  return evaluateReadiness(entry.doc, readinessEvidenceFrom(entry.evidence))
}

/* ------------------------------------------------------------------ */
/* The schedule gate (design decision 6)                                */
/* ------------------------------------------------------------------ */

export interface ScheduleGate {
  /** True when the gate APPLIES to this origin (recording/ai). */
  gated: boolean
  /** True when the schedule option must be hidden until ready. */
  blocked: boolean
  /** Why the gate is what it is, in plain language (shown by the view). */
  notice: string
}

/**
 * The schedule gate for one workflow origin against its readiness report
 * (design decision 6): `recording` and `ai` workflows may not schedule
 * until EVERY item passes; `import`/`sample` documents were written by
 * someone who could equally have scheduled them by hand, so their report is
 * informational and never blocks. A gated workflow with NO report (no
 * versions) blocks too — the safe direction.
 */
export function scheduleGate(origin: WorkflowOrigin, report: ReadinessReport | undefined): ScheduleGate {
  const gated = origin === 'recording' || origin === 'ai'
  if (!gated) {
    return {
      gated: false,
      blocked: false,
      notice: 'This workflow was imported or ships as the sample — the report below is advisory; scheduling is not blocked by it.',
    }
  }
  const ready = report !== undefined && report.ready
  return {
    gated: true,
    blocked: !ready,
    notice: ready
      ? 'Ready — every check passed, so you can approve this version.'
      : 'Before you can approve this workflow, every item below must pass.',
  }
}

/**
 * The gate the APPROVAL screen needs for one version (the schedule lands
 * through its approve click): present ONLY when the click must be withheld
 * — a gated origin whose readiness report is not ready. The screen renders
 * the report inline (spec "Recorded workflow not ready": the panel shows
 * the readiness report and no schedule option).
 */
export interface ApprovalGate {
  origin: WorkflowOrigin
  report: ReadinessReport | undefined
}

export function approvalGateFor(record: WorkflowRecord, version: number): ApprovalGate | undefined {
  const gate = scheduleGate(workflowOrigin(record), readinessForVersion(record, version))
  if (!gate.blocked) return undefined
  return { origin: workflowOrigin(record), report: readinessForVersion(record, version) }
}

/* ------------------------------------------------------------------ */
/* The standing questions (task 4.3)                                    */
/* ------------------------------------------------------------------ */

/** One chooser option: the stored value + its plain-language label. */
export interface AnswerOption<T extends string> {
  value: T
  label: string
}

/** "finish without a file" → "Finish without a file" (chooser labels are sentences). */
function sentence(phrase: string): string {
  return phrase.charAt(0).toUpperCase() + phrase.slice(1)
}

/**
 * The "If nothing is found" options, in schema order, labelled with the
 * SAME phrasing the renderer and the readiness reasons use — one
 * vocabulary, so the chooser and the report cannot drift.
 */
export const NOTHING_FOUND_OPTIONS: AnswerOption<NothingFoundAction>[] = NOTHING_FOUND_ACTIONS.map((value) => ({
  value,
  label: sentence(NOTHING_FOUND_ANSWERS[value]),
}))

/** The "If several match" options, same rule. */
export const SEVERAL_OPTIONS: AnswerOption<SeveralAction>[] = SEVERAL_ACTIONS.map((value) => ({
  value,
  label: sentence(SEVERAL_ANSWERS[value]),
}))

/**
 * The step types `cases.item` may name — the same list validate.ts's
 * casesItemIssues enforces (a JSON Schema cannot express step references,
 * and this picker must never offer a choice the validator would refuse).
 */
const ITEM_STEP_TYPES = ['download', 'extract', 'click'] as const

export interface ItemChoice {
  id: string
  /** "get-statement — download" (the id the document names, plus the type). */
  label: string
}

/** The document's steps the item picker may offer, in document order. */
export function itemChoicesOf(doc: WorkflowDocument): ItemChoice[] {
  return doc.steps
    .filter((step) => (ITEM_STEP_TYPES as readonly string[]).includes(step.type))
    .map((step) => ({ id: step.id, label: `${step.id} — ${step.type}` }))
}

/** The answers the readiness view can change, as the chooser state holds them. */
export interface StandingAnswers {
  item?: string
  nothingFound?: NothingFoundAction
  several?: SeveralAction
}

/** The document's current answers, as the choosers' starting state. */
export function standingAnswersOf(doc: WorkflowDocument): StandingAnswers {
  return {
    ...(doc.cases?.item !== undefined ? { item: doc.cases.item } : {}),
    ...(doc.cases?.nothingFound !== undefined ? { nothingFound: doc.cases.nothingFound } : {}),
    ...(doc.cases?.several !== undefined ? { several: doc.cases.several } : {}),
  }
}

/** True when the chooser state differs from the document (a Save is worth showing). */
export function answersDiffer(doc: WorkflowDocument, answers: StandingAnswers): boolean {
  const current = standingAnswersOf(doc)
  return (
    current.item !== answers.item ||
    current.nothingFound !== answers.nothingFound ||
    current.several !== answers.several
  )
}

/**
 * The document with the standing answers applied (pure): `cases` keeps
 * whatever was already declared and gains the given answers; an empty
 * `cases` object disappears (schema 1 keeps the field optional).
 */
export function applyStandingAnswers(doc: WorkflowDocument, answers: StandingAnswers): WorkflowDocument {
  const cases: CasesDeclaration = {
    ...(doc.cases ?? {}),
    ...(answers.item !== undefined ? { item: answers.item } : {}),
    ...(answers.nothingFound !== undefined ? { nothingFound: answers.nothingFound } : {}),
    ...(answers.several !== undefined ? { several: answers.several } : {}),
  }
  const hasAny = Object.keys(cases).length > 0
  return { ...doc, ...(hasAny ? { cases } : { cases: undefined }) }
}

/**
 * The next version number for one record: highest stored + 1 (decision 5
 * semantics via the ordinary import path — a NEW version starts with no
 * evidence). The store's importWorkflow upserts `versions[doc.version]`.
 */
export function nextVersionNumber(record: WorkflowRecord): number {
  const versions = Object.keys(record.versions).map(Number)
  return versions.length === 0 ? 1 : Math.max(...versions) + 1
}

/** The change note the saved answers carry into the version history. */
export function standingAnswerNote(answers: StandingAnswers): string {
  const parts: string[] = []
  if (answers.item !== undefined) parts.push('named the item step')
  if (answers.nothingFound !== undefined) parts.push('answered the nothing-found question')
  if (answers.several !== undefined) parts.push('answered the several-match question')
  return `Readiness view: ${parts.join(', ')}.`
}

/* ------------------------------------------------------------------ */
/* Effects settled (task 4.1, design decision 7)                        */
/* ------------------------------------------------------------------ */

/** Same shape the schema package's readiness module uses: acting steps only. */
type ActingStep = Extract<WorkflowStep, { type: (typeof ACTING_STEP_TYPES)[number] }>

function isActingStep(step: WorkflowStep): step is ActingStep {
  return (ACTING_STEP_TYPES as readonly string[]).includes(step.type)
}

/**
 * The acting steps still needing their "only shows results" confirmation —
 * the one-tap fix the readiness view renders per step. With a recording
 * (recording-origin workflows) the recorder's per-step answers settle the
 * recorded steps and `unsettledEffectSteps` decides; without one (import /
 * sample) the document's own declared effects settle it: an acting step
 * declared `read` needs nothing, an undeclared/unconfirmed one gets the
 * tap, a `write` step is the readiness report's failure — never offered a
 * read-only confirmation here.
 */
export function pendingEffectStepIds(
  doc: WorkflowDocument,
  recorded: EffectByStep | undefined,
  confirmedStepIds: readonly string[],
): string[] {
  if (recorded !== undefined) return unsettledEffectSteps(doc.steps, recorded, new Set(confirmedStepIds))
  const confirmed = new Set(confirmedStepIds)
  const pending: string[] = []
  for (const step of doc.steps) {
    if (!isActingStep(step)) continue
    if (step.effect === 'read' || confirmed.has(step.id)) continue
    if (step.effect === 'write') continue
    pending.push(step.id)
  }
  return pending
}

/* ------------------------------------------------------------------ */
/* Trial runs (task 4.1)                                                */
/* ------------------------------------------------------------------ */

/**
 * Suggested trial inputs: the current resolved values, with every resolvable
 * `month` input bumped ONE MONTH forward — "input values DIFFERENT from the
 * recording" is the trial's contract, and the recorded month is what the
 * defaults carry (recorder/draft.ts). Non-month inputs keep their resolved
 * value as the starting point (the user edits them — a value cannot be
 * invented for a free-text field).
 */
export function suggestTrialInputs(doc: WorkflowDocument, now: Date): Record<string, string> {
  const resolved = resolveInputs(doc, {}, now)
  const values: Record<string, string> = resolved.ok ? { ...resolved.values } : {}
  for (const [name, input] of Object.entries(doc.inputs)) {
    if (input.type !== 'month') continue
    const current = values[name]
    if (current === undefined) continue
    const bumped = nextMonth(current)
    if (bumped !== undefined) values[name] = bumped
  }
  return values
}

/** `2026-08` → `2026-09`; `2026-12` → `2027-01`. Undefined for any other shape. (Exported for tests.) */
export function nextMonth(value: string): string | undefined {
  const match = /^(\d{4})-(\d{2})$/.exec(value)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return undefined
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`
}

/** The slice of the status snapshot that says which runs are under way. */
export interface RunsUnderWay {
  activeRun: RunMarkers | null
  waitingRuns: readonly RunMarkers[]
  queuedRuns: readonly RunMarkers[]
}
interface RunMarkers {
  workflowId: string
  trial?: { version: number }
  selfTest?: { version: number }
}

/**
 * What a started trial or self-test of this version is doing now, in plain
 * words; undefined when none is under way.
 */
export function runUnderWayLine(runs: RunsUnderWay | null, kind: 'trial' | 'selfTest', workflowId: string, version: number): string | undefined {
  if (runs === null) return undefined
  const isIt = (run: RunMarkers): boolean => run.workflowId === workflowId && run[kind]?.version === version
  const name = kind === 'trial' ? 'The trial' : 'The self-test'
  if (runs.activeRun !== null && isIt(runs.activeRun)) return `${name} is running… The result appears here when it finishes.`
  if (runs.waitingRuns.some(isIt)) return `${name} is waiting for you — go back to the workflows to see what it needs.`
  if (runs.queuedRuns.some(isIt)) return `${name} is in the queue and starts by itself.`
  return undefined
}

/** One stored trial as the view's history line renders it. */
export function trialHistoryLine(trial: TrialRunRecord, now: Date, formatRelative: (iso: string, now: Date) => string): string {
  const inputs = Object.entries(trial.inputs)
    .map(([name, value]) => `${name} = ${value}`)
    .join(', ')
  const outcome = !trial.succeeded
    ? 'the run failed'
    : trial.confirmation === 'confirmed'
      ? 'you confirmed the result'
      : trial.confirmation === 'rejected'
        ? 'you said: wrong result'
        : 'awaiting your answer'
  return `Ran with ${inputs === '' ? 'no input values' : inputs} · ${outcome} · ${formatRelative(trial.ranAt, now)}`
}

/** The stored trial the TrialConfirmCard must ask about (the prompt module's rule). */
export { pendingTrialConfirmation } from './trialPrompt'
