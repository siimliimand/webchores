import {
  FREE_PLAN_EVER_PAID_THRESHOLD,
  PHASE3_GATE_THRESHOLD,
  PHASE3_ROUTE_ORDER,
  ROUTES,
  blocksToMinutes,
  dedupeApprovalsToEarliest,
  evaluateWorkflow,
  firstApprovalOfWorkflow,
  hasEverPaid,
  isHeartbeatActive,
  isPending,
  planAtInstant,
  latestDraftRoute,
  routeShare,
  type WorkflowVerdict,
} from './launch-metrics.js'
import { tokensPerBuiltWorkflow, type TokensPerBuiltWorkflow, type ShareVerdict } from './metrics.js'
import type { AiRoute, LaunchApprovalInput, LaunchInput, LaunchVersionInput } from './launch-types.js'

/**
 * Pure report-model builder for the launch report (tasks 2.1–2.3 of
 * add-launch-metrics) — the sibling of `report.ts`. The CLI renderer in
 * `scripts/launch-report.ts` turns the model into Markdown (mirroring
 * docs/pilot/launch-report-template.md, the spec of the output shape) and
 * CSV. Every number is computed by one of the pinned functions in
 * `launch-metrics.ts` (or imported from `metrics.ts` — the undecided rule,
 * decision 7) — nothing is re-implemented here. No DB, no env, no clock.
 *
 * Population semantics (design decisions 2 and 6, decision 015):
 *
 * - The phase 3 sections read `periodAccounts` — auth `user` rows created in
 *   [--since, --end], pilot accounts excluded ("excluded from every number
 *   below"). "New user" is an ACCOUNT, not a device.
 * - The free-plan sections read `postLaunchAccounts` — accounts created
 *   after the launch date, pilot accounts excluded (their deposits and
 *   payments are a different population), liveness from a heartbeat in the
 *   last 30 days relative to `--end`.
 *
 * Route attribution (design decisions 3 and 5): an account is attributed to
 * a route when it has a FETCH workflow whose FIRST approved version has
 * provenance `{ source: 'ai', route }`. Per (account, route) the status
 * precedence is counts > helped > no-working > pending; an account with
 * working workflows on two routes counts once per route and ONCE in Total.
 * Accounts whose deciding version has unknown provenance (null, or 'ai'
 * without a route) are listed as unknown-provenance, never guessed — the
 * fallback row applies when the account has NO attributable route (a route-
 * attributed account is already counted where it belongs; its unattributable
 * extra workflows change no number).
 *
 * The cost line (task 2.3, teaching-loop spec "AI cost is recorded and
 * capped") reads `ai_usage` rows scoped to the report's WORKING
 * hosted-route workflows: per working workflow = Σ settled draft-purpose
 * cost on those workflows / their count; per repair = Σ settled
 * repair-purpose cost on the workflows that contribute a hosted repair
 * version / the count of those repair versions (deduped approvals with
 * provenance `{ source: 'repair', route: 'hosted' }` approved after the
 * workflow's first approval). Only SETTLED rows are a cost (`settledAt`
 * null = the reservation's worst case is still open; failed calls settle to
 * zeros). Rows with `workflowId` null (the workflow was deleted;
 * `ai_usage.workflow_id` is ON DELETE SET NULL) cannot be attributed and
 * stay out of both sums. When the table does not exist yet (pre
 * add-hosted-ai-drafting database) `measured` is false and the renderer
 * prints exactly "not measured".
 *
 * The tokens section (add-guided-builder task 6.1, design decision 10) is
 * the sibling number over the SAME ledger: tokens per BUILT workflow (the
 * population — workflows with a settled 'build-step' row — and the
 * median/p90 conventions are pinned by `tokensPerBuiltWorkflow` in
 * metrics.ts; this builder only passes the rows through and carries the
 * ledger's availability).
 */

/** The report's stated blind spot — the template's exact sentence, printed verbatim. */
export const BLIND_SPOT_SENTENCE =
  'Unpaired devices send nothing (usage counters stay on the device), so free users who never pair are not counted.'

/** Per-route phase 3 numbers. */
export interface Phase3RouteRow {
  route: AiRoute
  /**
   * Accounts attributed to the route (decided + pending). The share is
   * computed over the DECIDED subset only (design decision 3); the pending
   * table and the Accounts listing make the difference auditable.
   */
  newAccounts: number
  workingWithoutHelp: number
  decided: number
  share: number | null
  verdict: ShareVerdict | null
  /** The hosted route IS the gate (decision 011) — the only row with a threshold verdict. */
  gateRoute: boolean
}

/** The Total row: every route-attributed account counted ONCE (design decision 5). */
export interface Phase3TotalRow {
  newAccounts: number
  workingWithoutHelp: number
  decided: number
  share: number | null
  verdict: ShareVerdict | null
}

/** One monthly workflow whose first occurrence is due after the 14-day window — listed, not failed. */
export interface PendingRow {
  accountId: string
  email: string
  route: AiRoute
  workflowName: string
  approvedAt: Date
  firstDue: Date
}

/** One Accounts-listing row. Accounts with several routes render one row per route. */
export interface Phase3AccountRow {
  accountId: string
  email: string
  createdAt: Date
  route: AiRoute | null
  working: boolean
  /** null = not applicable (the account has no working workflow to qualify). */
  withoutHelp: boolean | null
  status: Phase3Status
}

export type Phase3Status = 'counts' | 'helped' | 'pending' | 'no working workflow' | 'unknown-provenance'

/** The free-plan check headline (decision 015: fixed 2% threshold). */
export interface FreePlanMetrics {
  activePostLaunch: number
  everPaid: number
  share: number | null
  verdict: ShareVerdict | null
}

/** One row of "Free accounts by AI route of their latest drafted version". */
export interface FreeRouteRow {
  /** 'no-ai' renders as the template's "no AI-drafted version" row. */
  route: AiRoute | 'no-ai'
  count: number
  share: number | null
}

/** One row of "Support minutes — free versus paid accounts" (plan AT THE ENTRY, design decision 6). */
export interface SupportPlanRow {
  plan: 'free' | 'paid'
  minutes: number
  entries: number
}

/** The cost line (task 2.3). `measured` false → the renderer prints "not measured". */
export interface CostMetrics {
  measured: boolean
  /** Σ settled draft cost on working hosted-route workflows / their count (null: none). */
  perWorkingWorkflowMicroUsd: number | null
  /** Σ settled repair cost on those workflows / their hosted repair-version count (null: none). */
  perRepairMicroUsd: number | null
  workingWorkflows: number
  repairs: number
  draftMicroUsd: number
  repairMicroUsd: number
}

/**
 * The tokens-per-built-workflow section (task 6.1, design decision 10).
 * `measured` false → the renderer prints "not measured" (no ai_usage
 * table); null percentile → "no data" (no built workflows). The numbers
 * themselves come from `tokensPerBuiltWorkflow` (metrics.ts — one home for
 * the definition).
 */
export interface TokensMetrics extends TokensPerBuiltWorkflow {
  measured: boolean
}

/** The model the CLI renders. */
export interface LaunchReportModel {
  reportEnd: Date
  since: Date
  launch: Date
  /** Every non-pilot account created in [since, end] — the header's "n in the period". */
  totalNewAccounts: number
  phase3: { routes: Phase3RouteRow[]; total: Phase3TotalRow }
  pending: PendingRow[]
  accounts: Phase3AccountRow[]
  freePlan: FreePlanMetrics
  freeRoutes: FreeRouteRow[]
  supportByPlan: SupportPlanRow[]
  cost: CostMetrics
  tokens: TokensMetrics
}

/** Per-(account, route) status — internal precedence order (counts > helped > pending > no-working). */
type RouteStatus = 'counts' | 'helped' | 'pending' | 'no-working'

const STATUS_RANK: Record<RouteStatus, number> = { 'counts': 3, 'helped': 2, 'pending': 0, 'no-working': 1 }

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

const ROUTE_ORDER = new Map<string, number>(PHASE3_ROUTE_ORDER.map((route, index) => [route, index]))

/** Build the full launch-report model from the loaded rows. */
export function buildLaunchReport(input: LaunchInput): LaunchReportModel {
  const periodIds = new Set(input.periodAccounts.map((account) => account.accountId))
  const postIds = new Set(input.postLaunchAccounts.map((account) => account.accountId))
  const emailOf = new Map<string, string>()
  for (const account of [...input.periodAccounts, ...input.postLaunchAccounts]) {
    emailOf.set(account.accountId, account.email)
  }

  /* -------------------- phase 3: per-workflow evaluations -------------------- */

  const versionsByWorkflow = groupBy(input.versions, (row) => row.workflowId)
  const runsByWorkflow = groupBy(input.runs, (row) => row.workflowId)
  const expectedByWorkflow = groupBy(input.expectedRuns, (row) => row.workflowId)
  const supportByAccount = groupBy(input.supportEntries, (row) => row.accountId)
  const dedupedApprovals = dedupeApprovalsToEarliest(input.approvals)
  const approvalsByWorkflow = groupBy(dedupedApprovals, (row) => row.workflowId)

  const evaluations = input.workflows
    .filter((workflow) => periodIds.has(workflow.accountId))
    .map((workflow) =>
      evaluateWorkflow(
        workflow,
        versionsByWorkflow.get(workflow.workflowId) ?? [],
        approvalsByWorkflow.get(workflow.workflowId) ?? [],
        runsByWorkflow.get(workflow.workflowId) ?? [],
        expectedByWorkflow.get(workflow.workflowId) ?? [],
        supportByAccount.get(workflow.accountId) ?? [],
      ),
    )
  const evalsByAccount = groupBy(evaluations, (row) => row.accountId)

  // Per-(account, route) rollup with the fixed precedence (a pending
  // workflow must not mask a decided one on the same route):
  // counts > helped > no-working > pending.
  const statusByAccountRoute = new Map<string, Map<AiRoute, RouteStatus>>()
  const unknownProvenanceAccounts = new Set<string>()
  for (const account of input.periodAccounts) {
    const evals = evalsByAccount.get(account.accountId) ?? []
    const perRoute = new Map<AiRoute, RouteStatus>()
    for (const verdict of evals) {
      if (verdict.unknownProvenance) unknownProvenanceAccounts.add(account.accountId)
      if (verdict.route === null || !verdict.aiFetch) continue
      const status: RouteStatus = verdict.firstSuccessAt === null
        ? (isPending(verdict) ? 'pending' : 'no-working')
        : (verdict.helped ? 'helped' : 'counts')
      const seen = perRoute.get(verdict.route)
      if (!seen || STATUS_RANK[status] > STATUS_RANK[seen]) perRoute.set(verdict.route, status)
    }
    if (perRoute.size > 0) statusByAccountRoute.set(account.accountId, perRoute)
  }

  const routes: Phase3RouteRow[] = PHASE3_ROUTE_ORDER.map((route) => {
    let newAccounts = 0
    let working = 0
    let decided = 0
    for (const account of input.periodAccounts) {
      const status = statusByAccountRoute.get(account.accountId)?.get(route)
      if (status === undefined) continue
      newAccounts++
      if (status !== 'pending') decided++
      if (status === 'counts') working++
    }
    const { share, verdict } = routeShare(working, decided, PHASE3_GATE_THRESHOLD)
    return { route, newAccounts, workingWithoutHelp: working, decided, share, verdict, gateRoute: route === 'hosted' }
  })

  // Total: every route-attributed account ONCE (design decision 5). Overall
  // status precedence across the account's routes: counts > helped >
  // no-working > pending (a pending route does not hide a decided one).
  const TOTAL_RANK: Record<RouteStatus, number> = { 'counts': 4, 'helped': 3, 'no-working': 2, 'pending': 1 }
  let totalNew = 0
  let totalWorking = 0
  let totalDecided = 0
  for (const account of input.periodAccounts) {
    const perRoute = statusByAccountRoute.get(account.accountId)
    if (perRoute === undefined || perRoute.size === 0) continue
    totalNew++
    const overall = [...perRoute.values()].reduce<RouteStatus>(
      (best, status) => (TOTAL_RANK[status] > TOTAL_RANK[best] ? status : best),
      'pending',
    )
    if (overall !== 'pending') totalDecided++
    if (overall === 'counts') totalWorking++
  }
  const totalShare = routeShare(totalWorking, totalDecided, PHASE3_GATE_THRESHOLD)

  // Pending listing: every pending workflow (one row per workflow, not per account).
  const pending: PendingRow[] = []
  for (const verdict of evaluations) {
    if (!isPending(verdict) || verdict.route === null || verdict.approvedAt === null || verdict.firstDue === null) continue
    pending.push({
      accountId: verdict.accountId,
      email: emailOf.get(verdict.accountId) ?? verdict.accountId,
      route: verdict.route,
      workflowName: verdict.name,
      approvedAt: verdict.approvedAt,
      firstDue: verdict.firstDue,
    })
  }
  pending.sort(
    (a, b) =>
      a.approvedAt.getTime() - b.approvedAt.getTime() ||
      (a.email < b.email ? -1 : a.email > b.email ? 1 : 0) ||
      (ROUTE_ORDER.get(a.route) ?? 0) - (ROUTE_ORDER.get(b.route) ?? 0),
  )

  // Accounts listing: every period account, one row per attributed route,
  // else one fallback row (unknown-provenance / no working workflow).
  const statusCell = (status: RouteStatus): Phase3Status =>
    status === 'counts' ? 'counts' : status === 'helped' ? 'helped' : status === 'pending' ? 'pending' : 'no working workflow'
  const accountRows: Phase3AccountRow[] = []
  for (const account of [...input.periodAccounts].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.email < b.email ? -1 : a.email > b.email ? 1 : 0),
  )) {
    const perRoute = statusByAccountRoute.get(account.accountId)
    if (perRoute !== undefined && perRoute.size > 0) {
      const attributed = [...perRoute.entries()].sort((a, b) => (ROUTE_ORDER.get(a[0]) ?? 0) - (ROUTE_ORDER.get(b[0]) ?? 0))
      for (const [route, status] of attributed) {
        accountRows.push({
          accountId: account.accountId,
          email: account.email,
          createdAt: account.createdAt,
          route,
          working: status === 'counts' || status === 'helped',
          withoutHelp: status === 'counts' ? true : status === 'helped' ? false : null,
          status: statusCell(status),
        })
      }
    } else if (unknownProvenanceAccounts.has(account.accountId)) {
      accountRows.push({
        accountId: account.accountId,
        email: account.email,
        createdAt: account.createdAt,
        route: null,
        working: false,
        withoutHelp: null,
        status: 'unknown-provenance',
      })
    } else {
      accountRows.push({
        accountId: account.accountId,
        email: account.email,
        createdAt: account.createdAt,
        route: null,
        working: false,
        withoutHelp: null,
        status: 'no working workflow',
      })
    }
  }

  /* -------------------- free-plan check (decision 015) -------------------- */

  const devicesByAccount = groupBy(input.devices, (row) => row.accountId)
  const eventsByAccount = groupBy(input.billingEvents, (row) => row.accountId)
  const active = input.postLaunchAccounts.filter((account) =>
    isHeartbeatActive(devicesByAccount.get(account.accountId) ?? [], input.end),
  )
  const everPaid = active.filter((account) => hasEverPaid(eventsByAccount.get(account.accountId) ?? []))
  const freePlanShare = routeShare(everPaid.length, active.length, FREE_PLAN_EVER_PAID_THRESHOLD)
  const freePlan: FreePlanMetrics = {
    activePostLaunch: active.length,
    everPaid: everPaid.length,
    share: freePlanShare.share,
    verdict: freePlanShare.verdict,
  }

  // Route share of the FREE accounts (active, never paid): the provenance
  // route of each account's latest drafted version.
  const versionsByAccount = new Map<string, LaunchVersionInput[]>()
  for (const workflow of input.workflows) {
    for (const version of versionsByWorkflow.get(workflow.workflowId) ?? []) {
      const list = versionsByAccount.get(workflow.accountId)
      if (list) list.push(version)
      else versionsByAccount.set(workflow.accountId, [version])
    }
  }
  const everPaidIds = new Set(everPaid.map((account) => account.accountId))
  const freeAccounts = active.filter((account) => !everPaidIds.has(account.accountId))
  const countsByRoute = new Map<AiRoute | 'no-ai', number>()
  for (const account of freeAccounts) {
    const route = latestDraftRoute(versionsByAccount.get(account.accountId) ?? [])
    countsByRoute.set(route, (countsByRoute.get(route) ?? 0) + 1)
  }
  const freeRoutes: FreeRouteRow[] = [...ROUTES, 'no-ai' as const].map((route) => ({
    route,
    count: countsByRoute.get(route) ?? 0,
    share: freeAccounts.length > 0 ? (countsByRoute.get(route) ?? 0) / freeAccounts.length : null,
  }))

  // Support minutes by plan AT THE ENTRY (design decision 6): the account's
  // subscription history replayed up to each entry's instant. Scoped to ALL
  // post-launch non-pilot accounts (the launch-date population, heartbeat
  // active or not) — support cost is operator accounting; a heartbeat
  // filter would silently drop minutes.
  const supportByPlan: Record<'free' | 'paid', SupportPlanRow> = {
    free: { plan: 'free', minutes: 0, entries: 0 },
    paid: { plan: 'paid', minutes: 0, entries: 0 },
  }
  for (const entry of input.supportEntries) {
    if (!postIds.has(entry.accountId)) continue
    const plan = planAtInstant(eventsByAccount.get(entry.accountId) ?? [], entry.happenedAt)
    const row = supportByPlan[plan]
    row.minutes += blocksToMinutes(entry.blocks)
    row.entries++
  }

  /* -------------------- cost line (task 2.3) -------------------- */

  const cost = buildCostMetrics(input, evaluations, approvalsByWorkflow, versionsByWorkflow)

  // Tokens per built workflow (task 6.1): the same ledger, read by the
  // pinned pure definition. Without the table nothing is computed — the
  // renderer prints exactly "not measured" instead of guessing zeros
  // (the cost line's rule).
  const tokens: TokensMetrics = input.aiUsageAvailable
    ? { measured: true, ...tokensPerBuiltWorkflow(input.aiUsage) }
    : {
        measured: false,
        builtWorkflows: 0,
        medianInputTokens: null,
        medianOutputTokens: null,
        p90InputTokens: null,
        p90OutputTokens: null,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      }

  return {
    reportEnd: input.end,
    since: input.since,
    launch: input.launch,
    totalNewAccounts: input.periodAccounts.length,
    phase3: {
      routes,
      total: {
        newAccounts: totalNew,
        workingWithoutHelp: totalWorking,
        decided: totalDecided,
        share: totalShare.share,
        verdict: totalShare.verdict,
      },
    },
    pending,
    accounts: accountRows,
    freePlan,
    freeRoutes,
    supportByPlan: [supportByPlan.free, supportByPlan.paid],
    cost,
    tokens,
  }
}

/** The settled ai_usage cost lines, scoped to the report's working hosted-route workflows (task 2.3). */
function buildCostMetrics(
  input: LaunchInput,
  evaluations: WorkflowVerdict[],
  approvalsByWorkflow: Map<string, LaunchApprovalInput[]>,
  versionsByWorkflow: Map<string, LaunchVersionInput[]>,
): CostMetrics {
  if (!input.aiUsageAvailable) {
    return { measured: false, perWorkingWorkflowMicroUsd: null, perRepairMicroUsd: null, workingWorkflows: 0, repairs: 0, draftMicroUsd: 0, repairMicroUsd: 0 }
  }
  const workingHosted = new Set(
    evaluations.filter((verdict) => isWorkingHosted(verdict)).map((verdict) => verdict.workflowId),
  )
  // Hosted repair versions on the same workflows: deduped approvals after
  // the first approval whose provenance is { source: 'repair', route:
  // 'hosted' }. Only these repairs feed the per-repair line — a repair
  // version of another route is Route B work, not route A cost.
  const repairKeys = new Set<string>()
  const repairWorkflows = new Set<string>()
  for (const workflowId of workingHosted) {
    const versions = versionsByWorkflow.get(workflowId) ?? []
    const first = firstApprovalOfWorkflow(versions, approvalsByWorkflow.get(workflowId) ?? [])
    if (first === null) continue
    const provenanceByVersion = new Map(versions.map((version) => [version.version, version.provenance]))
    for (const approval of approvalsByWorkflow.get(workflowId) ?? []) {
      if (approval.approvedAt.getTime() <= first.approvedAt.getTime()) continue
      const provenance = provenanceByVersion.get(approval.version)
      if (provenance !== undefined && provenance !== null && provenance.source === 'repair' && provenance.route === 'hosted') {
        repairKeys.add(`${workflowId}#${approval.version}`)
        repairWorkflows.add(workflowId)
      }
    }
  }
  let draftMicroUsd = 0
  let repairMicroUsd = 0
  for (const row of input.aiUsage) {
    if (row.settledAt === null || row.workflowId === null) continue
    // SETTLED rows only: an open reservation still carries its worst case,
    // and a failed call settles to zeros — neither is a cost yet.
    if (row.purpose === 'draft' && workingHosted.has(row.workflowId)) draftMicroUsd += row.costMicroUsd
    if (row.purpose === 'repair' && repairWorkflows.has(row.workflowId)) repairMicroUsd += row.costMicroUsd
  }
  return {
    measured: true,
    perWorkingWorkflowMicroUsd: workingHosted.size > 0 ? draftMicroUsd / workingHosted.size : null,
    perRepairMicroUsd: repairKeys.size > 0 ? repairMicroUsd / repairKeys.size : null,
    workingWorkflows: workingHosted.size,
    repairs: repairKeys.size,
    draftMicroUsd,
    repairMicroUsd,
  }
}

/** A workflow feeds the cost lines when it is a working hosted-route AI fetch (counts OR helped — both are working). */
function isWorkingHosted(verdict: { aiFetch: boolean; route: AiRoute | null; firstSuccessAt: Date | null }): boolean {
  return verdict.aiFetch && verdict.route === 'hosted' && verdict.firstSuccessAt !== null
}
