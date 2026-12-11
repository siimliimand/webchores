import type {
  ApprovalInput,
  ExpectedRunInput,
  PilotAccountInput,
  PilotPaymentInput,
  RunOutcomeInput,
  ScheduleInput,
  SignInRequestInput,
  SupportEntryInput,
  WorkflowInfoInput,
} from './types.js'
import type { AiUsagePurpose, RunStatus, VersionProvenanceJson } from '../db/schema.js'

/**
 * Pure metric functions for the phase 2 gate (task 2.1 of
 * add-pilot-instrumentation; the repairs split is add-launch-metrics task
 * 2.4). Each function pins ONE gate definition and cites where it comes
 * from; the fixture tests (task 2.2) pin the numbers, so a later code change
 * cannot silently move a gate number. No DB, no env, no clock — everything
 * is derived from the rows passed in.
 */

/**
 * Phase 2 gate thresholds (implementation plan's gate table): at least half
 * of active pilots pay a second month; at least 70% of judged workflows are
 * live at four weeks. Pinned by tests — these numbers must not drift.
 */
export const GATE_THRESHOLDS = { secondMonthPayment: 0.5, livenessAtFourWeeks: 0.7 } as const

/** "Live at four weeks" reads the workflow's LAST FOUR PILOT WEEKS (28 days). */
export const LIVENESS_WINDOW_DAYS = 28

/** Slack window for early second-month payments: pilot start + 21 days. */
export const SECOND_MONTH_WINDOW_DAYS = 21

/** Support entries are stored in half-hour blocks (spec: entry rounded to blocks). */
export const BLOCK_MINUTES = 30

/** A pilot month is 30 days for the per-month support and repair rates. */
export const MONTH_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Minutes to half-hour blocks, rounded up, at least one (the recording CLI
 * applies this; pinned here because the spec scenario depends on it):
 * 40 → 2, 30 → 1, 10 → 1 (spec scenario "Entry rounded to blocks").
 */
export function minutesToBlocks(minutes: number): number {
  return Math.max(1, Math.ceil(minutes / BLOCK_MINUTES))
}

/**
 * Second-month payment (gate 1). Billing is manual and the deposit credits
 * the FIRST month (fully for $15, partially for $39 — a $20 deposit leaves
 * $19 of month 1), so a second-month payment cannot be detected by amount
 * alone. Definition: net = Σ amountDollars over the account's entries with
 * paidAt >= pilotStartAt + 21 days (the window keeps early second-month
 * payments in); paid := net >= priceConverted. Corrections retract (net),
 * part-payments of the $39 first month stay below the test.
 */
export function hasPaidSecondMonth(account: PilotAccountInput, payments: PilotPaymentInput[]): boolean {
  const windowStart = account.pilotStartAt.getTime() + SECOND_MONTH_WINDOW_DAYS * DAY_MS
  let net = 0
  for (const payment of payments) {
    if (payment.accountId !== account.accountId) continue
    if (payment.paidAt.getTime() >= windowStart) net += payment.amountDollars
  }
  return net >= account.priceConverted
}

/** Verdict of one expected-run occurrence for the liveness definition. */
export type ExpectedRunVerdict = 'good' | 'bad' | 'unresolved'

/**
 * Classify one expected run for liveness (design decision 4, spec
 * requirement "Liveness and repairs have fixed definitions"):
 * - bad: the occurrence expired missed (state 'missed-notice-sent') or the
 *   delivered run ended 'failed-and-notified' or 'expired-missed' (the
 *   device itself reported the occurrence expired).
 * - unresolved: 'expected' / 'awaiting-device' — nothing delivered yet,
 *   neutral (awaiting-device may still be delivered).
 * - good: everything delivered otherwise (succeeded, skipped-*, user
 *   stopped it, sign-in-requested, ask-human).
 */
export function classifyExpectedRun(run: ExpectedRunInput): ExpectedRunVerdict {
  if (run.state === 'missed-notice-sent') return 'bad'
  if (run.runStatus === 'failed-and-notified' || run.runStatus === 'expired-missed') return 'bad'
  if (run.state === 'expected' || run.state === 'awaiting-device') return 'unresolved'
  return 'good'
}

/**
 * The liveness window for a pilot: its last four pilot weeks, clamped at the
 * pilot start (a pilot younger than four weeks is judged from its start).
 */
export function livenessWindow(pilotStartAt: Date, reportEnd: Date): { start: Date; end: Date } {
  const windowStart = Math.max(pilotStartAt.getTime(), reportEnd.getTime() - LIVENESS_WINDOW_DAYS * DAY_MS)
  return { start: new Date(windowStart), end: new Date(reportEnd.getTime()) }
}

/**
 * Workflow liveness at four weeks (gate 2). Spec, normative: a workflow
 * counts as live only if NO expected run in its last four pilot weeks ended
 * expired-missed or failed-and-notified AND its schedule is still
 * registered. Equivalently: every in-window expected run classifies NOT
 * 'bad' — unresolved occurrences are neutral. Zero in-window runs with a
 * live schedule is still live (just registered, nothing due yet).
 */
export function isWorkflowLive(
  expectedRuns: ExpectedRunInput[],
  schedule: ScheduleInput,
  windowStart: Date,
  windowEnd: Date,
): boolean {
  if (!schedule.live) return false
  const start = windowStart.getTime()
  const end = windowEnd.getTime()
  return expectedRuns.every((run) => {
    const due = run.dueTime.getTime()
    if (due < start || due > end) return true // outside the window cannot break liveness
    return classifyExpectedRun(run) !== 'bad'
  })
}

/**
 * A workflow is eligible for the liveness share when we can judge it at
 * all: its schedule is registered, or it had at least one expected run in
 * the window (something it was expected to do — design decision 4).
 */
export function isWorkflowEligible(
  expectedRuns: ExpectedRunInput[],
  schedule: ScheduleInput,
  windowStart: Date,
  windowEnd: Date,
): boolean {
  if (schedule.live) return true
  const start = windowStart.getTime()
  const end = windowEnd.getTime()
  return expectedRuns.some((run) => run.dueTime.getTime() >= start && run.dueTime.getTime() <= end)
}

/** Support minutes per bucket: Σ blocks × 30 per bucket (entries are half-hour blocks). */
export function supportMinutes(entries: SupportEntryInput[]): { setupMinutes: number; ongoingMinutes: number } {
  let setupMinutes = 0
  let ongoingMinutes = 0
  for (const entry of entries) {
    const minutes = entry.blocks * BLOCK_MINUTES
    if (entry.bucket === 'setup') setupMinutes += minutes
    else ongoingMinutes += minutes
  }
  return { setupMinutes, ongoingMinutes }
}

/**
 * Pilot months a customer contributes to the per-month rates: each started
 * month counts, at least one.
 */
export function accountMonths(pilotStartAt: Date, reportEnd: Date): number {
  const days = (reportEnd.getTime() - pilotStartAt.getTime()) / DAY_MS
  return Math.max(1, Math.ceil(days / MONTH_DAYS))
}

/**
 * Repairs per workflow (design decision 3): every pilot fix becomes a new
 * approved version, so repairs = approved versions after the workflow's
 * FIRST approval and after the pilot start. Approvals must be deduped to
 * the earliest approvedAt per (workflow, version) by the caller (devices
 * duplicate approvals). The first approval is excluded even when it
 * happened during the pilot — a workflow built mid-pilot had no setup
 * period before it; its first approval IS the setup (spec scenario "Setup
 * versions are not repairs"). 0 approvals → 0.
 *
 * One counted repair is exactly one entry of repairVersions (below);
 * countRepairs is its length, and the task 2.4 split (splitRepairs)
 * classifies the SAME set — so the total can never disagree with the sum
 * of its parts.
 */

/** One counted repair version: the workflow id and its approved version number. */
export interface RepairVersion {
  workflowId: string
  version: number
}

/**
 * The COUNTED repair versions, in input order: every (workflow, version)
 * approved after the workflow's first approval and after the pilot start
 * (see countRepairs — this is the frozen definition, stated as a set).
 */
export function repairVersions(approvals: ApprovalInput[], pilotStartAt: Date): RepairVersion[] {
  const byWorkflow = new Map<string, ApprovalInput[]>()
  for (const approval of approvals) {
    const list = byWorkflow.get(approval.workflowId)
    if (list) list.push(approval)
    else byWorkflow.set(approval.workflowId, [approval])
  }
  const startAt = pilotStartAt.getTime()
  const repairs: RepairVersion[] = []
  for (const [workflowId, list] of byWorkflow) {
    // Earliest approval instant per workflow = its first (setup) approval.
    let firstIndex = -1
    let earliest = Number.POSITIVE_INFINITY
    list.forEach((approval, index) => {
      const at = approval.approvedAt.getTime()
      if (at < earliest) {
        earliest = at
        firstIndex = index
      }
    })
    list.forEach((approval, index) => {
      if (index === firstIndex) return
      if (approval.approvedAt.getTime() > startAt) repairs.push({ workflowId, version: approval.version })
    })
  }
  return repairs
}

export function countRepairs(approvals: ApprovalInput[], pilotStartAt: Date): number {
  return repairVersions(approvals, pilotStartAt).length
}

/**
 * How a counted repair was applied (add-launch-metrics task 2.4, spec
 * requirement "Repairs are split by how they were applied"): source
 * 'repair' with autoApplied → self-applied, source 'repair' without it →
 * approved. Everything else on a COUNTED repair version — provenance null
 * or missing, unparsable (it never arrives — the defensive parse stores
 * null), or a non-repair source such as the legacy 'ai' — is UNKNOWN: the
 * report lists those versions, it never guesses. The definition of WHAT
 * counts as a repair is untouched; this only classifies the already-counted
 * versions, so repairs = selfApplied + approved + unknown.length holds by
 * construction (pinned by the fixture tests).
 */
export interface RepairSplit {
  selfApplied: number
  approved: number
  /** Counted repair versions with unknown provenance — listed, not guessed. */
  unknown: RepairVersion[]
}

/**
 * Split the counted repairs (repairVersions — the exact set countRepairs
 * counts) by how they were applied, reading the plain per-(workflow,
 * version) provenance lookup the script passes in (ReportInput).
 */
export function splitRepairs(
  approvals: ApprovalInput[],
  pilotStartAt: Date,
  provenanceByWorkflowVersion?: Record<string, Record<number, VersionProvenanceJson>>,
): RepairSplit {
  const split: RepairSplit = { selfApplied: 0, approved: 0, unknown: [] }
  for (const version of repairVersions(approvals, pilotStartAt)) {
    const provenance = provenanceByWorkflowVersion?.[version.workflowId]?.[version.version]
    if (provenance === undefined || provenance === null || provenance.source !== 'repair') {
      split.unknown.push(version)
    } else if (provenance.autoApplied === true) {
      split.selfApplied++
    } else {
      split.approved++
    }
  }
  return split
}

/** All eight run states, present with 0 default, so the report cannot drop a state. */
const EMPTY_OUTCOMES: Record<RunStatus, number> = {
  'succeeded': 0,
  'failed-and-notified': 0,
  'expired-missed': 0,
  'skipped-duplicate': 0,
  'skipped-superseded': 0,
  'stopped-by-user': 0,
  'sign-in-requested': 0,
  'ask-human': 0,
}

/**
 * Run outcomes by state (gate observation number): counts SCHEDULED runs
 * only (on-demand runs are the user exercising the product, not the
 * schedule working). Every RunStatus key is present with 0 default.
 */
export function outcomesByState(runs: RunOutcomeInput[]): Record<RunStatus, number> {
  const counts: Record<RunStatus, number> = { ...EMPTY_OUTCOMES }
  for (const run of runs) {
    if (run.triggerKind !== 'schedule') continue
    counts[run.status]++
  }
  return counts
}

/** Sign-in requests attributed to one declared site. */
export interface SiteSignInCount {
  site: string
  count: number
}

/** An account whose requests cannot be attributed to a single site. */
export interface AmbiguousSignIn {
  accountId: string
  count: number
  sites: string[]
}

/** Sign-in requests per site, with the accounts that cannot be attributed listed. */
export interface SignInSiteReport {
  total: number
  bySite: SiteSignInCount[]
  ambiguous: AmbiguousSignIn[]
}

/**
 * Sign-in requests per site (design decision 5). Run-raised sign-in
 * requests survive only as email_log rows of kind 'sign-in', which carry no
 * workflow or site — attribution follows the DECLARED SITES of the
 * account's workflows: exact only when the account's declared site set is a
 * single site (all requests go to it); otherwise the account's requests are
 * listed under `ambiguous` with the site set (they still count in total).
 */
export function signInRequestsBySite(workflows: WorkflowInfoInput[], requests: SignInRequestInput[]): SignInSiteReport {
  const requestsByAccount = new Map<string, number>()
  for (const request of requests) {
    requestsByAccount.set(request.accountId, (requestsByAccount.get(request.accountId) ?? 0) + 1)
  }
  const sitesByAccount = new Map<string, Set<string>>()
  for (const workflow of workflows) {
    let sites = sitesByAccount.get(workflow.accountId)
    if (!sites) {
      sites = new Set<string>()
      sitesByAccount.set(workflow.accountId, sites)
    }
    for (const site of workflow.sites) sites.add(site)
  }

  const countsBySite = new Map<string, number>()
  const ambiguous: AmbiguousSignIn[] = []
  let total = 0
  for (const [accountId, count] of requestsByAccount) {
    total += count
    const sites = [...(sitesByAccount.get(accountId) ?? new Set<string>())].sort()
    if (sites.length === 1) {
      const site = sites[0] as string
      countsBySite.set(site, (countsBySite.get(site) ?? 0) + count)
    } else {
      ambiguous.push({ accountId, count, sites })
    }
  }
  const bySite: SiteSignInCount[] = [...countsBySite.entries()]
    .map(([site, count]) => ({ site, count }))
    .sort((a, b) => (b.count - a.count) || (a.site < b.site ? -1 : a.site > b.site ? 1 : 0))
  ambiguous.sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
  return { total, bySite, ambiguous }
}

/** Verdict of a share against its gate threshold. */
export type ShareVerdict = 'pass' | 'fail' | 'undecided'

/**
 * The plan's small-numbers rule: a share WITHIN ONE USER of its threshold
 * is undecided — on either side. denominator <= 0 → undecided (nothing to
 * judge). (4,9,0.5) → undecided; (5,9,0.5) → undecided (a bare pass one
 * user from failing); (6,9,0.5) → pass; (2,9,0.5) → fail (spec scenario
 * "Half pay, one user from the line").
 */
export function decideShare(numerator: number, denominator: number, threshold: number): ShareVerdict {
  if (denominator <= 0) return 'undecided'
  const share = numerator / denominator
  if (share >= threshold) {
    return (numerator - 1) / denominator < threshold ? 'undecided' : 'pass'
  }
  return (numerator + 1) / denominator >= threshold ? 'undecided' : 'fail'
}

// ---------------------------------------------------------------------------
// Tokens per built workflow (add-guided-builder task 6.1, design decision 10)
// ---------------------------------------------------------------------------

/**
 * One `ai_usage` row as the token metric reads it — a structural subset of
 * the launch report's `LaunchAiUsageInput` (the loader passes its rows
 * straight through; no DB, no env, no clock, like every definition here).
 */
export interface AiUsageTokensInput {
  workflowId: string | null
  purpose: AiUsagePurpose
  inputTokens: number
  outputTokens: number
  settledAt: Date | null
}

/** The token numbers the launch report's tokens section prints. */
export interface TokensPerBuiltWorkflow {
  /** Workflows in the population (each with ≥ 1 settled build-step row). */
  builtWorkflows: number
  medianInputTokens: number | null
  medianOutputTokens: number | null
  p90InputTokens: number | null
  p90OutputTokens: number | null
  /** Σ across the built workflows — the raw beside the percentiles. */
  totalInputTokens: number
  totalOutputTokens: number
}

/**
 * Tokens per built workflow (add-guided-builder design decision 10: "the
 * numbers the owner uses to judge whether step-by-step use costs too much").
 *
 * POPULATION — a workflow is a BUILT workflow when it has at least one
 * SETTLED `ai_usage` row of purpose 'build-step' (one guided-session step
 * call): the step-by-step builds this number exists to price. Deliberately
 * NOT in the population:
 * - a workflow with only 'draft' rows came from the one-shot
 *   record-then-draft route, not a step-by-step build; mixing those in
 *   would dilute exactly the number the owner reads (the routes stay
 *   comparable through the cost line instead);
 * - 'repair' rows feed the report's own per-repair cost line;
 * - 'edit' rows are guided edits of an EXISTING workflow, not a build
 *   (design decision 9: builds are purpose 'draft' or 'build-step'; only
 *   'build-step' is unambiguously a step-by-step build);
 * - `workflowId` null — the workflow was deleted (`ai_usage.workflow_id`
 *   is ON DELETE SET NULL) and cannot be attributed;
 * - `settledAt` null — an open reservation still carries its worst case,
 *   the same settled-only rule as the cost line. A failed call settles to
 *   zeros and contributes zeros, as it should.
 *
 * AGGREGATION — per built workflow, Σ inputTokens and Σ outputTokens over
 * its settled 'build-step' rows (only those rows: repairs and edits on the
 * same workflow are priced by their own lines, not folded in here), input
 * and output kept as TWO numbers because they price differently; then the
 * median and the 90th percentile of each across the built workflows.
 *
 * CONVENTIONS — the median is the same discrete definition soak/metrics.ts
 * uses (odd count → the middle value; even → the mean of the two middle
 * values, so a .5 token median is possible and honest). There was no
 * percentile helper, so the p90 is the documented nearest-rank rule:
 * ascending sort, rank ⌈0.9·n⌉ (1-based) — always an observed per-workflow
 * total, never an interpolation. No minimum-count rule (unlike the soak
 * median's "too few"): small numbers are the pilot's EXPECTATION, and the
 * built-workflow count is printed beside the percentiles.
 */
export function tokensPerBuiltWorkflow(rows: AiUsageTokensInput[]): TokensPerBuiltWorkflow {
  const byWorkflow = new Map<string, { input: number; output: number }>()
  for (const row of rows) {
    if (row.purpose !== 'build-step') continue
    if (row.settledAt === null) continue
    if (row.workflowId === null) continue
    const totals = byWorkflow.get(row.workflowId)
    if (totals) {
      totals.input += row.inputTokens
      totals.output += row.outputTokens
    } else {
      byWorkflow.set(row.workflowId, { input: row.inputTokens, output: row.outputTokens })
    }
  }
  const inputs = [...byWorkflow.values()].map((totals) => totals.input)
  const outputs = [...byWorkflow.values()].map((totals) => totals.output)
  return {
    builtWorkflows: byWorkflow.size,
    medianInputTokens: inputs.length > 0 ? medianOf(inputs) : null,
    medianOutputTokens: outputs.length > 0 ? medianOf(outputs) : null,
    p90InputTokens: inputs.length > 0 ? nearestRankPercentile(inputs, 0.9) : null,
    p90OutputTokens: outputs.length > 0 ? nearestRankPercentile(outputs, 0.9) : null,
    totalInputTokens: inputs.reduce((sum, value) => sum + value, 0),
    totalOutputTokens: outputs.reduce((sum, value) => sum + value, 0),
  }
}

/** Odd count → the middle value; even → the mean of the two middle values (soak/metrics.ts's median, same convention). */
function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const upper = sorted[mid]
  if (upper === undefined) return 0
  if (sorted.length % 2 === 1) return upper
  const lower = sorted[mid - 1]
  return lower === undefined ? upper : (lower + upper) / 2
}

/** Nearest-rank percentile: ascending sort, rank ⌈p·n⌉ (1-based) — an observed value, never interpolated. */
function nearestRankPercentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil(p * sorted.length))
  return sorted[rank - 1] ?? sorted[sorted.length - 1] ?? 0
}
