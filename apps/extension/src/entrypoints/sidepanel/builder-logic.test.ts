/**
 * Pure tests for the guided-builder view logic (add-guided-builder tasks
 * 4.1/4.4): the pane mapping, the approve/confirm gates ("approve button
 * only when needs-approval", "no confirm when checks failed"), the
 * proposal/check/pick/draft lines, the attempt counter, the trial mapping,
 * the route picker's hosted+own-key-only rule, and the start validation.
 * Plain Node, no react — the drafting-logic.test.ts rule.
 */

import { describe, expect, test } from 'vitest'
import type { BuilderProposalView, BuilderSessionStatus, BuilderStepResultView } from '../../lib/protocol'
import {
  BUILDER_ROUTE_OPTIONS,
  FIRST_REQUEST_HEADING,
  MODEL_TESTED_LINE,
  MODEL_UNTESTED_LINE,
  SENT_TEXT_NOTE,
  builderCounterLine,
  builderPane,
  builderRouteLabel,
  builderTrialView,
  canApprove,
  canConfirm,
  capNoticeView,
  draftChangeNote,
  draftReadyLine,
  isEditMode,
  isFirstRequest,
  keyGuideLines,
  modelCheckResult,
  outlineEntryLine,
  pendingRequestText,
  pickedLine,
  proposalEffectLine,
  proposalExpectLine,
  proposalHeadline,
  proposalValueLine,
  replayLine,
  sentDataLines,
  sessionModeLabel,
  standingLabel,
  standingQuestionViews,
  toCheckView,
  usageCostUsd,
  usageCount,
  usageOutlineLine,
  usageTotalsLine,
  validateBuilderStart,
  canDropInstruction,
  instructionLine,
  movedNotice,
  openRepeatLine,
  similarChoiceView,
} from './builder-logic'
import type { PlanPanelState } from './plan-logic'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const entry = { id: 'e12', role: 'button', name: 'Search', nearby: 'Search invoices' }

const proposal = (overrides: Partial<BuilderProposalView> = {}): BuilderProposalView => ({
  step: 2,
  kind: 'click',
  targetId: 'e12',
  entry,
  effect: 'needs-approval',
  ...overrides,
})

const stepResult = (overrides: Partial<BuilderStepResultView> = {}): BuilderStepResultView => ({
  step: 2,
  resultLine: 'Now on “Monthly reports”. Next time I’ll check that this heading appears.',
  checks: { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: true },
  checkNotes: [],
  ...overrides,
})

const session = (overrides: Partial<BuilderSessionStatus> = {}): BuilderSessionStatus => ({
  workflowId: 'wf_build',
  name: 'Monthly statement',
  origin: 'portal.supplier.example',
  startUrl: 'https://portal.supplier.example/',
  goal: 'download last month’s invoice PDF',
  provider: 'hosted',
  status: 'proposing',
  mode: 'build',
  startedAt: '2026-12-11T09:00:00.000Z',
  stepCount: 2,
  attemptsUsed: 1,
  attemptsRemaining: { session: 2, day: 9 },
  say: 'Opening the invoices page.',
  proposal: null,
  stepResult: null,
  questions: null,
  screenshotReason: null,
  picked: null,
  pendingValueName: null,
  effectQuestionStep: null,
  standingAnswers: null,
  pendingRequest: null,
  lastError: null,
  draft: null,
  error: null,
  moneyBlocked: null,
  instruction: null,
  steps: [],
  openRepeat: null,
  movedByHand: null,
  notice: null,
  ...overrides,
})

const plan = (overrides: Partial<PlanPanelState> = {}): PlanPanelState => ({
  paired: true,
  known: true,
  plan: 'free',
  entitlements: { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: false },
  billingUrl: 'https://web.example/billing',
  hostedAiAvailable: true,
  plansUrl: 'https://web.example/billing',
  subprocessorsUrl: null,
  connectorMcpUrl: null,
  ...overrides,
})

/* ------------------------------------------------------------------ */
/* Pane mapping                                                        */
/* ------------------------------------------------------------------ */

describe('builderPane', () => {
  test('null session → idle', () => {
    expect(builderPane(null)).toBe('idle')
  })

  test('goal-set / proposing / running fold into working', () => {
    expect(builderPane(session({ status: 'goal-set' }))).toBe('working')
    expect(builderPane(session({ status: 'proposing' }))).toBe('working')
    expect(builderPane(session({ status: 'running' }))).toBe('working')
  })

  test('every decision status maps to its own pane', () => {
    expect(builderPane(session({ status: 'approval' }))).toBe('approval')
    expect(builderPane(session({ status: 'confirm' }))).toBe('confirm')
    expect(builderPane(session({ status: 'effect-question' }))).toBe('effect-question')
    expect(builderPane(session({ status: 'questions' }))).toBe('questions')
    expect(builderPane(session({ status: 'pick' }))).toBe('pick')
    expect(builderPane(session({ status: 'screenshot' }))).toBe('screenshot')
    expect(builderPane(session({ status: 'value' }))).toBe('value')
    expect(builderPane(session({ status: 'standing-questions' }))).toBe('standing-questions')
    expect(builderPane(session({ status: 'replay' }))).toBe('replay')
    expect(builderPane(session({ status: 'draft-ready' }))).toBe('draft-ready')
    expect(builderPane(session({ status: 'limit-reached' }))).toBe('limit')
    expect(builderPane(session({ status: 'error' }))).toBe('error')
  })
})

/* ------------------------------------------------------------------ */
/* The approve gate                                                    */
/* ------------------------------------------------------------------ */

describe('approve gate', () => {
  test('Approve renders only while the proposal needs approval', () => {
    expect(canApprove(proposal({ effect: 'needs-approval' }))).toBe(true)
    expect(canApprove(proposal({ effect: 'auto' }))).toBe(false)
    expect(canApprove(null)).toBe(false)
  })

  test('the proposal card leads with the step, the masked target, value and expect', () => {
    const view = proposal({ kind: 'type', value: '{{v1}}', expectText: 'The list shows December' })
    expect(proposalHeadline(view)).toBe('Step 2: Type into “Search”')
    expect(proposalValueLine(view)).toBe('Text to enter: {{v1}}')
    expect(proposalExpectLine(view)).toBe('Expected after: The list shows December')
    expect(proposalEffectLine(view)).toBe('This step asks you before anything happens.')
    expect(proposalEffectLine(proposal({ effect: 'auto' }))).toBe('This step runs on its own — it only reads or moves around.')
  })

  test('an unnamed target falls back to the outline id; extract reads its value name', () => {
    expect(proposalHeadline(proposal({ entry: null }))).toBe('Step 2: Click “e12”')
    expect(proposalValueLine(proposal({ kind: 'extract', value: 'total' }))).toBe('Reads the value into the input “total”.')
    expect(proposalValueLine(proposal())).toBeNull()
    expect(proposalExpectLine(proposal())).toBeNull()
  })

  test('the masked outline entry line names role and name, never a selector', () => {
    expect(outlineEntryLine(entry)).toBe('button “Search”')
    expect(outlineEntryLine(null)).toBeNull()
    expect(JSON.stringify(outlineEntryLine(entry))).not.toContain('css=')
  })
})

/* ------------------------------------------------------------------ */
/* The confirm gate                                                    */
/* ------------------------------------------------------------------ */

describe('confirm gate (no confirm when a check failed)', () => {
  test('all checks pass → confirm allowed, the one-line result shows', () => {
    const view = toCheckView(stepResult())
    expect(view?.allPassed).toBe(true)
    expect(canConfirm(stepResult())).toBe(true)
    expect(view?.resultLine).toContain('Monthly reports')
    expect(view?.notes).toEqual([])
  })

  test('a failed check suppresses confirm and shows the failure notes', () => {
    const failed = stepResult({ checks: { expectedMet: false, locatorUnique: true, noOpenEffectQuestion: true }, checkNotes: ['The heading “Monthly reports” is not on the page.'] })
    expect(canConfirm(failed)).toBe(false)
    const view = toCheckView(failed)
    expect(view?.allPassed).toBe(false)
    expect(view?.notes).toEqual(['The heading “Monthly reports” is not on the page.'])
  })

  test('failed checks without session notes get plain fallback lines', () => {
    const view = toCheckView(stepResult({ checks: { expectedMet: true, locatorUnique: false, noOpenEffectQuestion: false } }))
    expect(view?.allPassed).toBe(false)
    expect(view?.notes).toContain('The target was not found exactly once — the matches are outlined on the page.')
    expect(view?.notes).toContain('An effect question is still open for this step.')
  })

  test('null step result → no view and no confirm', () => {
    expect(toCheckView(null)).toBeNull()
    expect(canConfirm(null)).toBe(false)
  })

  test('the three chips carry the decision-3 labels in order', () => {
    expect(toCheckView(stepResult())?.chips.map((chip) => chip.label)).toEqual(['Expected result met', 'Target found exactly once', 'No open effect question'])
  })
})

/* ------------------------------------------------------------------ */
/* Attempt counter                                                     */
/* ------------------------------------------------------------------ */

describe('attempt counter', () => {
  test('used and remaining both show, in the shared plain wording', () => {
    const line = builderCounterLine(session({ stepCount: 2, attemptsUsed: 1, attemptsRemaining: { session: 2, day: 9 } }))
    expect(line).toContain('Steps confirmed: 2')
    expect(line).toContain('2 of 3 attempts left this session')
    expect(line).toContain('9 of 10 left today')
  })

  test('a spent session never shows negative numbers', () => {
    expect(builderCounterLine(session({ attemptsRemaining: { session: 0, day: 0 } }))).toContain('0 of 3 attempts left this session')
  })
})

/* ------------------------------------------------------------------ */
/* Pick mode                                                           */
/* ------------------------------------------------------------------ */

describe('pick mode lines', () => {
  test('a picked element names role and name', () => {
    expect(pickedLine(entry)).toBe('Pointed at: button “Search”')
  })

  test('an out-of-outline pick says so plainly (id only)', () => {
    expect(pickedLine({ id: 'e9', role: '', name: '', nearby: '' })).toBe('Pointed at: e9')
    expect(pickedLine(null)).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Draft + replay                                                      */
/* ------------------------------------------------------------------ */

describe('draft + replay lines', () => {
  test('replay running / passed / failed each read plainly', () => {
    expect(replayLine({ version: 4, replayPassed: null })).toContain('Testing the draft')
    expect(replayLine({ version: 4, replayPassed: true })).toContain('passed')
    expect(replayLine({ version: 4, replayPassed: false, replayError: 'step 3 timed out' })).toContain('step 3 timed out')
    expect(replayLine({ version: 4, replayPassed: false })).toContain('failed')
  })

  test('the draft-ready card names the version', () => {
    expect(draftReadyLine({ version: 4, replayPassed: true })).toBe('Draft version 4 is stored — the replay passed.')
  })
})

/* ------------------------------------------------------------------ */
/* "Show what is sent"                                                 */
/* ------------------------------------------------------------------ */

describe('show what is sent', () => {
  test('the disclosure lists the goal, the masked outline and the choices — no exact text (the gap)', () => {
    const lines = sentDataLines(session({ proposal: proposal() }))
    expect(lines.some((line) => line.includes('download last month’s invoice PDF'))).toBe(true)
    expect(lines.some((line) => line.includes('{{v1}}'))).toBe(true)
    expect(lines.some((line) => line.includes('e12'))).toBe(true)
    expect(lines.some((line) => line.includes('confirmed steps'))).toBe(true)
    // The honest gap note: no byte-exact request text exists on the wire.
    expect(SENT_TEXT_NOTE).toContain('not shown in this build')
  })
})

/* ------------------------------------------------------------------ */
/* Standing questions                                                  */
/* ------------------------------------------------------------------ */

describe('standing question views', () => {
  test('pre-filled from the session, schema values mapped to plain labels', () => {
    const views = standingQuestionViews({ nothingFound: 'succeed_empty', several: 'ask' })
    expect(views).toHaveLength(2)
    expect(views[0]?.chosen).toBe('succeed_empty')
    expect(views[1]?.chosen).toBe('ask')
    expect(standingLabel('nothingFound', 'succeed_empty')).toBe('End the run without a file')
    expect(standingLabel('several', 'stop')).toBe('Stop the run')
    expect(standingLabel('several', 'nonsense')).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Route picker: hosted + own key ONLY                                 */
/* ------------------------------------------------------------------ */

describe('builder route picker', () => {
  test('routes C (connector) and D (paste) NEVER appear', () => {
    const values = BUILDER_ROUTE_OPTIONS.map((option) => option.value)
    expect(values).toEqual(['hosted', 'anthropic', 'google'])
    expect(values).not.toContain('manual')
    expect(values).not.toContain('connector')
  })

  test('own-key entries know their key provider; hosted needs none', () => {
    expect(BUILDER_ROUTE_OPTIONS.map((option) => option.keyProvider)).toEqual([null, 'anthropic', 'google'])
  })

  test('route labels stay plain', () => {
    expect(builderRouteLabel('hosted')).toBe('Hosted AI')
    expect(builderRouteLabel('anthropic')).toBe('Your Anthropic key')
    expect(builderRouteLabel('google')).toBe('Your Google key')
  })
})

/* ------------------------------------------------------------------ */
/* Trial mapping (task 4.4)                                            */
/* ------------------------------------------------------------------ */

describe('builderTrialView', () => {
  test('unused: the first-workflow-free line', () => {
    const view = builderTrialView(plan(), { state: 'unused' })
    expect(view.kind).toBe('unused')
    expect(view.line).toContain('first workflow is free')
    expect(view.costLine).toBeNull()
    expect(view.upgradeUrl).toBe('https://web.example/billing')
  })

  test('in-progress with cost renders the state AND the cost when the device knows it', () => {
    const view = builderTrialView(plan(), { state: 'in-progress', costUsd: 0.42 })
    expect(view.kind).toBe('in-progress')
    expect(view.costLine).toBe('Trial cost so far: $0.42.')
  })

  test('used: the upgrade path AND the own-key route, in plain words', () => {
    const view = builderTrialView(plan(), { state: 'used' })
    expect(view.kind).toBe('used')
    expect(view.line).toContain('Solo')
    expect(view.line).toContain('own-key')
  })

  test('the entitled plan never shows a trial line', () => {
    const entitled = plan({ entitlements: { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }, plan: 'solo' })
    const view = builderTrialView(entitled, null)
    expect(view.kind).toBe('included')
  })

  test('GAP: without a trial field on the device, a free account reads the honest unknown line', () => {
    const view = builderTrialView(plan(), null)
    expect(view.kind).toBe('unknown')
    expect(view.line).toContain('first workflow is free')
    expect(view.line).toContain('Solo')
    expect(view.costLine).toBeNull()
  })

  test('an unreadable plan still renders something true, never a wrong plan', () => {
    expect(builderTrialView(null).kind).toBe('unknown')
  })
})

/* ------------------------------------------------------------------ */
/* Key guide + the model check                                         */
/* ------------------------------------------------------------------ */

describe('key guide + model check', () => {
  test('each provider gets its own short guide naming its origin', () => {
    expect(keyGuideLines('anthropic').some((line) => line.includes('api.anthropic.com'))).toBe(true)
    expect(keyGuideLines('google').some((line) => line.includes('generativelanguage.googleapis.com'))).toBe(true)
  })

  test('the model check mirrors the tested lists — no network', () => {
    expect(modelCheckResult('anthropic', 'claude-sonnet-5-5')).toBe('tested')
    expect(modelCheckResult('google', 'gemini-3.5-flash')).toBe('tested')
    expect(modelCheckResult('anthropic', 'claude-3-not-a-model')).toBe('untested')
    expect(MODEL_TESTED_LINE).toContain('tested list')
    expect(MODEL_UNTESTED_LINE).toContain('not on our tested list')
  })
})

/* ------------------------------------------------------------------ */
/* Start validation                                                    */
/* ------------------------------------------------------------------ */

describe('validateBuilderStart', () => {
  test('empty name and empty goal refuse with the session’s own wording', () => {
    expect(validateBuilderStart({ instruction: '', goal: 'x', name: '  ' })).toEqual({ ok: false, error: 'Give the workflow a name first.' })
    expect(validateBuilderStart({ instruction: '  ', goal: '   ', name: 'Statement' }).ok).toBe(false)
    expect(validateBuilderStart({ instruction: '  ', goal: '   ', name: 'Statement' })).not.toEqual({ ok: true })
  })

  test('a named goal passes', () => {
    expect(validateBuilderStart({ instruction: '', goal: 'download the invoice', name: 'Invoice' })).toEqual({ ok: true })
  })
})

/* ------------------------------------------------------------------ */
/* The session contract: mode, first-request, change note              */
/* ------------------------------------------------------------------ */

describe('session mode + first-request (the landed contract)', () => {
  test('the pane maps the first-request hold; isFirstRequest + the pending text read the status', () => {
    const held = session({ status: 'first-request', pendingRequest: { text: 'You are building "Monthly statement". Outline: …', isFirst: true } })
    expect(builderPane(held)).toBe('first-request')
    expect(isFirstRequest(held)).toBe(true)
    expect(pendingRequestText(held)).toContain('You are building')
    expect(pendingRequestText(session({ status: 'proposing', pendingRequest: null }))).toBeNull()
    expect(pendingRequestText(session({ status: 'proposing', pendingRequest: { text: '', isFirst: false } }))).toBeNull()
    expect(FIRST_REQUEST_HEADING).toContain('nothing is sent yet')
  })

  test('mode labels + the edit check', () => {
    expect(sessionModeLabel(session())).toBe('Building')
    expect(sessionModeLabel(session({ mode: 'edit' }))).toBe('Editing')
    expect(isEditMode(session({ mode: 'edit' }))).toBe(true)
    expect(isEditMode(session())).toBe(false)
  })

  test("the draft's change note reads straight off the wire type", () => {
    expect(draftChangeNote({ version: 5, replayPassed: true, changeNote: 'Download the PDF instead of the CSV.' })).toBe(
      'Download the PDF instead of the CSV.',
    )
    expect(draftChangeNote({ version: 5, replayPassed: true })).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Cap / trial / plan refusal lines                                    */
/* ------------------------------------------------------------------ */

describe('capNoticeView (WHICH cap, when it resets, own-key always)', () => {
  test('the reply’s month scope names the monthly cap + the local reset', () => {
    const view = capNoticeView({ reply: { type: 'builder-result', request: 'builder-get-state', ok: false, session: null, errorKind: 'ai-cap', capScope: 'month', resetsAt: '2027-01-01T00:00:00.000Z' } })
    expect(view?.line).toContain('monthly hosted AI limit')
    expect(view?.resetLine).toContain('resets')
    expect(view?.resetLine).not.toBe('It resets later.')
    expect(view?.offerOwnKey).toBe(true)
    expect(view?.upgrade).toBe(false)
  })

  test('the workflow scope names the daily attempt limit; the trial scope names the trial cap', () => {
    expect(capNoticeView({ session: session({ status: 'error', lastError: { kind: 'ai-cap', scope: 'workflow', resetsAt: '2026-12-12T00:00:00.000Z' } }) })?.line).toContain(
      'daily attempt limit',
    )
    expect(capNoticeView({ session: session({ status: 'error', lastError: { kind: 'trial-capacity', scope: 'trial' } }) })?.line).toContain('trial')
  })

  test('plan-required renders the upgrade path; a nameless failure renders nothing', () => {
    const planRequired = capNoticeView({ reply: { type: 'builder-result', request: 'builder-get-state', ok: false, session: null, errorKind: 'plan-required' } })
    expect(planRequired?.upgrade).toBe(true)
    expect(planRequired?.line).toContain('Solo plan')
    expect(planRequired?.offerOwnKey).toBe(true)
    expect(capNoticeView({ reply: { type: 'builder-result', request: 'builder-get-state', ok: false, session: null, error: 'the page outline could not be built' } })).toBeNull()
    expect(capNoticeView({ session: session({ status: 'error', error: 'no pending turn' }) })).toBeNull()
  })

  test('an unparseable reset time degrades to "later", never a crash', () => {
    const view = capNoticeView({ reply: { type: 'builder-result', request: 'builder-get-state', ok: false, session: null, errorKind: 'ai-cap', capScope: 'trial', resetsAt: 'not-a-date' } })
    expect(view?.resetLine).toBe('It resets later.')
  })
})

/* ------------------------------------------------------------------ */
/* Usage formatting (task 6.1's debug view)                            */
/* ------------------------------------------------------------------ */

describe('usage formatting', () => {
  test('the totals line reads "$0.0123 · 4 calls · 12.3k tokens in · 5.6k tokens out"', () => {
    expect(usageTotalsLine({ calls: 4, inputTokens: 12_300, outputTokens: 5_600, costMicroUsd: 12_300 })).toBe(
      '$0.0123 · 4 calls · 12.3k tokens in · 5.6k tokens out',
    )
  })

  test('counts round to one decimal past 1000 and stay raw below', () => {
    expect(usageCount(12_399)).toBe('12.4k')
    expect(usageCount(5_600)).toBe('5.6k')
    expect(usageCount(812)).toBe('812')
    expect(usageCount(0)).toBe('0')
    expect(usageCount(-5)).toBe('0')
  })

  test('micro-USD formats with four decimals; nonsense stays $0.0000', () => {
    expect(usageCostUsd(12_300)).toBe('$0.0123')
    expect(usageCostUsd(0)).toBe('$0.0000')
    expect(usageCostUsd(1_000_000)).toBe('$1.0000')
    expect(usageCostUsd(Number.NaN)).toBe('$0.0000')
  })

  test('the outline line reads the LAST row; no rows → null', () => {
    const row = (overrides: Partial<{ outlineEntries: number; outlineChars: number }> = {}) => ({
      at: '2026-12-11T09:00:10.000Z',
      purpose: 'build-step' as const,
      route: 'own-key' as const,
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      sessionId: 's1',
      stepIndex: 1,
      inputTokens: 9_000,
      outputTokens: 300,
      costMicroUsd: 4_200,
      outlineEntries: 120,
      outlineChars: 18_400,
      ...overrides,
    })
    expect(usageOutlineLine([row(), row({ outlineEntries: 40, outlineChars: 6_000 })])).toBe('Last request outline: 40 entries · 6.0k characters')
    expect(usageOutlineLine([])).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Trial mapping from the plan cache (task 4.4)                        */
/* ------------------------------------------------------------------ */

describe('builderTrialView from the plan cache', () => {
  test('a plan-carried trial maps its state; in-progress shows the cost when present', () => {
    const withTrial = plan({ trial: { state: 'in-progress', costUsd: 0.31 } })
    const view = builderTrialView(withTrial)
    expect(view.kind).toBe('in-progress')
    expect(view.line).toContain('in progress')
    expect(view.costLine).toBe('Trial cost so far: $0.31.')
  })

  test('an absent trial degrades to the honest unknown line (never a wrong plan)', () => {
    const view = builderTrialView(plan())
    expect(view.kind).toBe('unknown')
    expect(view.line).toContain('first workflow is free')
    expect(view.costLine).toBeNull()
  })

  test('the used trial points at the upgrade and the unlimited own-key route', () => {
    const view = builderTrialView(plan({ trial: { state: 'used' } }))
    expect(view.kind).toBe('used')
    expect(view.line).toContain('Solo plan')
    expect(view.line).toContain('unlimited')
  })
})

describe('the user-led helpers (add-user-led-builder-steps)', () => {
  test('builderPane maps next-step to its own pane', () => {
    expect(builderPane(session({ status: 'next-step' }))).toBe('next-step')
  })

  test('the open repeat line names the number of items; none without a repeat', () => {
    expect(openRepeatLine(session())).toBeNull()
    expect(openRepeatLine(session({ openRepeat: { count: 12 } }))).toContain('one of 12 items')
  })

  test('the moved-page notice says the move would not be repeated', () => {
    expect(movedNotice(session())).toBeNull()
    expect(movedNotice(session({ movedByHand: { from: 'a', to: 'b' } }))).toContain('would not repeat that move')
  })

  test('an instruction can be dropped in the statuses that wait for the user, never during the effect question or a run', () => {
    const open = { kind: 'user' as const, text: 'open Billing' }
    for (const status of ['approval', 'confirm', 'questions', 'value', 'screenshot', 'error'] as const) {
      expect(canDropInstruction(session({ status, instruction: open }))).toBe(true)
    }
    for (const status of ['effect-question', 'running', 'proposing', 'next-step', 'standing-questions'] as const) {
      expect(canDropInstruction(session({ status, instruction: open }))).toBe(false)
    }
    expect(canDropInstruction(session({ status: 'confirm', instruction: null }))).toBe(false)
  })

  test('the instruction line says what the AI is doing', () => {
    expect(instructionLine(session())).toBeNull()
    expect(instructionLine(session({ instruction: { kind: 'user', text: 'open Billing' } }))).toContain('“open Billing”')
    expect(instructionLine(session({ instruction: { kind: 'suggest', text: 'x' } }))).toContain('suggesting')
    expect(instructionLine(session({ instruction: { kind: 'fix', text: 'x' } }))).toContain('fixing')
  })

  test('the similar choice names the count and preselects only what the AI understood', () => {
    expect(similarChoiceView(proposal())).toBeNull()
    const plain = similarChoiceView(proposal({ similar: { count: 12, names: ['A'] } }))
    expect(plain).toMatchObject({ onlyLabel: 'Only this one', allLabel: 'All 12 items', preselectedAll: false })
    expect(similarChoiceView(proposal({ similar: { count: 12, names: [] }, each: { count: 12, names: [] } }))?.preselectedAll).toBe(true)
  })

  test('the standing questions have no preselection without earlier answers', () => {
    expect(standingQuestionViews(null).map((view) => view.chosen)).toEqual(['', ''])
  })

  test('the start needs a first step or a goal', () => {
    expect(validateBuilderStart({ instruction: 'open Billing', goal: '', name: 'x' })).toEqual({ ok: true })
    expect(validateBuilderStart({ instruction: '', goal: '', name: 'x' }).ok).toBe(false)
  })
})

describe('pickActionsFor — reading in each row (add-point-first-building 6.4)', () => {
  const value = { role: 'generic', name: '120 EUR' }
  test('a value with look-alikes can be read in each row, until a repeat is open', async () => {
    const { pickActionsFor } = await import('./builder-logic')
    expect(pickActionsFor(value, false, 20).map((action) => action.kind)).toEqual(['read', 'read-rows'])
    expect(pickActionsFor(value, false, 1).map((action) => action.kind)).toEqual(['read'])
    expect(pickActionsFor(value, true, 20).map((action) => action.kind)).toEqual(['read', 'condition'])
  })
  test('the confirm card says the rows, and in how many of them the field was found', async () => {
    const { proposalEachLine } = await import('./builder-logic')
    const line = proposalEachLine({ each: { count: 20, names: [] }, inRow: { count: 20, presentIn: 17 } } as never)
    expect(line).toContain('each of the 20 rows')
    expect(line).toContain('17 of them')
  })
})
