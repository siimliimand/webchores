import { describe, expect, it } from 'vitest'
import {
  GATE_THRESHOLDS,
  accountMonths,
  classifyExpectedRun,
  countRepairs,
  decideShare,
  hasPaidSecondMonth,
  isWorkflowEligible,
  isWorkflowLive,
  livenessWindow,
  minutesToBlocks,
  outcomesByState,
  signInRequestsBySite,
  supportMinutes,
  tokensPerBuiltWorkflow,
  type AiUsageTokensInput,
} from '../../src/pilot/metrics.js'
import { buildReport } from '../../src/pilot/report.js'
import { buildLaunchReport } from '../../src/pilot/launch-report.js'
import { renderCsv, renderMarkdown } from '../../scripts/launch-report.js'
import type { LaunchInput } from '../../src/pilot/launch-types.js'
import type { RunStatus } from '../../src/db/schema.js'
import type {
  ApprovalInput,
  ExpectedRunInput,
  PilotAccountInput,
  PilotPaymentInput,
  ReportInput,
  RunOutcomeInput,
  ScheduleInput,
  SignInRequestInput,
  SupportEntryInput,
  WorkflowInfoInput,
} from '../../src/pilot/types.js'

/**
 * Fixture tests for the phase 2 gate definitions (tasks 2.1 and 2.2 of
 * add-pilot-instrumentation). Every phase 2 gate number — second-month
 * payment, workflow liveness at four weeks, ongoing support minutes per
 * paying customer per month, repairs per workflow per month, run outcomes
 * by state, sign-in requests per site, and the small-numbers undecided
 * rule — has exactly ONE definition, pinned here with synthetic accounts,
 * so a later code change cannot silently move a gate number (design
 * decision 6). Pure: no database.
 *
 * The file also pins the launch report's tokens-per-built-workflow metric
 * (add-guided-builder task 6.1, design decision 10) — it lives in
 * metrics.ts with the other definitions, so its fixtures live here too:
 * population, aggregation, median/p90 conventions and the "no data" /
 * "not measured" rendering through the launch report model.
 */

const DAY_MS = 24 * 60 * 60 * 1000

/** Offset a synthetic anchor date by whole days (fixtures stay readable). */
function offset(base: Date, days: number): Date {
  return new Date(base.getTime() + days * DAY_MS)
}

const START = new Date('2026-02-01T00:00:00Z')

function account(overrides: Partial<PilotAccountInput> = {}): PilotAccountInput {
  return {
    accountId: 'acc-1',
    email: 'pilot@example.com',
    priceGroupSeen: 15,
    priceConverted: 15,
    depositDollars: 15,
    pilotStartAt: START,
    endedAt: null,
    ...overrides,
  }
}

function payment(amountDollars: number, paidAt: Date, overrides: Partial<PilotPaymentInput> = {}): PilotPaymentInput {
  return { accountId: 'acc-1', paymentId: 'pay-1', amountDollars, paidAt, note: null, ...overrides }
}

function supportEntry(overrides: Partial<SupportEntryInput> = {}): SupportEntryInput {
  return { accountId: 'acc-1', bucket: 'ongoing', blocks: 1, happenedAt: offset(START, 10), ...overrides }
}

function workflow(overrides: Partial<WorkflowInfoInput> = {}): WorkflowInfoInput {
  return { workflowId: 'wf-1', accountId: 'acc-1', name: 'Price watch', sites: ['github.com'], ...overrides }
}

function expectedRun(overrides: Partial<ExpectedRunInput> = {}): ExpectedRunInput {
  return { workflowId: 'wf-1', dueTime: offset(START, 35), state: 'received', runStatus: 'succeeded', ...overrides }
}

function schedule(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return { workflowId: 'wf-1', live: true, ...overrides }
}

function approval(version: number, approvedAt: Date, workflowId = 'wf-1'): ApprovalInput {
  return { workflowId, version, approvedAt }
}

function runOutcome(overrides: Partial<RunOutcomeInput> = {}): RunOutcomeInput {
  return {
    workflowId: 'wf-1',
    accountId: 'acc-1',
    status: 'succeeded',
    startedAt: offset(START, 35),
    triggerKind: 'schedule',
    ...overrides,
  }
}

function signInRequest(requestedAt: Date, overrides: Partial<SignInRequestInput> = {}): SignInRequestInput {
  return { accountId: 'acc-1', requestedAt, ...overrides }
}

function reportInput(parts: Partial<ReportInput> = {}): ReportInput {
  return {
    accounts: parts.accounts ?? [],
    payments: parts.payments ?? [],
    supportEntries: parts.supportEntries ?? [],
    workflows: parts.workflows ?? [],
    expectedRuns: parts.expectedRuns ?? [],
    schedules: parts.schedules ?? [],
    approvals: parts.approvals ?? [],
    runs: parts.runs ?? [],
    signInRequests: parts.signInRequests ?? [],
    reportEnd: parts.reportEnd ?? new Date('2026-03-01T00:00:00Z'),
  }
}

// The implementation plan's gate table: phase 2 passes when at least half of
// the active pilots pay a second month and at least 70% of judged workflows
// are live at four weeks. These constants ARE the gate — they must not move
// silently.
describe('GATE_THRESHOLDS', () => {
  it('pins second-month payment at 0.5 and liveness at four weeks at 0.7', () => {
    expect(GATE_THRESHOLDS).toEqual({ secondMonthPayment: 0.5, livenessAtFourWeeks: 0.7 })
  })
})

// Spec scenario "Entry rounded to blocks": 40 minutes of ongoing support are
// stored as two half-hour blocks.
describe('minutesToBlocks', () => {
  it('rounds 40 minutes up to two half-hour blocks', () => {
    expect(minutesToBlocks(40)).toBe(2)
  })

  it('keeps exact block boundaries unchanged', () => {
    expect(minutesToBlocks(30)).toBe(1)
    expect(minutesToBlocks(60)).toBe(2)
  })

  it('charges at least one block, even for a few minutes', () => {
    expect(minutesToBlocks(10)).toBe(1)
    expect(minutesToBlocks(1)).toBe(1)
  })
})

// Second-month payment: billing is manual and the deposit credits the FIRST
// month (fully for $15, partially for $39), so the test is a date window
// (pilot start + 21 days) plus a per-account price test (net in window >=
// priceConverted) — never an amount match. Corrections retract by net;
// entries are append-only (design decision 2).
describe('hasPaidSecondMonth — the correction-keeps-history scenario', () => {
  // Pilot starts 2026-02-01, so the second-month window opens 2026-02-22.
  const pilot = account({ pilotStartAt: START })

  it('counts a payment at or after start + 21 days (+15 on 2026-03-05 → paid)', () => {
    expect(hasPaidSecondMonth(pilot, [payment(15, new Date('2026-03-05T00:00:00Z'))])).toBe(true)
  })

  it('ignores a payment inside the first three weeks (+15 on 2026-02-15 → not paid)', () => {
    expect(hasPaidSecondMonth(pilot, [payment(15, new Date('2026-02-15T00:00:00Z'))])).toBe(false)
  })

  it('the spec scenario: wrong date, correction, re-entry — net 15 decides, both entries remain', () => {
    const payments = [
      payment(15, new Date('2026-03-01T00:00:00Z'), { paymentId: 'pay-wrong', note: 'wrong date' }),
      payment(-15, new Date('2026-03-10T00:00:00Z'), { paymentId: 'pay-fix', note: 'corrects pay-wrong' }),
      payment(15, new Date('2026-03-12T00:00:00Z'), { paymentId: 'pay-right', note: 're-entered with the right date' }),
    ]
    expect(hasPaidSecondMonth(pilot, payments)).toBe(true)
    // The report's per-pilot net sums ALL entries — the history stays visible.
    const report = buildReport(reportInput({ accounts: [pilot], payments, reportEnd: new Date('2026-03-15T00:00:00Z') }))
    expect(report.pilots[0]?.paymentsNetDollars).toBe(15)
  })

  it('$39 pilot: a $20 deposit leaves $19 of month 1 — the net must reach 39 before it counts', () => {
    const pilot39 = account({ priceGroupSeen: 39, priceConverted: 39, depositDollars: 20 })
    // Day 10 is inside month 1 (before the window); day 40 opens the window.
    const day10 = payment(19, offset(START, 10))
    const day40 = payment(19, offset(START, 40))
    const day47 = payment(19, offset(START, 47))
    const day54 = payment(19, offset(START, 54))
    expect(hasPaidSecondMonth(pilot39, [day10, day40])).toBe(false) // net in window 19 < 39
    expect(hasPaidSecondMonth(pilot39, [day10, day40, day47])).toBe(false) // net 38 < 39 — the >= test
    expect(hasPaidSecondMonth(pilot39, [day10, day40, day47, day54])).toBe(true) // net 57 >= 39
  })

  it('a correction retracting the payment fully means not paid', () => {
    const payments = [payment(15, new Date('2026-03-05T00:00:00Z')), payment(-15, new Date('2026-03-08T00:00:00Z'), { note: 'entered twice' })]
    expect(hasPaidSecondMonth(pilot, payments)).toBe(false)
  })
})

// Spec requirement "Liveness and repairs have fixed definitions", scenario
// "One missed run": a workflow is live at four weeks only if no expected run
// in its last four pilot weeks ended expired-missed or failed-and-notified
// and its schedule is still registered.
describe('classifyExpectedRun / isWorkflowLive — "One missed run"', () => {
  // Pilot 2026-01-01 → report 2026-03-01: the window is 2026-02-01..2026-03-01.
  const window = livenessWindow(new Date('2026-01-01T00:00:00Z'), new Date('2026-03-01T00:00:00Z'))
  const due = new Date('2026-02-10T00:00:00Z') // inside the window

  it("state 'missed-notice-sent' is bad and breaks liveness", () => {
    const run = expectedRun({ dueTime: due, state: 'missed-notice-sent', runStatus: null })
    expect(classifyExpectedRun(run)).toBe('bad')
    expect(isWorkflowLive([run], schedule(), window.start, window.end)).toBe(false)
  })

  it("delivered 'expired-missed' and 'failed-and-notified' are bad", () => {
    expect(classifyExpectedRun(expectedRun({ dueTime: due, runStatus: 'expired-missed' }))).toBe('bad')
    expect(classifyExpectedRun(expectedRun({ dueTime: due, state: 'received-after-notice', runStatus: 'failed-and-notified' }))).toBe('bad')
    for (const status of ['expired-missed', 'failed-and-notified'] as const) {
      expect(isWorkflowLive([expectedRun({ dueTime: due, runStatus: status })], schedule(), window.start, window.end)).toBe(false)
    }
  })

  it('delivered succeeded / skipped-* / stopped-by-user / sign-in-requested / ask-human are good', () => {
    const goodStatuses = ['succeeded', 'skipped-duplicate', 'skipped-superseded', 'stopped-by-user', 'sign-in-requested', 'ask-human'] as const
    for (const status of goodStatuses) {
      const run = expectedRun({ dueTime: due, runStatus: status })
      expect(classifyExpectedRun(run)).toBe('good')
      expect(isWorkflowLive([run], schedule(), window.start, window.end)).toBe(true)
    }
  })

  it("'awaiting-device' is unresolved and the workflow is STILL live (neutral by design)", () => {
    const run = expectedRun({ dueTime: due, state: 'awaiting-device', runStatus: null })
    expect(classifyExpectedRun(run)).toBe('unresolved')
    expect(isWorkflowLive([run], schedule(), window.start, window.end)).toBe(true)
    expect(classifyExpectedRun(expectedRun({ dueTime: due, state: 'expected', runStatus: null }))).toBe('unresolved')
  })

  it('a withdrawn schedule is not live even with all-good runs', () => {
    const runs = [expectedRun({ dueTime: due, runStatus: 'succeeded' }), expectedRun({ dueTime: due, runStatus: 'skipped-duplicate' })]
    expect(isWorkflowLive(runs, schedule({ live: false }), window.start, window.end)).toBe(false)
  })

  it('window clamping: a bad run older than four weeks does not break liveness — one inside does', () => {
    const oldBad = expectedRun({ dueTime: new Date('2026-01-10T00:00:00Z'), state: 'missed-notice-sent', runStatus: null })
    expect(oldBad.dueTime.getTime()).toBeLessThan(window.start.getTime())
    expect(isWorkflowLive([oldBad], schedule(), window.start, window.end)).toBe(true)
    const freshBad = expectedRun({ dueTime: due, state: 'missed-notice-sent', runStatus: null })
    expect(isWorkflowLive([freshBad], schedule(), window.start, window.end)).toBe(false)
  })

  it('live schedule + zero in-window expected runs → live AND eligible (just registered, nothing due)', () => {
    expect(isWorkflowLive([], schedule(), window.start, window.end)).toBe(true)
    expect(isWorkflowEligible([], schedule(), window.start, window.end)).toBe(true)
  })

  it('no live schedule + zero in-window runs → NOT eligible (never scheduled anything judgeable)', () => {
    expect(isWorkflowEligible([], schedule({ live: false }), window.start, window.end)).toBe(false)
  })
})

describe('livenessWindow', () => {
  it('clamps to the last 28 days for a pilot older than four weeks', () => {
    const window = livenessWindow(new Date('2026-01-01T00:00:00Z'), new Date('2026-03-01T00:00:00Z'))
    expect(window.start).toEqual(new Date('2026-02-01T00:00:00Z'))
    expect(window.end).toEqual(new Date('2026-03-01T00:00:00Z'))
  })

  it('starts at the pilot start when the pilot is younger than 28 days', () => {
    const window = livenessWindow(new Date('2026-02-20T00:00:00Z'), new Date('2026-03-01T00:00:00Z'))
    expect(window.start).toEqual(new Date('2026-02-20T00:00:00Z'))
    expect(window.end).toEqual(new Date('2026-03-01T00:00:00Z'))
  })
})

// Spec scenario "Setup time excluded from the pricing number": 3 hours of
// setup and 30 minutes of ongoing in a month → the gate number is 30, with
// 180 setup minutes shown beside it.
describe('supportMinutes + the pricing number — "Setup time excluded from the pricing number"', () => {
  it('the spec scenario: 6 setup blocks + 1 ongoing block → 180 setup / 30 ongoing', () => {
    const entries = [supportEntry({ bucket: 'setup', blocks: 6 }), supportEntry({ bucket: 'ongoing', blocks: 1 })]
    expect(supportMinutes(entries)).toEqual({ setupMinutes: 180, ongoingMinutes: 30 })
    // The report puts 30 into the pricing number and shows 180 beside it.
    const paying = account({
      accountId: 'acc-1',
      pilotStartAt: new Date('2026-01-05T00:00:00Z'), // 27 days to reportEnd → 1 month
    })
    const report = buildReport(
      reportInput({
        accounts: [paying],
        payments: [payment(15, new Date('2026-01-28T00:00:00Z'))], // in window → paying customer
        supportEntries: entries,
        reportEnd: new Date('2026-02-01T00:00:00Z'),
      }),
    )
    expect(report.groups['15']?.ongoingPerPayingCustomerPerMonth).toBe(30)
    expect(report.groups['15']?.setupPerPayingCustomerPerMonth).toBe(180)
    expect(report.groups['15']?.payingCustomerMonths).toBe(1)
  })

  it('blocks are half-hour units: an entry with 2 blocks counts 60 minutes', () => {
    expect(supportMinutes([supportEntry({ blocks: 2 })])).toEqual({ setupMinutes: 0, ongoingMinutes: 60 })
  })

  it('the denominator counts PAYING customers only — a non-paying pilot adds minutes but no months', () => {
    const paying = account({ accountId: 'acc-paying', pilotStartAt: new Date('2026-01-05T00:00:00Z') })
    const notPaying = account({ accountId: 'acc-free', pilotStartAt: new Date('2026-01-05T00:00:00Z') })
    const report = buildReport(
      reportInput({
        accounts: [paying, notPaying],
        payments: [payment(15, new Date('2026-01-28T00:00:00Z'), { accountId: 'acc-paying' })],
        supportEntries: [
          supportEntry({ accountId: 'acc-paying', blocks: 1 }), // 30 min
          supportEntry({ accountId: 'acc-free', blocks: 2 }), // 60 min — counts in the numerator
        ],
        reportEnd: new Date('2026-02-01T00:00:00Z'),
      }),
    )
    const group = report.groups['15']
    expect(group?.ongoingMinutes).toBe(90)
    expect(group?.payingCustomers).toBe(1)
    expect(group?.payingCustomerMonths).toBe(1) // the non-paying pilot's months are NOT added
    expect(group?.ongoingPerPayingCustomerPerMonth).toBe(90)
  })
})

describe('accountMonths', () => {
  it('counts each started month: 2026-01-01 → 2026-03-01 is 59 days → 2 months', () => {
    expect(accountMonths(new Date('2026-01-01T00:00:00Z'), new Date('2026-03-01T00:00:00Z'))).toBe(2)
  })

  it('exactly 30 days → 1 month; 31 days → 2; same day → 1', () => {
    expect(accountMonths(new Date('2026-01-01T00:00:00Z'), new Date('2026-01-31T00:00:00Z'))).toBe(1)
    expect(accountMonths(new Date('2026-01-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'))).toBe(2)
    expect(accountMonths(new Date('2026-02-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'))).toBe(1)
  })
})

// Spec scenario "Setup versions are not repairs": repairs are approved
// versions after the workflow's FIRST approval and after the pilot start
// (design decision 3). The first approval is excluded even when it happens
// mid-pilot — that workflow had no setup period before it.
describe('countRepairs — "Setup versions are not repairs"', () => {
  it('the spec scenario: v2 and v3 approved before the pilot start, v4 after → 1 repair', () => {
    const approvals = [approval(2, offset(START, -10)), approval(3, offset(START, -5)), approval(4, offset(START, 3))]
    expect(countRepairs(approvals, START)).toBe(1)
  })

  it('first approval during the pilot: v1 at +2d, v2 at +20d → 1 repair (the first approval is setup even mid-pilot)', () => {
    const approvals = [approval(1, offset(START, 2)), approval(2, offset(START, 20))]
    expect(countRepairs(approvals, START)).toBe(1)
  })

  it('v1 before start, v2 and v3 after start → 2 repairs', () => {
    const approvals = [approval(1, offset(START, -12)), approval(2, offset(START, 9)), approval(3, offset(START, 14))]
    expect(countRepairs(approvals, START)).toBe(2)
  })

  it('all approvals before start → 0 repairs', () => {
    const approvals = [approval(1, offset(START, -20)), approval(2, offset(START, -10))]
    expect(countRepairs(approvals, START)).toBe(0)
  })

  it('no approvals → 0', () => {
    expect(countRepairs([], START)).toBe(0)
  })
})

// Spec requirement "Results near a threshold are flagged undecided" with
// scenario "Half pay, one user from the line": a share within one user of
// its gate threshold is undecided, on EITHER side of the line.
describe('decideShare — "Half pay, one user from the line"', () => {
  it('4 of 9 against 0.5 → undecided (the spec scenario)', () => {
    expect(decideShare(4, 9, 0.5)).toBe('undecided')
  })

  it('5 of 9 against 0.5 → undecided (a bare pass one user from failing — the rule is symmetric)', () => {
    expect(decideShare(5, 9, 0.5)).toBe('undecided')
  })

  it('6 of 9 against 0.5 → pass; 2 of 9 → fail', () => {
    expect(decideShare(6, 9, 0.5)).toBe('pass')
    expect(decideShare(2, 9, 0.5)).toBe('fail')
  })

  it('liveness threshold 0.7: 6 and 7 of 9 undecided, 8 of 9 pass, 5 of 9 fail', () => {
    expect(decideShare(6, 9, 0.7)).toBe('undecided')
    expect(decideShare(7, 9, 0.7)).toBe('undecided')
    expect(decideShare(8, 9, 0.7)).toBe('pass')
    expect(decideShare(5, 9, 0.7)).toBe('fail')
  })

  it('an empty denominator is undecided (nothing to judge)', () => {
    expect(decideShare(0, 0, 0.5)).toBe('undecided')
  })
})

// Gate observation numbers: run outcomes by state count scheduled runs only
// (on-demand runs are the user exercising the product, not the schedule
// working) and always carry all eight states.
describe('outcomesByState', () => {
  it('counts scheduled runs only and keeps every RunStatus key present', () => {
    const counts = outcomesByState([
      runOutcome({ status: 'succeeded' }),
      runOutcome({ status: 'failed-and-notified' }),
      runOutcome({ status: 'succeeded', triggerKind: 'on-demand' }), // ignored
    ])
    const allStatuses = [
      'ask-human',
      'expired-missed',
      'failed-and-notified',
      'sign-in-requested',
      'skipped-duplicate',
      'skipped-superseded',
      'stopped-by-user',
      'succeeded',
    ] as RunStatus[]
    expect(Object.keys(counts).sort()).toEqual([...allStatuses].sort())
    expect(counts['succeeded']).toBe(1)
    expect(counts['failed-and-notified']).toBe(1)
    expect(counts['expired-missed']).toBe(0)
    expect(counts['ask-human']).toBe(0)
  })

  it('buildReport counts runs only within each pilot window [start, reportEnd]', () => {
    const pilot = account({ accountId: 'acc-1', pilotStartAt: new Date('2026-01-10T00:00:00Z') })
    const report = buildReport(
      reportInput({
        accounts: [pilot],
        runs: [
          runOutcome({ startedAt: new Date('2026-01-15T00:00:00Z') }), // in window
          runOutcome({ status: 'failed-and-notified', startedAt: new Date('2026-01-05T00:00:00Z') }), // before start
          runOutcome({ startedAt: new Date('2026-02-10T00:00:00Z') }), // after reportEnd
          runOutcome({ startedAt: new Date('2026-01-20T00:00:00Z'), triggerKind: 'on-demand' }), // not scheduled
        ],
        reportEnd: new Date('2026-02-01T00:00:00Z'),
      }),
    )
    const outcomes = report.groups['total']?.outcomes
    expect(outcomes?.['succeeded']).toBe(1)
    expect(outcomes?.['failed-and-notified']).toBe(0)
  })
})

// Sign-in requests per site (design decision 5): run-raised requests survive
// only as email_log rows, which carry no site — attribution follows the
// account's declared sites and is exact only for a single-site account.
describe('signInRequestsBySite', () => {
  it('one workflow declaring one site: all requests attributed exactly', () => {
    const report = signInRequestsBySite([workflow({ sites: ['github.com'] })], [
      signInRequest(new Date('2026-02-10T00:00:00Z')),
      signInRequest(new Date('2026-02-12T00:00:00Z')),
      signInRequest(new Date('2026-02-14T00:00:00Z')),
    ])
    expect(report.bySite).toEqual([{ site: 'github.com', count: 3 }])
    expect(report.total).toBe(3)
    expect(report.ambiguous).toEqual([])
  })

  it('two workflows on different sites: requests go to ambiguous with the site set listed — total still counts them', () => {
    const report = signInRequestsBySite(
      [workflow({ workflowId: 'wf-1', sites: ['github.com'] }), workflow({ workflowId: 'wf-2', sites: ['example.com'] })],
      [signInRequest(new Date('2026-02-10T00:00:00Z')), signInRequest(new Date('2026-02-12T00:00:00Z'))],
    )
    expect(report.total).toBe(2)
    expect(report.bySite).toEqual([])
    expect(report.ambiguous).toEqual([{ accountId: 'acc-1', count: 2, sites: ['example.com', 'github.com'] }])
  })

  it('two workflows on the same single site: attributed exactly', () => {
    const report = signInRequestsBySite(
      [workflow({ workflowId: 'wf-1', sites: ['github.com'] }), workflow({ workflowId: 'wf-2', sites: ['github.com'] })],
      [signInRequest(new Date('2026-02-10T00:00:00Z')), signInRequest(new Date('2026-02-12T00:00:00Z'))],
    )
    expect(report.bySite).toEqual([{ site: 'github.com', count: 2 }])
    expect(report.total).toBe(2)
    expect(report.ambiguous).toEqual([])
  })
})

// Spec scenario "Groups reported separately": every number appears for the
// $15 group, the $39 group and the total.
describe('buildReport — "Groups reported separately"', () => {
  function twoGroupInput(): ReportInput {
    return reportInput({
      accounts: [
        account({ accountId: 'acc-15', priceConverted: 15 }),
        account({ accountId: 'acc-39', priceGroupSeen: 39, priceConverted: 39 }),
      ],
      workflows: [workflow({ workflowId: 'wf-15', accountId: 'acc-15' }), workflow({ workflowId: 'wf-39', accountId: 'acc-39' })],
      schedules: [schedule({ workflowId: 'wf-15' }), schedule({ workflowId: 'wf-39' })],
      supportEntries: [
        supportEntry({ accountId: 'acc-15', blocks: 1 }), // 30 min
        supportEntry({ accountId: 'acc-39', blocks: 2 }), // 60 min
      ],
    })
  }

  it('reports all three groups; total equals the sum of the parts', () => {
    const report = buildReport(twoGroupInput())
    expect(report.groups['15']?.label).toBe('$15 group')
    expect(report.groups['39']?.label).toBe('$39 group')
    expect(report.groups['total']?.label).toBe('Total')
    expect(report.groups['15']?.activePilots).toBe(1)
    expect(report.groups['39']?.activePilots).toBe(1)
    expect(report.groups['total']?.activePilots).toBe(2)
    expect(report.groups['15']?.liveWorkflows).toBe(1)
    expect(report.groups['39']?.liveWorkflows).toBe(1)
    expect(report.groups['total']?.liveWorkflows).toBe(2) // 1 + 1
    expect(report.groups['15']?.ongoingMinutes).toBe(30)
    expect(report.groups['39']?.ongoingMinutes).toBe(60)
    expect(report.groups['total']?.ongoingMinutes).toBe(90) // 30 + 60
  })

  it('an ended pilot appears with active false and is excluded from every group metric', () => {
    const ended = account({ accountId: 'acc-ended', endedAt: new Date('2026-02-15T00:00:00Z') })
    const report = buildReport(
      reportInput({
        accounts: [account({ accountId: 'acc-live' }), ended],
        workflows: [workflow({ workflowId: 'wf-ended', accountId: 'acc-ended' })],
        schedules: [schedule({ workflowId: 'wf-ended' })],
        supportEntries: [supportEntry({ accountId: 'acc-ended', blocks: 4 }), supportEntry({ accountId: 'acc-live', blocks: 1 })],
        runs: [runOutcome({ accountId: 'acc-ended', startedAt: new Date('2026-01-20T00:00:00Z') })],
      }),
    )
    const endedRow = report.pilots.find((pilot) => pilot.accountId === 'acc-ended')
    expect(endedRow?.active).toBe(false)
    expect(endedRow?.workflows).toEqual([]) // liveness is judged for active pilots only
    const total = report.groups['total']
    expect(total?.activePilots).toBe(1) // only acc-live
    expect(total?.ongoingMinutes).toBe(30) // the ended pilot's 120 minutes excluded
    expect(total?.eligibleWorkflows).toBe(0) // the ended pilot's workflow not judged
    expect(total?.outcomes['succeeded']).toBe(0) // the ended pilot's runs excluded
  })

  it('lastSupportEntryAt is the latest entry date; null with no entries', () => {
    const report = buildReport(
      reportInput({
        accounts: [account({ accountId: 'acc-1' }), account({ accountId: 'acc-2' })],
        supportEntries: [
          supportEntry({ accountId: 'acc-1', happenedAt: new Date('2026-02-05T00:00:00Z') }),
          supportEntry({ accountId: 'acc-1', happenedAt: new Date('2026-02-15T00:00:00Z') }),
        ],
      }),
    )
    expect(report.pilots.find((pilot) => pilot.accountId === 'acc-1')?.lastSupportEntryAt).toEqual(new Date('2026-02-15T00:00:00Z'))
    expect(report.pilots.find((pilot) => pilot.accountId === 'acc-2')?.lastSupportEntryAt).toBeNull()
  })

  it('priceConverted outside {15, 39} lands in total only — no crash, no silent disappearance', () => {
    const report = buildReport(reportInput({ accounts: [account({ accountId: 'acc-20', priceConverted: 20 })] }))
    expect(report.groups['total']?.activePilots).toBe(1)
    expect(report.groups['15']?.activePilots).toBe(0)
    expect(report.groups['39']?.activePilots).toBe(0)
    expect(report.groups['15']?.secondMonthShare).toBeNull() // no pilots → no share, no verdict
    expect(report.groups['15']?.secondMonthVerdict).toBeNull()
  })

  it('lists pilots active-first, then by pilot start date', () => {
    const report = buildReport(
      reportInput({
        accounts: [
          account({ accountId: 'acc-late', pilotStartAt: new Date('2026-03-01T00:00:00Z') }),
          account({ accountId: 'acc-early', pilotStartAt: new Date('2026-01-01T00:00:00Z') }),
          account({ accountId: 'acc-ended', pilotStartAt: new Date('2025-12-01T00:00:00Z'), endedAt: new Date('2026-02-01T00:00:00Z') }),
        ],
      }),
    )
    expect(report.pilots.map((pilot) => pilot.accountId)).toEqual(['acc-early', 'acc-late', 'acc-ended'])
  })
})

// ---------------------------------------------------------------------------
// Tokens per built workflow (add-guided-builder task 6.1, design decision
// 10): "the numbers the owner uses to judge whether step-by-step use costs
// too much". The DEFINITION is frozen here: population = workflows with at
// least one SETTLED ai_usage row of purpose 'build-step' (a step-by-step
// build); 'draft'-only workflows are the one-shot route and would dilute
// exactly this number, 'repair' has its own cost line, 'edit' modifies an
// existing workflow; aggregation = Σ input and Σ output tokens over those
// rows per workflow (kept distinguishable); median = soak's discrete rule
// (even count → mean of the two middle values), p90 = nearest-rank
// ⌈0.9·n⌉ (1-based, always an observed total).
// ---------------------------------------------------------------------------

function usage(overrides: Partial<AiUsageTokensInput> = {}): AiUsageTokensInput {
  return {
    workflowId: 'wf-1',
    purpose: 'build-step',
    inputTokens: 100,
    outputTokens: 200,
    settledAt: new Date('2026-02-02T00:00:00Z'),
    ...overrides,
  }
}

describe('tokensPerBuiltWorkflow — median and 90th percentile of tokens per built workflow', () => {
  // Three built workflows: wf-a totals 300 in / 500 out (two rows),
  // wf-b 100 in / 200 out, wf-c 200 in / 400 out.
  const oddPopulation: AiUsageTokensInput[] = [
    usage({ workflowId: 'wf-a', inputTokens: 100, outputTokens: 200 }),
    usage({ workflowId: 'wf-a', inputTokens: 200, outputTokens: 300 }),
    usage({ workflowId: 'wf-b', inputTokens: 100, outputTokens: 200 }),
    usage({ workflowId: 'wf-b', inputTokens: 0, outputTokens: 0 }),
    usage({ workflowId: 'wf-c', inputTokens: 200, outputTokens: 400 }),
  ]

  it('odd count: the median is the middle workflow total, input and output kept separate', () => {
    const tokens = tokensPerBuiltWorkflow(oddPopulation)
    expect(tokens.builtWorkflows).toBe(3)
    expect(tokens.medianInputTokens).toBe(200) // sorted [100, 200, 300]
    expect(tokens.medianOutputTokens).toBe(400) // sorted [200, 400, 500]
    expect(tokens.totalInputTokens).toBe(600) // the raw beside the percentiles
    expect(tokens.totalOutputTokens).toBe(1100)
  })

  it('p90 is nearest-rank: the observed total at rank ⌈0.9·n⌉, never interpolated', () => {
    const tokens = tokensPerBuiltWorkflow(oddPopulation)
    expect(tokens.p90InputTokens).toBe(300) // ⌈2.7⌉ = 3rd of [100, 200, 300]
    expect(tokens.p90OutputTokens).toBe(500)
  })

  it('even count: the median is the mean of the two middle totals (a .5 median is honest)', () => {
    const tokens = tokensPerBuiltWorkflow([...oddPopulation, usage({ workflowId: 'wf-d', inputTokens: 50, outputTokens: 100 })])
    expect(tokens.builtWorkflows).toBe(4)
    expect(tokens.medianInputTokens).toBe(150) // (100 + 200) / 2 of [50, 100, 200, 300]
    expect(tokens.medianOutputTokens).toBe(300) // (200 + 400) / 2
    expect(tokens.p90InputTokens).toBe(300) // ⌈3.6⌉ = 4th — the maximum is an observed total
    expect(tokens.p90OutputTokens).toBe(500)
  })

  it('per-workflow totals sum build-step rows only — repairs, edits and drafts on the same workflow do not fold in', () => {
    const rows = [
      usage({ workflowId: 'wf-a', inputTokens: 100, outputTokens: 200 }),
      usage({ workflowId: 'wf-a', purpose: 'repair', inputTokens: 90_000, outputTokens: 90_000 }),
      usage({ workflowId: 'wf-a', purpose: 'edit', inputTokens: 80_000, outputTokens: 80_000 }),
      usage({ workflowId: 'wf-a', purpose: 'draft', inputTokens: 70_000, outputTokens: 70_000 }),
    ]
    const tokens = tokensPerBuiltWorkflow(rows)
    expect(tokens.builtWorkflows).toBe(1)
    expect(tokens.totalInputTokens).toBe(100)
    expect(tokens.totalOutputTokens).toBe(200)
  })

  it('a workflow with only repairs (or only edits, or only drafts) is not a built workflow', () => {
    const rows = [
      usage({ workflowId: 'wf-built', inputTokens: 100, outputTokens: 200 }),
      usage({ workflowId: 'wf-repaired', purpose: 'repair', inputTokens: 500, outputTokens: 500 }),
      usage({ workflowId: 'wf-edited', purpose: 'edit', inputTokens: 500, outputTokens: 500 }),
      usage({ workflowId: 'wf-drafted', purpose: 'draft', inputTokens: 500, outputTokens: 500 }), // the one-shot route
    ]
    const tokens = tokensPerBuiltWorkflow(rows)
    expect(tokens.builtWorkflows).toBe(1)
    expect(tokens.medianInputTokens).toBe(100)
    expect(tokens.medianOutputTokens).toBe(200)
  })

  it('an open reservation is not a measurement; a failed call settles to zeros and its workflow stays built', () => {
    const rows = [
      usage({ workflowId: 'wf-a', inputTokens: 100, outputTokens: 200, settledAt: null }), // worst case — excluded
      usage({ workflowId: 'wf-b', inputTokens: 0, outputTokens: 0 }), // failed vendor call, settled zeros
    ]
    const tokens = tokensPerBuiltWorkflow(rows)
    expect(tokens.builtWorkflows).toBe(1)
    expect(tokens.medianInputTokens).toBe(0)
    expect(tokens.totalInputTokens).toBe(0)
    expect(tokens.totalOutputTokens).toBe(0)
  })

  it('rows without a workflow (deleted — workflow_id is ON DELETE SET NULL) cannot be attributed', () => {
    const tokens = tokensPerBuiltWorkflow([usage({ workflowId: null, inputTokens: 100, outputTokens: 200 })])
    expect(tokens.builtWorkflows).toBe(0)
    expect(tokens.medianInputTokens).toBeNull()
    expect(tokens.p90OutputTokens).toBeNull()
  })

  it('no settled build-step rows at all → no data: null percentiles, zero totals', () => {
    const empty = tokensPerBuiltWorkflow([])
    expect(empty).toEqual({
      builtWorkflows: 0,
      medianInputTokens: null,
      medianOutputTokens: null,
      p90InputTokens: null,
      p90OutputTokens: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
    })
    // Rows exist, but none is a settled build call — still no data.
    const onlyOtherPurposes = tokensPerBuiltWorkflow([usage({ purpose: 'draft' }), usage({ purpose: 'repair', settledAt: null })])
    expect(onlyOtherPurposes.builtWorkflows).toBe(0)
    expect(onlyOtherPurposes.medianOutputTokens).toBeNull()
  })
})

// The launch report's tokens section (the model + both renderers) is a thin
// pass-through of the pinned metric above — pinned here without a database,
// exactly the way gate-report-repairs pins the repairs split end-to-end.
function launchInput(parts: Partial<LaunchInput> = {}): LaunchInput {
  return {
    since: new Date('2026-02-01T00:00:00Z'),
    end: new Date('2026-03-01T00:00:00Z'),
    launch: new Date('2027-01-12T00:00:00Z'),
    periodAccounts: [],
    postLaunchAccounts: [],
    workflows: [],
    versions: [],
    approvals: [],
    runs: [],
    expectedRuns: [],
    supportEntries: [],
    devices: [],
    billingEvents: [],
    aiUsage: [],
    aiUsageAvailable: true,
    ...parts,
  }
}

describe('launch report tokens section — the pinned metric, rendered honestly', () => {
  const SETTLED = new Date('2026-02-02T00:00:00Z')

  function aiUsageRow(overrides: Partial<LaunchInput['aiUsage'][number]> = {}): LaunchInput['aiUsage'][number] {
    return { accountId: 'acc-1', workflowId: 'wf-1', purpose: 'build-step', costMicroUsd: 0, inputTokens: 0, outputTokens: 0, settledAt: SETTLED, ...overrides }
  }

  it('the model carries the metric verbatim; markdown and CSV mirror the cost-line shapes', () => {
    // wf-a totals 300 in / 500 out, wf-b 100 in / 200 out — same numbers as
    // the two-workflow subset of the odd fixture above.
    const model = buildLaunchReport(
      launchInput({
        aiUsage: [
          aiUsageRow({ workflowId: 'wf-a', inputTokens: 100, outputTokens: 200 }),
          aiUsageRow({ workflowId: 'wf-a', inputTokens: 200, outputTokens: 300 }),
          aiUsageRow({ workflowId: 'wf-b', inputTokens: 100, outputTokens: 200 }),
        ],
      }),
    )
    expect(model.tokens.measured).toBe(true)
    expect(model.tokens.builtWorkflows).toBe(2)
    expect(model.tokens.medianInputTokens).toBe(200) // sorted [100, 300]
    expect(model.tokens.p90InputTokens).toBe(300) // ⌈1.8⌉ = 2nd
    expect(model.tokens.medianOutputTokens).toBe(350) // (200 + 500) / 2

    const markdown = renderMarkdown(model)
    expect(markdown).toContain('## Tokens per built workflow')
    expect(markdown).toContain('| Guided-built workflows (a settled build-step call each) | 2 |')
    expect(markdown).toContain('| Input tokens per built workflow — median | 200 |')
    expect(markdown).toContain('| Input tokens per built workflow — 90th percentile | 300 |')
    expect(markdown).toContain('| Output tokens per built workflow — median | 350 |')
    expect(markdown).toContain('| Output tokens per built workflow — 90th percentile | 500 |')

    // One flat table, cost-row conventions: value = the percentile, raw = Σ
    // over the built workflows.
    const csv = renderCsv(model)
    expect(csv).toContain('tokens,built-workflows,workflows,2,400input/700output,,')
    expect(csv).toContain('tokens,built-workflows,median-input-tokens,200,400input/2 workflows,,')
    expect(csv).toContain('tokens,built-workflows,p90-input-tokens,300,400input/2 workflows,,')
    expect(csv).toContain('tokens,built-workflows,median-output-tokens,350,700output/2 workflows,,')
    expect(csv).toContain('tokens,built-workflows,p90-output-tokens,500,700output/2 workflows,,')
    for (const line of csv.trimEnd().split('\n')) {
      expect(line.split(',').length, line).toBeGreaterThanOrEqual(7) // every line keeps the 7-column shape
    }
  })

  it('zero built workflows → "no data" in markdown, empty values with an honest 0 count in CSV', () => {
    const model = buildLaunchReport(launchInput())
    expect(model.tokens.builtWorkflows).toBe(0)
    const markdown = renderMarkdown(model)
    expect(markdown).toContain('| Guided-built workflows (a settled build-step call each) | 0 |')
    expect(markdown).toContain('| Input tokens per built workflow — median | no data |')
    expect(markdown).toContain('| Output tokens per built workflow — 90th percentile | no data |')
    const csv = renderCsv(model)
    expect(csv).toContain('tokens,built-workflows,workflows,0,0input/0output,,')
    expect(csv).toContain('tokens,built-workflows,median-input-tokens,,0input/0 workflows,,')
    expect(csv).toContain('tokens,built-workflows,p90-output-tokens,,0output/0 workflows,,')
  })

  it('without the ai_usage table (pre add-hosted-ai-drafting database) the section prints exactly "not measured"', () => {
    const model = buildLaunchReport(launchInput({ aiUsageAvailable: false, aiUsage: [aiUsageRow({ inputTokens: 100, outputTokens: 200 })] }))
    expect(model.tokens.measured).toBe(false)
    expect(model.tokens.builtWorkflows).toBe(0) // the rows are not read — nothing is guessed
    const markdown = renderMarkdown(model)
    expect(markdown).toContain('| Guided-built workflows (a settled build-step call each) | not measured |')
    expect(markdown).toContain('| Input tokens per built workflow — median | not measured |')
    const csv = renderCsv(model)
    expect(csv).toContain('tokens,built-workflows,workflows,not-measured,,,')
    expect(csv).toContain('tokens,built-workflows,p90-input-tokens,not-measured,,,')
  })
})
