import type { RunStatus } from '../db/schema.js'
import type {
  GroupKey,
  PriceGroup,
  PilotAccountInput,
  ReportInput,
  RunOutcomeInput,
  SignInRequestInput,
  SupportEntryInput,
  WorkflowInfoInput,
} from './types.js'
import type { RepairSplit, RepairVersion, ShareVerdict, SignInSiteReport } from './metrics.js'
import * as metrics from './metrics.js'

/**
 * Pure report-model builder for the phase 2 gate report (task 2.1 of
 * add-pilot-instrumentation; the repairs split is add-launch-metrics task
 * 2.4). The CLI renderer (task 2.3) turns the model into Markdown and CSV.
 * Every gate number is computed by one of the pinned functions in
 * `metrics.ts` — nothing is re-implemented here. No DB, no env, no clock.
 *
 * Group semantics (spec scenario "Groups reported separately"): every
 * number appears for the $15 group, the $39 group and the total. Groups
 * split by the price the pilot PAYS (`priceConverted`); a pilot converted
 * outside {15, 39} lands in 'total' only. Group metrics cover ACTIVE
 * pilots (no endedAt); the pilot listing shows everyone with an `active`
 * flag.
 */

/**
 * One pilot workflow in the report, with its liveness and repair counts.
 * `repairs` is the repair TOTAL (the authoritative frozen number);
 * `repairSplit` classifies exactly those repairs by provenance
 * (add-launch-metrics task 2.4) — repairs always equals selfApplied +
 * approved + unknown.length, both here and in every aggregate.
 */
export interface WorkflowRow {
  workflowId: string
  name: string
  sites: string[]
  eligible: boolean
  live: boolean
  repairs: number
  repairSplit: RepairSplit
}

/** One pilot in the listing: everyone appears, group metrics use active only. */
export interface PilotRow {
  accountId: string
  email: string
  priceGroupSeen: PriceGroup
  priceConverted: number
  depositDollars: number
  pilotStartAt: Date
  endedAt: Date | null
  active: boolean
  paidSecondMonth: boolean
  /** Net over ALL payment entries — corrections included, history visible. */
  paymentsNetDollars: number
  setupMinutes: number
  ongoingMinutes: number
  /** Latest support entry — the "support log up to date" weekly check. */
  lastSupportEntryAt: Date | null
  workflows: WorkflowRow[]
  workflowCount: number
  liveWorkflowCount: number
  repairs: number
  signInRequests: number
}

/** All gate numbers for one report group ('total', '15' or '39'). */
export interface GroupMetrics {
  key: GroupKey
  label: string
  activePilots: number
  paidSecondMonth: number
  secondMonthShare: number | null
  secondMonthVerdict: ShareVerdict | null
  eligibleWorkflows: number
  liveWorkflows: number
  livenessShare: number | null
  livenessVerdict: ShareVerdict | null
  /** Active pilots of the group who paid the second month (support denominator). */
  payingCustomers: number
  /** Σ accountMonths over paying customers. */
  payingCustomerMonths: number
  /** Group totals over ALL its active pilots (numerators). */
  ongoingMinutes: number
  setupMinutes: number
  ongoingPerPayingCustomerPerMonth: number | null
  setupPerPayingCustomerPerMonth: number | null
  repairs: number
  /** The same repairs split by how they were applied (task 2.4): repairs = selfApplied + approved + unknown.length. */
  repairsSelfApplied: number
  repairsApproved: number
  /** The group's counted repair versions with unknown provenance, sorted by workflow + version. */
  repairsUnknown: RepairVersion[]
  /** Σ accountMonths over each eligible workflow's ACCOUNT (once per eligible workflow). */
  workflowMonths: number
  repairsPerWorkflowPerMonth: number | null
  /** Scheduled runs of active pilots within each pilot's [pilotStartAt, reportEnd]. */
  outcomes: Record<RunStatus, number>
  signIn: SignInSiteReport
}

/** The model the CLI renders. */
export interface ReportModel {
  reportEnd: Date
  groups: Record<GroupKey, GroupMetrics>
  /** Sorted: active pilots first, then by pilotStartAt ascending. */
  pilots: PilotRow[]
}

const GROUP_LABELS: Record<GroupKey, string> = {
  'total': 'Total',
  '15': '$15 group',
  '39': '$39 group',
}

/** Group rows keyed by their account id. */
function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>()
  for (const row of rows) {
    const key = keyOf(row)
    const list = map.get(key)
    if (list) list.push(row)
    else map.set(key, [row])
  }
  return map
}

/** Latest support-entry date of an account, null with no entries. */
function latestSupportEntryAt(entries: SupportEntryInput[]): Date | null {
  let latest: Date | null = null
  for (const entry of entries) {
    if (!latest || entry.happenedAt.getTime() > latest.getTime()) latest = entry.happenedAt
  }
  return latest
}

/** Merge per-account outcome counts into a group total. */
function mergeOutcomes(target: Record<RunStatus, number>, addend: Record<RunStatus, number>): void {
  for (const status of Object.keys(addend) as RunStatus[]) {
    target[status] += addend[status]
  }
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

interface ActivePilot {
  account: PilotAccountInput
  row: PilotRow
}

/** Aggregate the group metrics over one group's active pilots. */
function aggregateGroup(
  key: GroupKey,
  activePilots: ActivePilot[],
  allWorkflows: WorkflowInfoInput[],
  allRuns: RunOutcomeInput[],
  allRequests: SignInRequestInput[],
  reportEnd: Date,
): GroupMetrics {
  const group: GroupMetrics = {
    key,
    label: GROUP_LABELS[key],
    activePilots: activePilots.length,
    paidSecondMonth: 0,
    secondMonthShare: null,
    secondMonthVerdict: null,
    eligibleWorkflows: 0,
    liveWorkflows: 0,
    livenessShare: null,
    livenessVerdict: null,
    payingCustomers: 0,
    payingCustomerMonths: 0,
    ongoingMinutes: 0,
    setupMinutes: 0,
    ongoingPerPayingCustomerPerMonth: null,
    setupPerPayingCustomerPerMonth: null,
    repairs: 0,
    repairsSelfApplied: 0,
    repairsApproved: 0,
    repairsUnknown: [],
    workflowMonths: 0,
    repairsPerWorkflowPerMonth: null,
    outcomes: metrics.outcomesByState([]),
    signIn: { total: 0, bySite: [], ambiguous: [] },
  }

  const accountIds = new Set<string>()
  for (const pilot of activePilots) {
    const { account, row } = pilot
    accountIds.add(account.accountId)
    if (row.paidSecondMonth) {
      group.payingCustomers++
      group.payingCustomerMonths += metrics.accountMonths(account.pilotStartAt, reportEnd)
    }
    for (const workflow of row.workflows) {
      if (workflow.eligible) {
        group.eligibleWorkflows++
        // The workflow months denominator counts each eligible workflow's account.
        group.workflowMonths += metrics.accountMonths(account.pilotStartAt, reportEnd)
      }
      if (workflow.live) group.liveWorkflows++
      group.repairs += workflow.repairs
      group.repairsSelfApplied += workflow.repairSplit.selfApplied
      group.repairsApproved += workflow.repairSplit.approved
      group.repairsUnknown.push(...workflow.repairSplit.unknown)
    }
    group.ongoingMinutes += row.ongoingMinutes
    group.setupMinutes += row.setupMinutes

    // Scheduled runs within the pilot's own [start, reportEnd] window.
    const inWindow = allRuns
      .filter((run) => run.accountId === account.accountId)
      .filter(
        (run) =>
          run.startedAt.getTime() >= account.pilotStartAt.getTime() && run.startedAt.getTime() <= reportEnd.getTime(),
      )
    mergeOutcomes(group.outcomes, metrics.outcomesByState(inWindow))
  }

  // Gate 1: second-month payment share.
  if (group.activePilots > 0) {
    group.paidSecondMonth = activePilots.filter((pilot) => pilot.row.paidSecondMonth).length
    group.secondMonthShare = group.paidSecondMonth / group.activePilots
    group.secondMonthVerdict = metrics.decideShare(
      group.paidSecondMonth,
      group.activePilots,
      metrics.GATE_THRESHOLDS.secondMonthPayment,
    )
  }

  // Gate 2: liveness share over eligible workflows.
  if (group.eligibleWorkflows > 0) {
    group.livenessShare = group.liveWorkflows / group.eligibleWorkflows
    group.livenessVerdict = metrics.decideShare(
      group.liveWorkflows,
      group.eligibleWorkflows,
      metrics.GATE_THRESHOLDS.livenessAtFourWeeks,
    )
  }

  // Support per paying customer per month: minutes over ALL active pilots,
  // months over PAYING customers only (the pricing denominators differ).
  if (group.payingCustomerMonths > 0) {
    group.ongoingPerPayingCustomerPerMonth = roundTo(group.ongoingMinutes / group.payingCustomerMonths, 1)
    group.setupPerPayingCustomerPerMonth = roundTo(group.setupMinutes / group.payingCustomerMonths, 1)
  }
  if (group.workflowMonths > 0) {
    group.repairsPerWorkflowPerMonth = roundTo(group.repairs / group.workflowMonths, 2)
  }

  group.signIn = metrics.signInRequestsBySite(
    allWorkflows.filter((workflow) => accountIds.has(workflow.accountId)),
    allRequests.filter((request) => accountIds.has(request.accountId)),
  )
  // Deterministic unknown listing regardless of input row order (the report
  // lists unknown provenance by workflow + version, never guesses).
  group.repairsUnknown.sort(
    (a, b) => (a.workflowId < b.workflowId ? -1 : a.workflowId > b.workflowId ? 1 : a.version - b.version),
  )
  return group
}

/** Build the full report model from the recorded rows. */
export function buildReport(input: ReportInput): ReportModel {
  const reportEnd = input.reportEnd
  const paymentsByAccount = groupBy(input.payments, (payment) => payment.accountId)
  const supportByAccount = groupBy(input.supportEntries, (entry) => entry.accountId)
  const workflowsByAccount = groupBy(input.workflows, (workflow) => workflow.accountId)
  const expectedRunsByWorkflow = groupBy(input.expectedRuns, (run) => run.workflowId)
  const schedulesByWorkflow = groupBy(input.schedules, (schedule) => schedule.workflowId)
  const approvalsByWorkflow = groupBy(input.approvals, (approval) => approval.workflowId)
  const requestsByAccount = groupBy(input.signInRequests, (request) => request.accountId)

  const pilots: PilotRow[] = []
  const activePilots: ActivePilot[] = []

  for (const account of input.accounts) {
    const payments = paymentsByAccount.get(account.accountId) ?? []
    const entries = supportByAccount.get(account.accountId) ?? []
    const active = account.endedAt === null

    // Liveness and repairs are judged for active pilots only: the window is
    // "its last four pilot weeks" at reportEnd.
    const workflowRows: WorkflowRow[] = []
    if (active) {
      const window = metrics.livenessWindow(account.pilotStartAt, reportEnd)
      for (const workflow of workflowsByAccount.get(account.accountId) ?? []) {
        const expectedRuns = expectedRunsByWorkflow.get(workflow.workflowId) ?? []
        const schedule =
          (schedulesByWorkflow.get(workflow.workflowId) ?? [])[0] ?? { workflowId: workflow.workflowId, live: false }
        // The split classifies exactly the counted repair versions, so the
        // total derives from its parts: repairs can never disagree with
        // selfApplied + approved + unknown (task 2.4 invariant).
        const repairSplit = metrics.splitRepairs(
          approvalsByWorkflow.get(workflow.workflowId) ?? [],
          account.pilotStartAt,
          input.provenanceByWorkflowVersion,
        )
        workflowRows.push({
          workflowId: workflow.workflowId,
          name: workflow.name,
          sites: workflow.sites,
          eligible: metrics.isWorkflowEligible(expectedRuns, schedule, window.start, window.end),
          live: metrics.isWorkflowLive(expectedRuns, schedule, window.start, window.end),
          repairs: repairSplit.selfApplied + repairSplit.approved + repairSplit.unknown.length,
          repairSplit,
        })
      }
    }

    const { setupMinutes, ongoingMinutes } = metrics.supportMinutes(entries)
    const row: PilotRow = {
      accountId: account.accountId,
      email: account.email,
      priceGroupSeen: account.priceGroupSeen,
      priceConverted: account.priceConverted,
      depositDollars: account.depositDollars,
      pilotStartAt: account.pilotStartAt,
      endedAt: account.endedAt,
      active,
      paidSecondMonth: metrics.hasPaidSecondMonth(account, payments),
      paymentsNetDollars: payments.reduce((sum, payment) => sum + payment.amountDollars, 0),
      setupMinutes,
      ongoingMinutes,
      lastSupportEntryAt: latestSupportEntryAt(entries),
      workflows: workflowRows,
      workflowCount: workflowRows.length,
      liveWorkflowCount: workflowRows.filter((workflow) => workflow.live).length,
      repairs: workflowRows.reduce((sum, workflow) => sum + workflow.repairs, 0),
      signInRequests: (requestsByAccount.get(account.accountId) ?? []).length,
    }
    pilots.push(row)
    if (active) activePilots.push({ account, row })
  }

  pilots.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    return a.pilotStartAt.getTime() - b.pilotStartAt.getTime()
  })

  const groups: Record<GroupKey, GroupMetrics> = {
    'total': aggregateGroup('total', activePilots, input.workflows, input.runs, input.signInRequests, reportEnd),
    '15': aggregateGroup(
      '15',
      activePilots.filter((pilot) => pilot.account.priceConverted === 15),
      input.workflows,
      input.runs,
      input.signInRequests,
      reportEnd,
    ),
    '39': aggregateGroup(
      '39',
      activePilots.filter((pilot) => pilot.account.priceConverted === 39),
      input.workflows,
      input.runs,
      input.signInRequests,
      reportEnd,
    ),
  }

  return { reportEnd, groups, pilots }
}
