/**
 * Pure guided-builder view logic (add-guided-builder tasks 4.1/4.4): which
 * pane the builder view shows, the proposal/check/pick/draft lines in the
 * panel's plain voice, the attempt counter, the "show what is sent"
 * disclosure lines, the builder route picker (hosted + own key ONLY —
 * routes C and D never appear here) and the hosted-trial display mapped
 * from the heartbeat/plan cache.
 *
 * No react, no `chrome.*`, no messaging — every mapping is a function of
 * its inputs so vitest pins it in plain Node (the drafting-logic.ts rule).
 * Types come from the REAL protocol (src/lib/protocol.ts) plus type-only
 * imports (OutlineEntry, StandingAnswers); no import of the component or
 * the api layer.
 */

import { NOT_CONNECTED_LINE } from './connect-logic'
import { isTestedModel, type DraftingProviderId, type StandingAnswers } from '@bwa/drafting'
import type { NothingFoundAction, SeveralAction } from '@bwa/workflow-schema'
import type { OutlineEntry } from '../../content/outline'
import type {
  BuilderConditionIs, BuilderPickedGroupView, BuilderProposalView, BuilderResultReply, BuilderSessionStatus, BuilderStepBlock, BuilderStepResultView, BuilderStepView, BuilderUsageRow, BuilderPathBlock } from '../../lib/protocol'
import {
  NOTHING_FOUND_OPTIONS,
  SEVERAL_OPTIONS,
  UNTESTED_MODEL_WARNING,
  standingOptionLabel,
} from './drafting-logic'
import type { PlanPanelState } from './plan-logic'

/* ------------------------------------------------------------------ */
/* The pane state machine                                              */
/* ------------------------------------------------------------------ */

/** Which pane the builder view renders (a function of the status only). */
export type BuilderPane =
  /** No session: the start screen (goal + name + route + standing answers). */
  | 'idle'
  /** goal-set / proposing / running: a model turn or a step is in flight. */
  | 'working'
  /** The FIRST request awaits the user's Send (the privacy gate). */
  | 'first-request'
  /** Nothing runs and nothing is sent: pointing is paused. */
  | 'next-step'
  /** A proposal awaits approve/reject BEFORE anything runs. */
  | 'approval'
  /** The step ran; the check line awaits confirm/reject. */
  | 'confirm'
  /** The data-sent hold: "did this change anything on the site?". */
  | 'effect-question'
  /** The model asked at most three questions. */
  | 'questions'
  /** Pick mode armed, or a pick awaits its choice. */
  | 'pick'
  /** A screenshot request awaits grant/deny. */
  | 'screenshot'
  /** A proposed step needs a value the user must type. */
  | 'value'
  /** "That's everything" passed: the two standing answers are asked. */
  | 'standing-questions'
  /** The cold replay runs. */
  | 'replay'
  /** The test run failed: test again, or show the failing step again. */
  | 'replay-failed'
  /** The draft is stored and the replay passed: the approval hand-off. */
  | 'draft-ready'
  /** The attempt budget ran out (draft + report kept). */
  | 'limit'
  /** An honest failure; the session stays and the next action retries. */
  | 'error'

/** The status union (the landed wire type — `first-request` included). */
export type BuilderStatusView = BuilderSessionStatus['status']

export function builderPane(session: BuilderSessionStatus | null): BuilderPane {
  if (session === null) return 'idle'
  const status = session.status as BuilderStatusView
  switch (status) {
    case 'goal-set':
    case 'proposing':
    case 'running':
      return 'working'
    case 'first-request':
      return 'first-request'
    case 'next-step':
      return 'next-step'
    case 'approval':
      return 'approval'
    case 'confirm':
      return 'confirm'
    case 'effect-question':
      return 'effect-question'
    case 'questions':
      return 'questions'
    case 'pick':
      return 'pick'
    case 'screenshot':
      return 'screenshot'
    case 'value':
      return 'value'
    case 'standing-questions':
      return 'standing-questions'
    case 'replay':
      return 'replay'
    case 'replay-failed':
      return 'replay-failed'
    case 'draft-ready':
      return 'draft-ready'
    case 'limit-reached':
      return 'limit'
    case 'error':
      return 'error'
  }
}

/** True while a model turn or a step is mid-flight (the backstop poll's gate). */
export function builderWorking(status: BuilderStatusView): boolean {
  return status === 'goal-set' || status === 'proposing' || status === 'running' || status === 'replay'
}

/* ------------------------------------------------------------------ */
/* The first-request gate (privacy spec: viewable before it is sent)    */
/* ------------------------------------------------------------------ */

export const FIRST_REQUEST_HEADING = 'The first request is ready — nothing is sent yet'
export const FIRST_REQUEST_NOTE =
  'This is the text the session would send to the AI. Read it first — nothing leaves this device until you click Send.'
export const FIRST_REQUEST_SEND_LABEL = 'Send the request'

/** True in the first-request hold (a pending request is expected there). */
export function isFirstRequest(session: BuilderSessionStatus): boolean {
  return session.status === 'first-request'
}

/** The pending request's text when one is held (first-request, or a later turn's snapshot). */
export function pendingRequestText(session: BuilderSessionStatus): string | null {
  const pending = session.pendingRequest
  return pending !== null && pending.text !== '' ? pending.text : null
}

/* ------------------------------------------------------------------ */
/* The proposal card (task 4.1)                                        */
/* ------------------------------------------------------------------ */

/** One step kind's plain-words verb (unknown kinds fall back to the raw kind). */
const KIND_LABELS: Record<string, string> = {
  click: 'Click',
  type: 'Type into',
  select: 'Choose in',
  check: 'Tick',
  extract: 'Read',
  wait_for: 'Wait for',
  download: 'Download',
  save_page: 'Save the page',
  navigate: 'Open',
}

/** The proposal card's headline: "Step 2: Click “Search”". */
export function proposalHeadline(proposal: BuilderProposalView): string {
  const kind = KIND_LABELS[proposal.kind] ?? proposal.kind
  const target = proposal.entry?.name ?? proposal.targetId
  return `Step ${proposal.step}: ${kind} “${target}”`
}

/** The proposed value's plain line, or null when the step takes none. */
export function proposalValueLine(proposal: BuilderProposalView): string | null {
  if (proposal.value === undefined) return null
  if (proposal.kind === 'extract') return `Reads the value into the input “${proposal.value}”.`
  return `Text to enter: ${proposal.value}`
}

/** The expectation's plain line, or null when the step declares none. */
export function proposalExpectLine(proposal: BuilderProposalView): string | null {
  return proposal.expectText === undefined ? null : `Expected after: ${proposal.expectText}`
}

/** What "for each item" covers, or null when the step is done once. */
export function proposalEachLine(proposal: BuilderProposalView | null): string | null {
  if (proposal?.each === undefined) return null
  if (proposal.inRow !== undefined) {
    const { count, presentIn } = proposal.inRow
    return `The workflow will read this in each of the ${count} rows of the list on this page, without opening anything. It was found in ${presentIn} of them; a row without it gets an empty value.`
  }
  const { count, names } = proposal.each
  const examples = names.filter((name) => name !== '').map((name) => `“${name}”`)
  const listed = examples.length > 0 ? `: ${examples.join(', ')}${count > names.length ? ', …' : ''}` : ''
  return `The workflow will repeat the steps from here for each of the ${count} items like this one${listed}. You build them once, for this item.`
}

/** The names of a list of similar items as "“A”, “B”, …" (empty when none are named). */
function namedExamples(similar: { count: number; names: string[] }): string {
  const examples = similar.names.filter((name) => name !== '').map((name) => `“${name}”`)
  return examples.length > 0 ? `${examples.join(', ')}${similar.count > similar.names.length ? ', …' : ''}` : ''
}

/** The confirm card's choice for a click or download that is one of several similar items (null: not offered). */
export interface SimilarChoiceView {
  /** "All 12 items". */
  allLabel: string
  onlyLabel: string
  /** The first names, for the plain line under the choice. */
  examples: string
  /** True when the AI understood the instruction as "every item" (the preselection). */
  preselectedAll: boolean
}

export function similarChoiceView(proposal: BuilderProposalView | null): SimilarChoiceView | null {
  if (proposal?.similar === undefined) return null
  return {
    onlyLabel: 'Only this one',
    allLabel: `All ${proposal.similar.count} items`,
    examples: namedExamples(proposal.similar),
    preselectedAll: proposal.each !== undefined,
  }
}

/** What "all items" means for the workflow, in plain words. */
export function similarAllLine(similar: { count: number; names: string[] }): string {
  const examples = namedExamples(similar)
  return `The workflow will repeat the steps from here for each of the ${similar.count} items like this one${examples !== '' ? `: ${examples}` : ''}. You build them once, for this item.`
}

/** The target's masked outline entry as the card shows it (never a selector). */
export function outlineEntryLine(entry: OutlineEntry | null): string | null {
  if (entry === null) return null
  // 'generic' is the outline's word for a plain piece of the page.
  const parts = [entry.role === 'generic' ? 'text' : entry.role, entry.name !== '' ? `“${entry.name}”` : null].filter((part): part is string => part !== null)
  return parts.join(' ')
}

/** How the step will run: asked first, or on its own (navigation/reading). */
export function proposalEffectLine(proposal: BuilderProposalView): string {
  if (proposal.siteUnknown === true) {
    return 'This step opened a new tab. Chrome does not tell the extension which site it is on until you allow that site.'
  }
  if (proposal.leavesTo !== undefined && proposal.inNewTab === true) {
    return `This step opened ${proposal.leavesTo} in a new tab. Allow it and the session continues in that tab.`
  }
  if (proposal.leavesTo !== undefined) {
    return `This link opens another site, ${proposal.leavesTo}. Allow it and the session continues there.`
  }
  return proposal.effect === 'needs-approval' ? 'This step asks you before anything happens.' : 'This step runs on its own — it only reads or moves around.'
}

/**
 * THE APPROVE GATE (task 4.1, spec "Steps that may send data run only after
 * approval"): the Approve button renders only while the pending proposal is
 * one that needs approval — an `auto` proposal runs without the panel (the
 * 'approval' status only ever carries a needs-approval proposal).
 */
export function canApprove(proposal: BuilderProposalView | null): boolean {
  return proposal !== null && proposal.effect === 'needs-approval'
}

/* ------------------------------------------------------------------ */
/* The check line (decision 3: the AI's check first, then the user)     */
/* ------------------------------------------------------------------ */

export interface BuilderCheckView {
  /** The one-line result ("Now on 'Monthly reports'…"). */
  resultLine: string
  /** The three checks as plain labels + pass state, in decision-3 order. */
  chips: ReadonlyArray<{ label: string; passed: boolean }>
  /** The failure notes (the checkNotes, or derived lines when empty). */
  notes: string[]
  /** True only when ALL THREE checks pass — the Confirm gate. */
  allPassed: boolean
}

const CHECK_LABELS = {
  expectedMet: 'Expected result met',
  locatorUnique: 'Target found exactly once',
  noOpenEffectQuestion: 'No open effect question',
} as const

/**
 * The confirm gate (spec "Expected heading missing"): NO confirm button
 * renders while any check failed — the background refuses a confirm that
 * arrives anyway, and the failure notes show instead.
 */
/** True when the ONLY failed check is the expected result — the user may keep the step anyway. */
export function canKeepAnyway(stepResult: BuilderStepResultView | null): boolean {
  return stepResult !== null && !stepResult.checks.expectedMet && stepResult.checks.locatorUnique && stepResult.checks.noOpenEffectQuestion
}

export function canConfirm(stepResult: BuilderStepResultView | null): boolean {
  return stepResult !== null && stepResult.checks.expectedMet && stepResult.checks.locatorUnique && stepResult.checks.noOpenEffectQuestion
}

/** The failed check's fallback note when the session sent no notes. */
function fallbackNote(check: keyof typeof CHECK_LABELS): string {
  switch (check) {
    case 'expectedMet':
      return 'The expected result was not found on the page.'
    case 'locatorUnique':
      return 'The target was not found exactly once — the matches are outlined on the page.'
    case 'noOpenEffectQuestion':
      return 'An effect question is still open for this step.'
  }
}

/** The check line + chips + failure notes for the confirm pane. */
export function toCheckView(stepResult: BuilderStepResultView | null): BuilderCheckView | null {
  if (stepResult === null) return null
  const entries = Object.entries(CHECK_LABELS) as ReadonlyArray<[keyof typeof CHECK_LABELS, string]>
  const chips = entries.map(([key, label]) => ({ label, passed: stepResult.checks[key] }))
  const notes =
    stepResult.checkNotes.length > 0
      ? [...stepResult.checkNotes]
      : chips.filter((chip) => !chip.passed).map((chip) => fallbackNote((Object.keys(CHECK_LABELS) as Array<keyof typeof CHECK_LABELS>)[chips.indexOf(chip)]!))
  return {
    resultLine: stepResult.resultLine,
    chips,
    notes,
    allPassed: canConfirm(stepResult),
  }
}

/* ------------------------------------------------------------------ */
/* Attempt counter (task 4.1)                                          */
/* ------------------------------------------------------------------ */

/** The session header's counter line: the confirmed steps. */
export function builderCounterLine(session: BuilderSessionStatus): string {
  return `Steps confirmed: ${session.stepCount}`
}

/** How often the AI can still be asked, for "Details". */
export function turnsLine(session: BuilderSessionStatus): string | null {
  return session.turnsMax === undefined ? null : `The AI was asked ${session.turnsUsed ?? 0} of at most ${session.turnsMax} times for this workflow.`
}

export const FEW_TURNS = 10
/** Said by itself only when few are left (teaching-loop spec "Technical details stay out of the way"). */
export function fewTurnsLine(session: BuilderSessionStatus): string | null {
  if (session.turnsMax === undefined) return null
  const left = Math.max(0, session.turnsMax - (session.turnsUsed ?? 0))
  return left > FEW_TURNS ? null : `The AI can be asked ${left} more ${left === 1 ? 'time' : 'times'} for this workflow.`
}

/* ------------------------------------------------------------------ */
/* The picked element                                                   */
/* ------------------------------------------------------------------ */

/** The picked element's line, or null while nothing is picked yet. */
export function pickedLine(entry: OutlineEntry | null): string | null {
  if (entry === null) return null
  const described = outlineEntryLine(entry)
  return described !== null && described !== '' ? `Pointed at: ${described}` : `Pointed at: ${entry.id}`
}

/* ------------------------------------------------------------------ */
/* Draft + replay (decision 7)                                         */
/* ------------------------------------------------------------------ */

/** The status line while the cold replay runs / its verdict afterwards. */
export function replayLine(draft: NonNullable<BuilderSessionStatus['draft']>): string {
  if (draft.replayPassed === null) return 'Testing the draft on its own in a new window — leave that window open until it finishes…'
  if (draft.replayPassed) return 'The cold replay passed — the draft ran on its own from the start page.'
  return draft.replayError !== undefined ? `The cold replay failed: ${draft.replayError}` : 'The cold replay failed.'
}

/** The draft-ready card's line. */
export function draftReadyLine(draft: NonNullable<BuilderSessionStatus['draft']>): string {
  return `Draft version ${draft.version} is stored — ${draft.replayPassed ? 'the replay passed.' : 'the replay failed.'}`
}

/* ------------------------------------------------------------------ */
/* "Show what is sent" (privacy disclosure)                            */
/* ------------------------------------------------------------------ */

/**
 * The disclosure's lines — WHAT IS AVAILABLE on the wire. GAP (noted for
 * the report): `BuilderSessionStatus` exposes no field with the exact
 * pending request text (no turns, no copyText like the old drafting
 * session), so the disclosure names what the session sends instead of
 * quoting it byte-for-byte.
 */
export const SENT_TEXT_NOTE = 'The exact request text is not shown in this build — these are the pieces a request is built from.'

/** The masked page pieces the session sends, in disclosure order. */
export function sentDataLines(session: BuilderSessionStatus): string[] {
  return [
    ...(session.instruction?.kind === 'user' ? [`Your instruction, in your words: “${session.instruction.text}”.`] : []),
    ...(session.goal !== '' ? [`Your goal, in your words: “${session.goal}”.`] : []),
    `The page outline: element roles, names and nearby text — any typed value is replaced by a placeholder like {{v1}} before it leaves the device.`,
    ...(session.proposal?.entry !== undefined && session.proposal.entry !== null
      ? [`The proposed target's outline entry: ${outlineEntryLine(session.proposal.entry)} (${session.proposal.entry.id}).`]
      : []),
    'The confirmed steps, their check results, and your answers and choices.',
  ]
}

/* ------------------------------------------------------------------ */
/* Standing questions (decision 7 — pre-filled from the start screen)   */
/* ------------------------------------------------------------------ */

/** One standing question's radio group as the confirm pane renders it. */
export interface StandingChoiceView {
  name: 'nothingFound' | 'several'
  legend: string
  options: ReadonlyArray<{ value: string; label: string }>
  /** The schema value pre-filled from the session ('' = nothing preselected). */
  chosen: string
}

/** The two groups: pre-filled from earlier answers (a second test run, an edit), empty for a new workflow. */
export function standingQuestionViews(answers: StandingAnswers | null): StandingChoiceView[] {
  return [
    {
      name: 'nothingFound',
      legend: 'What should happen when nothing is found on the page?',
      options: NOTHING_FOUND_OPTIONS,
      chosen: answers?.nothingFound ?? '',
    },
    {
      name: 'several',
      legend: 'What should happen when several items match?',
      options: SEVERAL_OPTIONS,
      chosen: answers?.several ?? '',
    },
  ]
}

/** The value's plain label for the summary line (null for an unknown value). */
export function standingLabel(question: 'nothingFound' | 'several', value: string): string | null {
  return standingOptionLabel(question === 'nothingFound' ? NOTHING_FOUND_OPTIONS : SEVERAL_OPTIONS, value)
}

/**
 * The session's standing answers carry PLAIN STRINGS on the wire
 * (`@bwa/drafting`'s StandingAnswers) — narrow them to the schema enums
 * the confirm-send needs, or null when a value is not one of the options
 * (the send is then disabled rather than guessed).
 */
export function narrowStandingAnswers(answers: { nothingFound: string; several: string }): { nothingFound: NothingFoundAction; several: SeveralAction } | null {
  const nothingFound = NOTHING_FOUND_OPTIONS.find((option) => option.value === answers.nothingFound)?.value
  const several = SEVERAL_OPTIONS.find((option) => option.value === answers.several)?.value
  return nothingFound !== undefined && several !== undefined ? { nothingFound, several } : null
}

/* ------------------------------------------------------------------ */
/* The route picker (task 4.4): hosted + own key ONLY                  */
/* ------------------------------------------------------------------ */

/** One builder route option — routes C (connector) and D (paste) deliberately absent. */
export interface BuilderRouteOption {
  value: 'hosted' | DraftingProviderId
  label: string
  hint: string
  /** The provider whose key must exist; null for hosted. */
  keyProvider: DraftingProviderId | null
}

export const BUILDER_ROUTE_OPTIONS: ReadonlyArray<BuilderRouteOption> = [
  { value: 'hosted', label: 'Hosted AI', hint: 'Included with Solo — your first workflow is free. No key needed; the masked page outline passes through our server.', keyProvider: null },
  {
    value: 'anthropic',
    label: 'Anthropic key',
    hint: 'Uses your own Anthropic API key, stored on this device only.',
    keyProvider: 'anthropic',
  },
  {
    value: 'google',
    label: 'Google key',
    hint: 'Uses your own Google API key, stored on this device only.',
    keyProvider: 'google',
  },
]

/** The route's plain label in the session header / disclosure. */
export function builderRouteLabel(provider: 'hosted' | DraftingProviderId): string {
  if (provider === 'hosted') return 'Hosted AI'
  return provider === 'anthropic' ? 'Your Anthropic key' : 'Your Google key'
}

/* ------------------------------------------------------------------ */
/* The hosted-trial display (task 4.4, teaching-loop spec)              */
/* ------------------------------------------------------------------ */

/** The trial's display state (the server's `trial.state` vocabulary). */
export type BuilderTrialKind = 'included' | 'unused' | 'in-progress' | 'used' | 'unknown'

export interface BuilderTrialView {
  kind: BuilderTrialKind
  /** The plain line under the hosted route. */
  line: string
  /** The cost line when the device knows the trial's cost so far; else null. */
  costLine: string | null
  /** The upgrade link target (may still be null — an unusable origin). */
  upgradeUrl: string | null
}

/**
 * The trial state comes from the plan cache's optional `trial` field
 * (task 4.4 — the heartbeat chain adds it; `readPlan` passes it through) or
 * from the explicit argument. Absent on BOTH: a paired free account
 * without the entitlement maps to 'unknown', whose line stays honest either
 * way — the relay refuses a used trial per request and the refusal renders
 * in the session. The device never invents a state.
 */
export function builderTrialView(plan: PlanPanelState | null, trial: { state: 'unused' | 'in-progress' | 'used'; costUsd?: number } | null | undefined = plan?.trial): BuilderTrialView {
  const upgradeUrl = plan?.plansUrl ?? null
  if (trial !== undefined && trial !== null) {
    const costLine = trial.costUsd !== undefined ? `Trial cost so far: $${trial.costUsd.toFixed(2)}.` : null
    switch (trial.state) {
      case 'unused':
        return { kind: 'unused', line: 'Your first workflow is free on hosted AI.', costLine, upgradeUrl }
      case 'in-progress':
        return { kind: 'in-progress', line: 'Free first workflow in progress.', costLine, upgradeUrl }
      case 'used':
        return { kind: 'used', line: 'Your free hosted workflow is used — hosted builds need the Solo plan. The own-key route is unlimited.', costLine, upgradeUrl }
    }
  }
  if (plan !== null && plan.paired && plan.entitlements.hostedAi) {
    return { kind: 'included', line: 'Hosted AI is included with your plan.', costLine: null, upgradeUrl }
  }
  return {
    kind: 'unknown',
    line: 'Your first workflow is free on hosted AI. When your first guided workflow is approved, further hosted builds need the Solo plan.',
    costLine: null,
    upgradeUrl,
  }
}

/* ------------------------------------------------------------------ */
/* Own-key per-provider guide + the model check (task 4.4)             */
/* ------------------------------------------------------------------ */

/**
 * The short per-provider setup guide (Anthropic / Google). GAP: no
 * OpenRouter-compatible provider exists in src/drafting (anthropic, google,
 * hosted only), so there is no OpenRouter entry to guide for. Fresh array
 * per call — the component must not be able to mutate the copy.
 */
export function keyGuideLines(provider: DraftingProviderId): string[] {
  if (provider === 'anthropic') {
    return [
      'Create an API key at console.anthropic.com (Billing → API keys).',
      'Paste the key below with a model from the tested list, e.g. claude-sonnet-5-5.',
      'The key stays on this device; saving asks for permission to reach api.anthropic.com.',
    ]
  }
  return [
    'Create an API key in Google AI Studio (aistudio.google.com).',
    'Paste the key below with a model from the tested list, e.g. gemini-3.5-flash.',
    'The key stays on this device; saving asks for permission to reach generativelanguage.googleapis.com.',
  ]
}

/** The model check's verdict (the "test button"'s pure half — see the gap note). */
export type ModelCheckResult = 'tested' | 'untested'

/**
 * GAP (noted for the report): no protocol message tests a key against the
 * provider's API — the real reachability test is the session's first send,
 * whose failure renders honestly. The button therefore runs the SAME check
 * the background runs on save (`isTestedModel`): tested-list membership,
 * no network.
 */
export function modelCheckResult(provider: DraftingProviderId, model: string): ModelCheckResult {
  return isTestedModel(provider, model) ? 'tested' : 'untested'
}

export const MODEL_TESTED_LINE = 'This model is on the tested list.'
export const MODEL_UNTESTED_LINE = UNTESTED_MODEL_WARNING

/* ------------------------------------------------------------------ */
/* The start screen (task 4.1)                                         */
/* ------------------------------------------------------------------ */

/** The start form's validation — the session's own rule, mirrored up front: only the name is needed. */
export function validateBuilderStart(input: { name: string }): { ok: true } | { ok: false; error: string } {
  return input.name.trim() === '' ? { ok: false, error: 'Give the workflow a name first.' } : { ok: true }
}

/* ------------------------------------------------------------------ */
/* Pointing at the next element (add-pointing-led-steps)               */
/* ------------------------------------------------------------------ */

export const POINT_FIRST_HEADING = 'Point at the first element'
export const POINT_CHANGE_HEADING = 'Point at the new element'
export const POINT_CHANGE_HINT = 'Click the element in the page that the step should use instead. The page itself does not react to your clicks while you point.'
export const POINT_NEXT_HEADING = 'Point at the next element'
export const POINT_PAUSED_HEADING = 'Pointing is paused'
export const POINT_HINT = 'Click the element in the page that the next step is about. The page itself does not react to your clicks while you point.'
export const POINT_PAUSED_HINT = 'The page works as usual now. What you click there does not become a step.'
export const POINT_ANSWER_LABEL = 'Point at it on the page'
export const POINT_RESUME_LABEL = 'Point at the next element'
export const POINT_PAUSE_LABEL = 'Pause pointing'
export const POINT_OTHER_TAB_LABEL = 'Point in the tab I am looking at'
export const CANCEL_STEP_LABEL = 'Cancel this step'
export const LARGER_LABEL = 'Larger area'
export const SMALLER_LABEL = 'Smaller area'
export const DESCRIBE_LABEL = 'What should happen with this element?'
/** An example that fits what is picked: it shows what can be asked for now. */
export function describeExample(session: BuilderSessionStatus): string {
  if (session.pickedPager === true) return 'e.g. do this for all result pages'
  if (session.openCondition?.canAddMore === true) return 'e.g. and only if it is Tartu'
  if (session.pickedGroup?.chosen === true) return 'e.g. open each one, or read the price in every row'
  return 'e.g. open it, read the price, or go on only if it is less than 1500'
}
export const DESCRIBE_SEND_LABEL = 'Do this'
export const DESCRIBE_NOTE = 'What you write here is sent to the AI, so leave out anything private. The AI makes one step on this element.'
export const FINISH_LABEL = 'That’s everything'
export const END_REPEAT_LABEL = 'Done with this item'
export const MOVED_GO_BACK_LABEL = 'Go back to that page'
export const MOVED_CONTINUE_LABEL = 'Continue from here'
export const FIX_REPLAY_LABEL = 'Show the failing step again'

export const REMOVE_STEP_LABEL = 'Remove'
export const CHANGE_STEP_LABEL = 'Change'
export const SHOW_AGAIN_LABEL = 'Use another element…'
export const SHOW_AGAIN_NOTE = 'Opens the page of this step in a new tab, so you can point at what it should use instead.'
export const SAVE_CHANGE_LABEL = 'Save'
export const CHANGE_REMOVE_LABEL = 'Remove those steps'
export const CHANGE_KEEP_OLD_LABEL = 'Keep the old step'
/** The comparisons of a condition, as the user chooses them. */
export const COMPARISON_CHOICES: ReadonlyArray<{ is: BuilderConditionIs; label: string; number?: true }> = [
  { is: 'contains', label: 'contains' },
  { is: 'not_contains', label: 'does not contain' },
  { is: 'equals', label: 'equals' },
  { is: 'not_equals', label: 'does not equal' },
  { is: 'less', label: 'is less than', number: true },
  { is: 'less_or_equal', label: 'is at most', number: true },
  { is: 'greater', label: 'is more than', number: true },
  { is: 'greater_or_equal', label: 'is at least', number: true },
  { is: 'empty', label: 'is empty' },
  { is: 'not_empty', label: 'is not empty' },
]

/** What is said while a confirmed step is shown again. */
export function changingLine(change: { number: number; title: string }): string {
  return `You are changing step ${change.number}: ${change.title}. The element it uses now has a dashed outline on the page. The old step stays until you confirm the new one.`
}

/** The question when later steps do not work after a change. */
export function brokenStepsLine(change: { number: number; broken: string[] | null }): string {
  const count = change.broken?.length ?? 0
  return `Step ${change.number} is ready, but ${count === 1 ? 'this later step does' : 'these later steps do'} not work after it:`
}
export const REOPEN_LABEL = 'Reopen the item'
export const TRY_REPEAT_LABEL = 'Try on other items'
export const TRY_AGAIN_LABEL = 'Try again'
export const ADD_ROW_LABEL = 'Save a row for each item'
/** Shown with an open repeat: trying costs nothing in the workflow and nothing is sent. */
export const TRY_RECOMMENDATION = 'Trying downloads and saves nothing, and sends no AI request.'
export const LOOSE_GO_BACK_LABEL = 'Go back'
export const LOOSE_CONTINUE_LABEL = 'Continue anyway'
export const REMOVE_YES_LABEL = 'Remove them too'
export const REMOVE_NO_LABEL = 'Keep them'

export function isStepBlock(entry: BuilderStepView | BuilderStepBlock | BuilderPathBlock): entry is BuilderStepBlock {
  return 'steps' in entry && 'repeatId' in entry
}

/** One path of a condition, shown as a block of its own. */
export function isPathBlock(entry: BuilderStepView | BuilderStepBlock | BuilderPathBlock): entry is BuilderPathBlock {
  return 'conditionId' in entry
}

/** True while the session waits for the user's next element, pointing or paused: steps can be removed, tried and ended. */
export function isWaitingForElement(session: BuilderSessionStatus): boolean {
  // While a step is changed the list is only shown: nothing else of it can be changed.
  return session.change == null && session.status === 'pick' || session.status === 'next-step'
}

/** The whole step in one line: the tooltip, and what a screen reader hears on its button. */
export function stepFullLine(step: BuilderStepView): string {
  return `Step ${step.number}: ${step.title}${step.detail !== undefined ? ` (${step.detail})` : ''}`
}

/** The head of a block: how many items its steps are done for. */
export function blockHeadline(block: BuilderStepBlock): string {
  return `For each of ${block.count} items${block.pages ? ' · on all result pages' : ''}`
}

/** Said on the block itself: whether new steps still go into it. */
export const blockStateLabel = (open: boolean): string => (open ? 'Adding steps here' : 'Ended')
export const OPEN_BLOCK_NOTE = `Every step you add now is done on each item. When nothing more should happen on an item, press “${END_REPEAT_LABEL}” to leave this block.`

/** Where the next step goes, when the workflow has a "for each" block: into it, or after it. Null without one. */
export function whereNextLine(session: Pick<BuilderSessionStatus, 'stepList' | 'change'>): string | null {
  if (session.change != null) return null
  const blocks = session.stepList.filter(isStepBlock)
  const open = blocks.find((block) => block.open)
  if (open !== undefined) return `You are inside “For each of ${open.count} items”: the next step is done on each item.`
  const last = blocks.at(-1)
  if (last === undefined) return null
  return `You have left “For each of ${last.count} items”. A step you add now is done once, after all the items. If nothing else should happen, press “${FINISH_LABEL}”.`
}

/** What a saved row can hold: the names of the values this repeat reads. */
export function rowColumnsOf(block: BuilderStepBlock): string[] {
  return block.steps.flatMap((step) => (step.value !== undefined ? [step.value] : []))
}

/** True when a step saves rows already: one file is enough for a workflow. */
export function savesRow(list: ReadonlyArray<BuilderStepView | BuilderStepBlock | BuilderPathBlock>): boolean {
  return list.some((entry) => ('steps' in entry ? entry.steps : [entry]).some((step) => step.kind === 'row'))
}

/** Where the mark for the next step stands, or null once building is over. */
export function nextStepMark(session: BuilderSessionStatus): string | null {
  // A session the AI leads says it on its card.
  if (session.led !== undefined && (session.status === 'pick' || session.status === 'next-step')) return 'Waiting for you'
  switch (session.status) {
    case 'pick':
      return session.picked === null ? (session.change != null ? `Point at the new element for step ${session.change.number}` : 'Point at the next element') : 'What should happen with the picked element?'
    case 'next-step':
      if (session.change?.broken != null) return 'Waiting for your answer'
      return session.movedByHand !== null ? 'Waiting for your choice' : 'Pointing is paused'
    case 'confirm':
      return 'Waiting for you to confirm this step'
    case 'first-request':
      return 'Waiting for you to send the request'
    case 'approval':
    case 'value':
    case 'questions':
    case 'effect-question':
    case 'screenshot':
      return 'Waiting for your answer'
    case 'proposing':
    case 'running':
    case 'goal-set':
      return 'Working on this step'
    default:
      return null
  }
}

/** The question when a removed step takes later ones with it. */
export function removeQuestionLine(question: { steps: string[]; condition?: true }): string {
  if (question.condition === true) return `This condition has ${question.steps.length} more ${question.steps.length === 1 ? 'step' : 'steps'} in its comparisons and paths. ${question.steps.length === 1 ? 'It goes' : 'They go'} with it:`
  return `This step opens a page or starts a repeat, so ${question.steps.length === 1 ? 'the step after it was' : `the ${question.steps.length} steps after it were`} made on a page that would no longer be reached. ${question.steps.length === 1 ? 'It goes' : 'They go'} with it:`
}

/** One tried item in plain words: its name, what was read, whether it met the condition, what failed. */
export function trialItemLine(item: { name: string; values: Array<{ name: string; value: string }>; matched: boolean | null; failed?: { step: string; reason: string } }): string {
  const read = item.values.map((value) => `${value.name}: ${value.value}`).join('; ')
  const verdict = item.matched === null ? '' : item.matched ? ' — meets the condition' : ' — does not meet the condition'
  const failure = item.failed !== undefined ? ` — “${item.failed.step}” failed: ${item.failed.reason}` : ''
  return `${item.name}${read !== '' ? ` (${read})` : ''}${verdict}${failure}`
}

/**
 * The steps of the repeat worth pointing at again after a trial: the ones that failed, and the conditions when no
 * item met them (the wrong text may have been read). Only steps that can be changed.
 */
export function trialFixes(trial: { items: Array<{ matched: boolean | null; failed?: { stepId?: string } }>; hasCondition: boolean }, steps: ReadonlyArray<BuilderStepView>): BuilderStepView[] {
  const failed = new Set(trial.items.map((item) => item.failed?.stepId))
  const noneMet = trial.hasCondition && trial.items.length > 0 && trial.items.every((item) => item.matched !== true)
  return steps.filter((step) => step.canChange === true && (failed.has(step.id) || (noneMet && step.kind === 'condition')))
}
export const TRIAL_FIX_NOTE = 'If a step failed or read the wrong text, point at its element again. WebChores then looks for something that is the same on every item, such as the label beside a value.'
export const pointAgainLabel = (step: { number: number }): string => `Point again for step ${step.number}`

/** Said under a trial that went well once the repeat has ended: nothing is left to do for it. */
export const TRIAL_DONE_NOTE = `The steps work on the other items too. Press “${FINISH_LABEL}” below to finish and test the workflow, or add a step after the list.`
export function trialWentWell(trial: { items: Array<{ matched: boolean | null; failed?: unknown }>; ended: string; hasCondition: boolean }): boolean {
  return trial.items.length > 0 && trial.ended !== 'stopped' && trial.items.every((item) => item.failed === undefined) && (!trial.hasCondition || trial.items.some((item) => item.matched === true))
}

/** What the trial as a whole showed. */
export function trialSummary(trial: { items: Array<{ matched: boolean | null; failed?: unknown }>; ended: 'limit' | 'both-seen' | 'list-end' | 'stopped'; hasCondition: boolean }): string {
  const count = trial.items.length
  if (count === 0) return 'There was no other item to try.'
  const failed = trial.items.filter((item) => item.failed !== undefined).length
  const matched = trial.items.filter((item) => item.matched === true).length
  const parts: string[] = [`Tried ${count} other item${count === 1 ? '' : 's'}.`]
  if (trial.hasCondition) {
    if (matched === 0) parts.push(`None of them meets the condition${trial.ended === 'limit' ? '' : ' that was tried'}: the values that were read are shown, check that the text is right.`)
    else parts.push(`${matched} meet${matched === 1 ? 's' : ''} the condition and ${count - matched - failed} do${count - matched - failed === 1 ? 'es' : ''} not.`)
  }
  if (failed > 0) parts.push(`${failed} had a step that failed; the repeat stays open.`)
  if (trial.ended === 'stopped') parts.push('Trying stopped because the list page could not be opened again.')
  return parts.join(' ')
}

/* Questions with options (add-builder-conditions-and-paging 8.2) */
export const QUESTION_CHOOSE_LABEL = 'Choose…'
export const QUESTION_OTHER_LABEL = 'Another answer…'
/** The select value that opens the free-text box (never sent). */
export const QUESTION_OTHER_VALUE = '__other__'

/* Cards for a condition, a row and result pages (8.3) */

/** What kind of special card the confirm pane shows, or null for an ordinary step. */
export function specialCardOf(session: BuilderSessionStatus): 'condition' | 'row' | 'pages' | null {
  const proposal = session.proposal
  if (proposal === null) return null
  if (proposal.condition !== undefined) return 'condition'
  if (proposal.row !== undefined) return 'row'
  if (proposal.pages !== undefined) return 'pages'
  return null
}

/** The rule of the comparison on the card in plain words. */
export function conditionRuleLine(condition: { is: string; value: string; join: 'all' | 'any'; earlier?: string[]; further?: boolean }, name = 'the value'): string {
  const word = COMPARISON_WORDS[condition.is] ?? condition.is
  const own = condition.is === 'empty' || condition.is === 'not_empty' ? `${name} ${word}` : `${name} ${word} “${condition.value}”`
  const earlier = condition.earlier ?? []
  if (earlier.length === 0) return `${own}. Capital letters do not matter.`
  return `${earlier.join(condition.join === 'all' ? ' and ' : ' or ')}${condition.join === 'all' ? ' and ' : ' or '}${own}.`
}

export const COMPARISON_WORDS: Record<string, string> = {
  contains: 'contains',
  not_contains: 'does not contain',
  equals: 'equals',
  not_equals: 'does not equal',
  less: 'is less than',
  less_or_equal: 'is at most',
  greater: 'is more than',
  greater_or_equal: 'is at least',
  empty: 'is empty',
  not_empty: 'is not empty',
}

/** The verdict on the page on screen. */
export function conditionVerdictLine(matched: boolean | undefined): string {
  return matched === true ? '✓ The condition is met on the page on screen.' : 'The condition is not met on the page on screen.'
}

/** One comparison's result for the card: its sentence, met or not, and why a number could not be read. */
export function comparisonResultLine(result: { sentence: string; met: boolean; unreadable?: 'left' | 'right'; reason?: 'none' | 'several' | 'unclear' }): string {
  if (result.unreadable === 'left') {
    return `${result.sentence}: not met, ${result.reason === 'several' ? 'the text holds several numbers' : result.reason === 'unclear' ? 'the decimal sign is unclear' : 'no number was found in it'}`
  }
  return `${result.sentence}: ${result.met ? 'met' : 'not met'}`
}

export const NUMBER_QUESTION_LINE = 'The number on the page is written with a single separator. Is it a decimal point or a thousands sign?'
export const AFTER_CONDITION_SKIP_LABEL = 'Skip the steps that follow'
export const AFTER_CONDITION_PATH_LABEL = 'Do other steps instead'
export const END_PATH_LABEL = 'End this path'

/** Tabs (add-condition-paths-tabs-and-google-files, group 5). */
export const OPEN_TAB_LABEL = 'Open another tab…'
export const OPEN_TAB_SUBMIT_LABEL = 'Open the tab'
export const FRONT_SITE_WHY =
  'Chrome hides a tab’s address from WebChores until you allow its site. Copy the address from the address bar and paste it here; for a site you have allowed, this is not asked.'
export const frontSiteLine = (host: string): string => `The tab in front: ${host}`
export const goToTabLabel = (name: string): string => `Go to ${name}`
export const workingInTabLine = (name: string): string => `Working in the tab “${name}”`

/** The host of an address typed in the tab form, or null when it is none. */
export function hostOfAddress(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname : null
  } catch {
    return null
  }
}
export const FIND_PATH_ITEM_LABEL = 'Find one that goes this way'

/** The page shown does not lead to the path being built. */
export function pathDoesNotFitLine(name: string, canFind: boolean): string {
  return canFind
    ? `The item shown does not lead to “${name}”. Look through the list for one that does, or build the path on this item anyway.`
    : `The page shown does not lead to “${name}”. Go on to a page that does, or build the path here anyway.`
}

/** What stood at the picked place when the condition did not match. */
export function conditionReadLine(readText: string | undefined): string {
  const text = (readText ?? '').trim()
  return text === '' ? 'There was no text at the place you pointed at.' : `There it says: “${text}${text.length >= 200 ? '…' : ''}”`
}
export const CONDITION_POINT_AGAIN_LABEL = 'Point somewhere else'
export const CONDITION_KEEP_LABEL = 'Keep it: this item should be left out'

export const CONDITION_OTHERS_LINE = 'What follows runs only when the condition is met, unless you choose two paths next. Here you keep going on this page.'
export const ROW_NOTHING_WRITTEN_LINE = 'Nothing is written now. One row per item is added when the workflow runs.'

/** The row's columns as "Name ← where it comes from". */
export function rowColumnLines(row: { columns: Array<{ name: string; from: string }> }): string[] {
  return row.columns.map((column) => `${column.name} ← ${column.from === 'page_url' ? 'the address of the page' : `the value “${column.from}”`}`)
}

export function pagesCardLine(pages: { itemsOnNextPage: number; itemsOnFirstPage: number }): string {
  const count = (n: number): string => `${n} item${n === 1 ? '' : 's'}`
  return `Page 2 opened and shows ${count(pages.itemsOnNextPage)} (page 1 has ${pages.itemsOnFirstPage}). The workflow goes through all result pages.`
}

/** The moved-page notice's words (null while the page is where the last step ended). */
export function movedNotice(session: BuilderSessionStatus): string | null {
  if (session.movedByHand === null) return null
  return 'The page is not where the last step ended, and the workflow would not repeat that move. Go back to that page, or continue from here.'
}

/**
 * When "Cancel this step" is shown: a step is open, from the picked element to
 * the decision about the step that ran. While something is done on the page
 * ('running') it is shown but waits.
 */
export function canCancelStep(session: BuilderSessionStatus): boolean {
  // A step that is being changed is open too; the question about the later steps has its own buttons.
  if (session.change != null) return session.change.broken === null
  if (session.status === 'pick') return session.picked !== null
  if (['running', 'approval', 'confirm', 'effect-question', 'value'].includes(session.status)) return true
  // Without an instruction these are about where an edit begins: no step is open yet.
  return session.instruction !== null && ['first-request', 'proposing', 'questions', 'screenshot', 'error'].includes(session.status)
}

/** Why the AI is working, in plain words (null when nothing specific applies). */
export function instructionLine(session: BuilderSessionStatus): string | null {
  return session.instruction?.kind === 'user' ? `Carrying out: “${session.instruction.text}”` : null
}

/* ------------------------------------------------------------------ */
/* Cap / trial / plan refusals (teaching-loop spec: WHICH cap, when it  */
/* resets, and always the own-key route)                                */
/* ------------------------------------------------------------------ */

/** One cap/limit refusal as the session pane renders it. */
export interface BuilderErrorView {
  /** The plain line naming which cap was reached (or the plain failure). */
  line: string
  /** When it resets, in the user's local time — null when unknown. */
  resetLine: string | null
  /** The own-key route is the offered way out (never for an account that is not connected yet). */
  offerOwnKey: boolean
  /** True when the hosted upgrade path renders beside the line (plan-required). */
  upgrade: boolean
  /** True when the way on is connecting an account: no plan and no own key is mentioned. */
  connect?: true
}

/** The reset instant in the panel's plain voice: the local date and time. */
export function formatResetTime(resetsAtIso: string): string {
  const at = new Date(resetsAtIso)
  if (Number.isNaN(at.getTime())) return 'later'
  return at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

const CAP_SCOPE_LINES: Record<'month' | 'workflow' | 'trial', string> = {
  month: 'Drafting stopped — the monthly hosted AI limit for your account is reached.',
  workflow: 'Drafting stopped — the daily attempt limit for this workflow is reached.',
  trial: 'The hosted AI trial cap for your account is reached.',
}

const OWN_KEY_OFFER_LINE = 'The own-key route still works — your own API key has no such limit.'
export { OWN_KEY_OFFER_LINE }
export const PLAN_REQUIRED_LINE = 'AI drafting through our hosted service needs the Solo plan. Nothing was sent.'

/**
 * THE cap-refusal mapping (contract item 3): prefers the failed action's
 * reply (`errorKind`/`capScope`/`resetsAt`), falls back to the session's
 * `lastError`, and returns null when neither names a cap — the caller then
 * renders the plain error text as before.
 */
export function capNoticeView(input: {
  reply?: BuilderResultReply | null
  session?: BuilderSessionStatus | null
}): BuilderErrorView | null {
  const kind = input.reply?.errorKind ?? input.session?.lastError?.kind
  const scope = input.reply?.capScope ?? input.session?.lastError?.scope
  const resetsAt = input.reply?.resetsAt ?? input.session?.lastError?.resetsAt
  if (kind === 'not-connected') {
    return { line: NOT_CONNECTED_LINE, resetLine: null, offerOwnKey: false, upgrade: false, connect: true }
  }
  if (kind === 'plan-required') {
    return { line: PLAN_REQUIRED_LINE, resetLine: null, offerOwnKey: true, upgrade: true }
  }
  if (scope !== undefined) {
    const line = CAP_SCOPE_LINES[scope]
    if (line !== undefined) {
      return {
        line,
        resetLine: resetsAt !== undefined ? `It resets ${formatResetTime(resetsAt)}.` : null,
        offerOwnKey: true,
        upgrade: false,
      }
    }
  }
  if (kind !== undefined && kind.includes('trial')) {
    return {
      line: 'The hosted AI trial is at capacity right now (the global trial limit).',
      resetLine: resetsAt !== undefined ? `It resets ${formatResetTime(resetsAt)}.` : null,
      offerOwnKey: true,
      upgrade: false,
    }
  }
  return null
}

/* ------------------------------------------------------------------ */
/* Usage totals (task 6.1's debug view)                                */
/* ------------------------------------------------------------------ */

/** `12399` → `"12.4k"`, `5600` → `"5.6k"`, `812` → `"812"` — deterministic, no locale. */
export function usageCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0'
  if (n >= 1000) return `${(Math.round(n / 100) / 10).toFixed(1)}k`
  return String(Math.round(n))
}

/** Micro-USD → `"$0.0123"` (4 decimals — the debug view's resolution). */
export function usageCostUsd(costMicroUsd: number): string {
  if (!Number.isFinite(costMicroUsd) || costMicroUsd < 0) return '$0.0000'
  return `$${(costMicroUsd / 1_000_000).toFixed(4)}`
}

/**
 * The totals line: `"$0.0123 · 4 calls · 12.3k tokens in · 5.6k tokens out"`
 * — counts only, the debug view's plain wording.
 */
export function usageTotalsLine(totals: { calls: number; inputTokens: number; outputTokens: number; costMicroUsd: number }): string {
  return `${usageCostUsd(totals.costMicroUsd)} · ${usageCount(totals.calls)} calls · ${usageCount(totals.inputTokens)} tokens in · ${usageCount(totals.outputTokens)} tokens out`
}

/** The LAST row's outline size, or null without rows: `"Last request outline: 120 entries · 18.4k characters"`. */
export function usageOutlineLine(rows: readonly BuilderUsageRow[]): string | null {
  const last = rows.at(-1)
  if (last === undefined) return null
  return `Last request outline: ${usageCount(last.outlineEntries)} entries · ${usageCount(last.outlineChars)} characters`
}

/** The disclosure's honest scope line (totals cover every stored session). */
export const USAGE_SCOPE_NOTE =
  'Counts from every stored builder session on this device (newest 500 calls). No request or answer text is stored; hosted calls’ tokens are counted on the server.'

/* ------------------------------------------------------------------ */
/* Session mode (build vs edit)                                        */
/* ------------------------------------------------------------------ */

/** The session header's mode word: "Building" / "Editing" (default build). */
export function sessionModeLabel(session: BuilderSessionStatus): string {
  return session.mode === 'edit' ? 'Editing' : 'Building'
}

/** True when the session is an EDIT session. */
export function isEditMode(session: BuilderSessionStatus): boolean {
  return session.mode === 'edit'
}

/** The stored draft's change note (undefined on a build session's draft). */
export function draftChangeNote(draft: NonNullable<BuilderSessionStatus['draft']>): string | undefined {
  return draft.changeNote
}

/** The labels and notes of the group choice shown while pointing (add-point-first-building 3.4). */
export interface PickedGroupChoiceView {
  onlyLabel: string
  allLabel: string
  /** Why "All N similar" cannot be chosen, or null. */
  blockedNote: string | null
  /** What the last click in the page did, or null. */
  clickNote: string | null
  chosen: boolean
  choosable: boolean
}

export function pickedGroupChoiceView(group: BuilderPickedGroupView | null | undefined): PickedGroupChoiceView | null {
  if (group === undefined || group === null) return null
  const notes: Record<NonNullable<BuilderPickedGroupView['lastClick']>, string> = {
    added: 'Added. The group now has this number of elements.',
    removed: 'Taken out. The group now has this number of elements.',
    'no-rule': 'These elements cannot be told apart by one rule, so the last click was undone.',
    unchanged: 'That is the element you started with.',
  }
  return {
    onlyLabel: 'Only this one',
    allLabel: `All ${group.count} similar`,
    blockedNote:
      group.choosable
        ? null
        : group.blocked === 'repeat-levels'
          ? 'Repeats can only be placed three levels deep, so only this one is possible.'
          : 'A part is already repeated for each item, so only this one is possible.',
    clickNote: group.lastClick === undefined ? null : notes[group.lastClick],
    chosen: group.chosen,
    choosable: group.choosable,
  }
}

/** Every name a confirmed read step already uses, from the list the panel shows; `except`: the step being renamed. */
function valueNamesInUse(session: BuilderSessionStatus, except?: string): Set<string> {
  const names = new Set<string>()
  for (const entry of session.stepList ?? []) {
    for (const step of 'steps' in entry ? entry.steps : [entry]) if (step.value !== undefined && step.id !== except) names.add(step.value)
  }
  return names
}

/** What is wrong with a value's name, in the card's words, or null. */
export function valueNameProblem(session: BuilderSessionStatus, name: string, except?: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return 'Use letters, digits and underscores, starting with a letter.'
  if (valueNamesInUse(session, except).has(name)) return `The name “${name}” is taken by another step. Choose another.`
  return null
}

/* ------------------------------------------------------------------ */
/* The start screen (add-ai-led-building 3.2)                          */
/* ------------------------------------------------------------------ */

export const START_QUESTION = 'What do you want done?'
export const START_LABEL = 'Start'
export const NO_PAGE_LINE = 'Open the page where the job starts, then come back here.'
export const HIDDEN_PAGE_LINE = 'Click the WebChores icon in Chrome’s toolbar to use this page.'
export const PAGE_TEXT_LINE = 'While you build, the text of the pages you work on is sent to the AI. What is typed into fields is hidden.'
export const PAGE_TEXT_LINK_LABEL = 'What is sent, in full'
/** Beside "Start" when the AI leads (decision 064). */
export const ACTS_ALONE_LINE =
  'The AI then clicks and types on the page by itself, signed in as you. It can send, change or delete things there. It asks you before anything it recognises as a payment. You can stop it at any time.'
const NAME_MAX = 40

/** A first name for the workflow: the first words of the sentence (it can be changed later). */
export function nameFromSentence(sentence: string): string {
  const text = sentence.replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  const cut = text.length <= NAME_MAX ? text : text.slice(0, NAME_MAX + 1).replace(/\s+\S*$/, '').slice(0, NAME_MAX)
  return cut.charAt(0).toUpperCase() + cut.slice(1)
}
