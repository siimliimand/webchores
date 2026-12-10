/**
 * Pure tests for the repair-view logic (add-repair-flow tasks 3.5/3.6,
 * panel half): the pane derivation over the REAL protocol session shape,
 * the failure header's plain-language labels (the watch wording included),
 * the self-apply vs approve branching, the scope-widened flag, the hand-over
 * outcome → next-action mapping, and the limit/kept-proposal view. Plain
 * Node — no react, no browser runtime (vitest.config.ts default
 * environment), the same rigor as drafting-logic.test.ts.
 */

import { describe, expect, test } from 'vitest'
import type { RepairSessionStatus } from '../../lib/protocol'
import {
  DAY_ATTEMPT_LIMIT,
  HANDOVER_EVIDENCE_COPY,
  HANDOVER_WAITING_COPY,
  PASTE_ATTEMPT_NOTE,
  PROPOSAL_KEPT_COPY,
  QUESTIONS_TRUNCATED_NOTE,
  REPAIR_HOSTED_PLAN_NOTICE,
  REPAIR_LIMIT_COPY,
  SCOPE_WIDENED_NOTE,
  SESSION_ATTEMPT_LIMIT,
  attemptCounterText,
  failureHeadline,
  failureKindLabel,
  handoverNextAction,
  joinModelAnswers,
  proposalAction,
  repairCapNoticeCopy,
  repairPane,
  selfApplyRefusalCopy,
  toRepairLimitView,
} from './repair-logic'

/** A protocol-shaped repair session with every field the panel renders. */
function session(overrides: Partial<RepairSessionStatus> = {}): RepairSessionStatus {
  return {
    runId: 'run-1',
    workflowId: 'wf_portal',
    stepId: 's3',
    kind: 'not-found',
    provider: 'anthropic',
    status: 'active',
    startedAt: '2026-01-01T00:00:00.000Z',
    attemptsUsed: 0,
    attemptsRemaining: { session: SESSION_ATTEMPT_LIMIT, day: DAY_ATTEMPT_LIMIT },
    questions: null,
    questionsTruncated: false,
    copyText: null,
    lastProposal: null,
    ...overrides,
  }
}

describe('repairPane', () => {
  test('a run that is not waiting anymore is the gone pane (found: false)', () => {
    expect(repairPane(false, session())).toBe('gone')
    expect(repairPane(false, null)).toBe('gone')
  })

  test('no session lands on idle — the route choice', () => {
    expect(repairPane(true, null)).toBe('idle')
  })

  test('terminal statuses map to their panes', () => {
    expect(repairPane(true, session({ status: 'proposing', lastProposal: null }))).toBe('proposing')
    expect(repairPane(true, session({ status: 'limit_reached' }))).toBe('limit')
    expect(repairPane(true, session({ status: 'complete' }))).toBe('complete')
  })

  test('an active route-B session splits by what it waits for', () => {
    expect(repairPane(true, session({ status: 'active', questions: ['q?'] }))).toBe('questions')
    expect(repairPane(true, session({ status: 'active' }))).toBe('thinking')
    expect(repairPane(true, session({ status: 'active', provider: 'hosted' }))).toBe('thinking')
  })

  test('an active route-D session pastes whenever a copy text waits', () => {
    expect(repairPane(true, session({ status: 'active', provider: 'manual', copyText: 'the request' }))).toBe('paste')
    expect(repairPane(true, session({ status: 'active', provider: 'manual', questions: ['q?'], copyText: 'the relay block' }))).toBe('paste')
    // Mid-flight route D: the pending turn was consumed — thinking, not paste.
    expect(repairPane(true, session({ status: 'active', provider: 'manual', copyText: null }))).toBe('thinking')
  })
})

describe('failure header copy ("What changed")', () => {
  test('the three kinds have their plain-language labels, watch wording included', () => {
    expect(failureKindLabel('not-found')).toBe('the target is gone from the page')
    expect(failureKindLabel('ambiguous')).toBe('the target now matches several elements')
    expect(failureKindLabel('list-missing')).toBe('the list this watch reads is gone')
  })

  test('a missing kind falls back to the honest generic line', () => {
    expect(failureKindLabel(undefined)).toBe('a step no longer matches the page')
  })

  test('the headline names the failed step and the kind; the message rides separately', () => {
    expect(failureHeadline({ kind: 'list-missing', stepId: 's5', message: 'the watch list is gone' })).toBe(
      'Step s5 failed — the list this watch reads is gone.',
    )
    expect(failureHeadline({ kind: 'not-found', stepId: '', message: 'x' })).toBe('A step failed — the target is gone from the page.')
    expect(failureHeadline(null)).toBeNull()
  })
})

describe('proposal verdict (apply vs approve)', () => {
  test('a gate-passing proposal applies itself; a refused one goes to approval', () => {
    expect(proposalAction({ ok: true })).toBe('apply')
    expect(proposalAction({ ok: false, reason: 'the automation tab is gone' })).toBe('approve')
  })

  test('the refusal line carries the gate reason verbatim', () => {
    expect(selfApplyRefusalCopy('a saved test case failed on replay')).toBe(
      'This repair cannot apply itself — a saved test case failed on replay.',
    )
  })

  test('the scope-widened note demands careful review', () => {
    expect(SCOPE_WIDENED_NOTE).toBe('This repair widens scope — review it carefully')
  })
})

describe('hand-over outcome → next action (task 3.3 panel half)', () => {
  test('draft_stored fetches state and shows the proposal pane', () => {
    expect(handoverNextAction({ outcome: 'draft_stored' })).toEqual({ action: 'show-proposal' })
  })

  test('evidence offers the send-back (with the evidence present)', () => {
    expect(handoverNextAction({ outcome: 'evidence', evidence: 'clicked … (masked)' })).toEqual({ action: 'offer-evidence' })
    // An empty evidence string is an honest error, never an empty offer.
    expect(handoverNextAction({ outcome: 'evidence', evidence: '' })).toEqual({
      action: 'error',
      message: 'The capture came back empty — nothing was captured.',
    })
    expect(handoverNextAction({ outcome: 'evidence' })).toEqual({
      action: 'error',
      message: 'The capture came back empty — nothing was captured.',
    })
  })

  test('cancelled dismisses quietly', () => {
    expect(handoverNextAction({ outcome: 'cancelled' })).toEqual({ action: 'dismiss' })
  })

  test('the error outcomes resolve to short honest lines, the reply error verbatim when present', () => {
    expect(handoverNextAction({ outcome: 'timeout', error: 'from the background' })).toEqual({
      action: 'error',
      message: 'from the background',
    })
    expect(handoverNextAction({ outcome: 'timeout' })).toEqual({ action: 'error', message: 'Nothing was captured in time — the hand-over closed.' })
    expect(handoverNextAction({ outcome: 'no_tab' })).toEqual({
      action: 'error',
      message: 'The automation tab is gone — reopen it by resuming the run.',
    })
    expect(handoverNextAction({ outcome: 'sensitive' })).toEqual({
      action: 'error',
      message: 'The action was on a sensitive field — nothing was captured.',
    })
    expect(handoverNextAction({ outcome: 'no_run' })).toEqual({
      action: 'error',
      message: 'The run is not waiting anymore — nothing to do by hand.',
    })
    expect(handoverNextAction({ outcome: 'no_session' })).toEqual({
      action: 'error',
      message: 'Start the repair session first — the hand-over feeds it.',
    })
    expect(handoverNextAction({ outcome: 'error', error: 'the capture could not be armed: x' })).toEqual({
      action: 'error',
      message: 'the capture could not be armed: x',
    })
    expect(handoverNextAction({ outcome: 'error' })).toEqual({ action: 'error', message: 'The hand-over could not be armed — try again.' })
  })

  test('the waiting and evidence copy is stated once', () => {
    expect(HANDOVER_WAITING_COPY).toBe('Click the right element in the automation window — one click/keystroke is captured; nothing else.')
    expect(HANDOVER_EVIDENCE_COPY).toContain('masked notes')
  })
})

describe('attempt display + limit view (the drafting budgets, shared)', () => {
  test('the counter names both budgets (the SHARED drafting copy)', () => {
    expect(attemptCounterText({ session: 2, day: 7 })).toBe('2 of 3 attempts left this session · 7 of 10 left today')
    expect(attemptCounterText({ session: 0, day: 0 })).toBe('0 of 3 attempts left this session · 0 of 10 left today')
  })

  test('the route-D paste note and the truncated-questions note are the drafting copy', () => {
    expect(PASTE_ATTEMPT_NOTE).toBe('Each paste counts as one of your 3 attempts this session.')
    expect(QUESTIONS_TRUNCATED_NOTE).toContain('only these three')
    expect(joinModelAnswers(['a', 'b'])).toBe('a\n\nb')
  })

  test('the limit headline names both limits, repair wording', () => {
    expect(REPAIR_LIMIT_COPY).toBe('Repair stopped — attempt limit reached (3 per session, 10 per workflow per day).')
  })

  test('the limit view keeps the proposal — never a discard', () => {
    const withProposal = toRepairLimitView(session({ status: 'limit_reached', lastProposal: { version: 4, baselineVersion: 2, scopeWidened: false, selfApply: { ok: true }, doc: {} } }))
    expect(withProposal).toEqual({ headline: REPAIR_LIMIT_COPY, keptVersion: 4, keptCopy: 'Your latest proposal is saved.' })
    const withoutProposal = toRepairLimitView(session({ status: 'limit_reached', lastProposal: null }))
    expect(withoutProposal).toEqual({ headline: REPAIR_LIMIT_COPY, keptVersion: null, keptCopy: null })
    expect(PROPOSAL_KEPT_COPY).toBe(withProposal.keptCopy)
  })
})

describe('hosted-route server answers (repair wording)', () => {
  test('the cap notice names the scope, the reset and the other routes', () => {
    expect(repairCapNoticeCopy('workflow', undefined)).toContain('daily hosted AI limit for this workflow')
    expect(repairCapNoticeCopy('month', '2026-03-02T00:00:00.000Z')).toContain('monthly hosted AI limit for your account')
    expect(repairCapNoticeCopy('month', '2026-03-02T00:00:00.000Z')).toContain('It resets')
    expect(repairCapNoticeCopy('workflow', undefined)).toContain('own API key or with copy and paste')
  })

  test('an unparseable reset reads as "later", never crashes', () => {
    expect(repairCapNoticeCopy('workflow', 'not-a-date')).toContain('It resets later.')
  })

  test('the plan notice keeps the honest "nothing was sent" line', () => {
    expect(REPAIR_HOSTED_PLAN_NOTICE).toContain('needs the Solo plan')
    expect(REPAIR_HOSTED_PLAN_NOTICE).toContain('Nothing was sent')
  })
})
