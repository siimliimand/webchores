import type { SubscriptionStatus } from '../db/schema.js'
import { BLOCK_MINUTES, decideShare, type ShareVerdict } from './metrics.js'
import type {
  AiRoute,
  LaunchApprovalInput,
  LaunchBillingEventInput,
  LaunchDeviceInput,
  LaunchExpectedRunInput,
  LaunchRunInput,
  LaunchSupportEntryInput,
  LaunchVersionInput,
  LaunchWorkflowInput,
} from './launch-types.js'

/**
 * Pure metric functions for the launch report (tasks 2.1–2.3 of
 * add-launch-metrics) — the sibling of `metrics.ts` for the phase 3 gate and
 * the free-plan check. Each function pins ONE definition and cites where it
 * comes from; the fixture tests (tests/launch-report.test.ts) pin the
 * numbers, so a later code change cannot silently move a gate number. No
 * DB, no env, no clock — everything is derived from the rows passed in.
 *
 * The undecided rule is decision 7 ("same undecided rule as
 * pilot-metrics"): `decideShare` is IMPORTED from metrics.js, not
 * re-implemented — one home for the rule.
 */

/**
 * Phase 3 gate thresholds. The gate itself: "7 of 10 new users get a working
 * Fetch workflow without our help, on the hosted route" (decision 011) —
 * 0.7 of the route's decided accounts. The 14-day working window and the
 * free-plan threshold (decision 015: fixed at 2% of post-launch accounts)
 * sit beside them. Pinned by tests — these numbers must not drift.
 */
export const PHASE3_GATE_THRESHOLD = 0.7
export const PHASE3_SUCCESS_WINDOW_DAYS = 14
export const FREE_PLAN_EVER_PAID_THRESHOLD = 0.02

/** "Active" for the free-plan denominator: a heartbeat in the last 30 days (decision 6). */
export const HEARTBEAT_ACTIVE_DAYS = 30

/**
 * The launch date as a target (decision 015: 2027-01-12). A TARGET, not a
 * commitment — the `--launch` flag overrides it, and it moves with the
 * actual public launch. Pinned by a test so the default cannot drift.
 */
export const DEFAULT_LAUNCH_DATE = '2027-01-12'

/** The routes, in the free-plan table's fixed render order (template order). */
export const ROUTES: readonly AiRoute[] = ['paste', 'own-key', 'hosted', 'connector']

/**
 * The phase 3 table's fixed render order: the GATE route first (decision
 * 011 — hosted is the gate), then the other routes in the template's order.
 * The free-plan route table uses ROUTES (paste, own-key, hosted, connector)
 * — the two templates differ, and both are mirrored exactly.
 */
export const PHASE3_ROUTE_ORDER: readonly AiRoute[] = ['hosted', 'paste', 'own-key', 'connector']

const DAY_MS = 24 * 60 * 60 * 1000

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

/**
 * Reduce approvals to the EARLIEST approvedAt per (workflowId, version)
 * (devices duplicate approvals — the hygiene gate-report applies in its
 * loader). Everything downstream ("first approved version", repairs) reads
 * the deduped list. Ties keep the LOWEST version (a same-instant approval
 * of v2 can precede v1's only by device clock skew; v1 is the first).
 */
export function dedupeApprovalsToEarliest(approvals: LaunchApprovalInput[]): LaunchApprovalInput[] {
  const earliest = new Map<string, LaunchApprovalInput>()
  for (const approval of approvals) {
    const key = `${approval.workflowId}#${approval.version}`
    const seen = earliest.get(key)
    if (!seen || approval.approvedAt.getTime() < seen.approvedAt.getTime()) {
      earliest.set(key, approval)
    }
  }
  return [...earliest.values()]
}

/** Outcome of pinning one workflow's deciding version (its FIRST approval). */
export interface FirstApproval {
  version: number
  approvedAt: Date
  provenance: LaunchVersionInput['provenance']
  /** The deciding version document's `kind` (fetch vs watch), null when unreadable. */
  kind: LaunchVersionInput['kind']
}

/**
 * The FIRST approved version of a workflow — the deciding version for the
 * whole phase 3 gate: its provenance names the route, its document's `kind`
 * says fetch vs watch. From the deduped approvals: the earliest approvedAt;
 * versions with no approval at all have no first approval (a draft never
 * approved cannot be working).
 */
export function firstApprovalOfWorkflow(
  versions: LaunchVersionInput[],
  dedupedApprovals: LaunchApprovalInput[],
): FirstApproval | null {
  const byVersion = new Map(versions.map((row) => [row.version, row]))
  let best: { version: number; approvedAt: Date } | null = null
  for (const approval of dedupedApprovals) {
    if (!byVersion.has(approval.version)) continue
    if (!best || approval.approvedAt.getTime() < best.approvedAt.getTime()) {
      best = { version: approval.version, approvedAt: approval.approvedAt }
    } else if (approval.approvedAt.getTime() === best.approvedAt.getTime() && approval.version < best.version) {
      best = { version: approval.version, approvedAt: approval.approvedAt }
    }
  }
  if (!best) return null
  const version = byVersion.get(best.version)
  return {
    version: best.version,
    approvedAt: best.approvedAt,
    provenance: version?.provenance ?? null,
    kind: version?.kind ?? null,
  }
}

// ---------------------------------------------------------------------------
// The per-workflow phase 3 evaluation
// ---------------------------------------------------------------------------

/** One workflow's phase 3 verdict — everything the route rollup needs. */
export interface WorkflowVerdict {
  workflowId: string
  accountId: string
  name: string
  /** The route of the deciding version when it is an AI draft (source 'ai' with a route). */
  route: AiRoute | null
  /** A FETCH workflow AI-drafted on `route` (the gate's subject). */
  aiFetch: boolean
  /**
   * The deciding version's provenance could not be read (null provenance —
   * legacy/malformed row — or source 'ai' without a route): the account is
   * LISTED as unknown-provenance, never guessed into a route (design Risks).
   */
  unknownProvenance: boolean
  /** The first (deciding) approval, null when the workflow was never approved. */
  approvedAt: Date | null
  /** Earliest succeeded SCHEDULED run within the 14-day window, null when none. */
  firstSuccessAt: Date | null
  /** Earliest due time among the workflow's non-withdrawn expected runs, null when none. */
  firstDue: Date | null
  /** A setup-bucket support entry for the account dated before `firstSuccessAt` (design decision 4). */
  helped: boolean
}

/**
 * Evaluate one workflow against the phase 3 definitions:
 *
 * - "Working" (design decision 3): a FETCH workflow whose FIRST approved
 *   version has provenance `{ source: 'ai', route }` AND at least one
 *   SUCCEEDED scheduled run within 14 days of that approval — on-demand and
 *   trial runs do not count (the gate is about a workflow that runs on its
 *   own).
 * - "Pending" (design decision 3): an AI-drafted fetch workflow whose first
 *   scheduled occurrence is due AFTER the approval+14d window (monthly jobs)
 *   — listed, not failed.
 * - "Without our help" (design decision 4): no setup-bucket support entry
 *   for the account dated before the first succeeded scheduled run; ongoing
 *   minutes never disqualify.
 */
export function evaluateWorkflow(
  workflow: LaunchWorkflowInput,
  versions: LaunchVersionInput[],
  dedupedApprovals: LaunchApprovalInput[],
  runs: LaunchRunInput[],
  expectedRuns: LaunchExpectedRunInput[],
  supportEntries: LaunchSupportEntryInput[],
): WorkflowVerdict {
  const first = firstApprovalOfWorkflow(versions, dedupedApprovals)
  const provenance = first?.provenance ?? null
  const route: AiRoute | null =
    provenance !== null && provenance.source === 'ai' && provenance.route !== undefined ? provenance.route : null
  // source 'ai' WITHOUT a parseable route cannot be attributed either — same
  // honest treatment as null provenance (listed, never guessed).
  const unknownProvenance =
    first !== null && (provenance === null || (provenance.source === 'ai' && provenance.route === undefined))
  const aiFetch = route !== null && (first?.kind ?? null) === 'fetch'

  const approvedAt = first?.approvedAt ?? null
  const firstSuccessAt = firstSuccessWithinWindow(approvedAt, runs)
  const firstDue = firstExpectedDue(expectedRuns)
  const helped = firstSuccessAt !== null && hasSetupHelpBefore(supportEntries, firstSuccessAt)

  return {
    workflowId: workflow.workflowId,
    accountId: workflow.accountId,
    name: workflow.name,
    route,
    aiFetch,
    unknownProvenance,
    approvedAt,
    firstSuccessAt,
    firstDue,
    helped,
  }
}

/**
 * The 14-day boundary (design decision 3): a succeeded scheduled run counts
 * when it started in [approvedAt, approvedAt + 14 days] — success on day 14
 * counts, day 15 does not. No approval → no window → null.
 */
export function firstSuccessWithinWindow(approvedAt: Date | null, runs: LaunchRunInput[]): Date | null {
  if (approvedAt === null) return null
  const start = approvedAt.getTime()
  const end = start + PHASE3_SUCCESS_WINDOW_DAYS * DAY_MS
  let earliest: Date | null = null
  for (const run of runs) {
    if (run.triggerKind !== 'schedule' || run.status !== 'succeeded') continue
    const at = run.startedAt.getTime()
    if (at < start || at > end) continue
    if (!earliest || at < earliest.getTime()) earliest = run.startedAt
  }
  return earliest
}

/**
 * A workflow is PENDING (listed, not failed) when it is an AI-drafted fetch
 * workflow whose FIRST scheduled occurrence is due after the approval+14d
 * window — the 14-day window catches a monthly job's first occurrence only
 * if it is due within 14 days (design decision 3). A workflow with a
 * first due time inside the window and no success is decided: not-working.
 */
export function isPending(verdict: Pick<WorkflowVerdict, 'aiFetch' | 'approvedAt' | 'firstSuccessAt' | 'firstDue'>): boolean {
  if (!verdict.aiFetch || verdict.approvedAt === null || verdict.firstSuccessAt !== null) return false
  const windowEnd = verdict.approvedAt.getTime() + PHASE3_SUCCESS_WINDOW_DAYS * DAY_MS
  return verdict.firstDue !== null && verdict.firstDue.getTime() > windowEnd
}

/** "First due": earliest due time among the workflow's NON-withdrawn expected runs (null when none). */
export function firstExpectedDue(expectedRuns: LaunchExpectedRunInput[]): Date | null {
  let earliest: Date | null = null
  for (const run of expectedRuns) {
    if (run.withdrawnAt !== null) continue
    if (!earliest || run.dueTime.getTime() < earliest.getTime()) earliest = run.dueTime
  }
  return earliest
}

/**
 * "Without our help": no setup-bucket support entry for the account dated
 * before the first succeeded scheduled run (design decision 4 — ongoing
 * minutes do not disqualify; the supported account only stops counting when
 * we helped BUILD the workflow).
 */
export function hasSetupHelpBefore(entries: LaunchSupportEntryInput[], successAt: Date): boolean {
  return entries.some((entry) => entry.bucket === 'setup' && entry.happenedAt.getTime() < successAt.getTime())
}

// ---------------------------------------------------------------------------
// Free-plan check (decision 015 / design decision 6)
// ---------------------------------------------------------------------------

/**
 * "Active": the account has a heartbeat in the last 30 days relative to the
 * report end (design decision 6) — a paired device's latest contact
 (`devices.last_seen_at`, the same instant the offline-alert and detector
 code read). Unpaired users have no device row and are the report's stated
 blind spot.
 */
export function isHeartbeatActive(devices: LaunchDeviceInput[], end: Date): boolean {
  const cutoff = end.getTime() - HEARTBEAT_ACTIVE_DAYS * DAY_MS
  return devices.some((device) => device.lastSeenAt.getTime() >= cutoff)
}

/**
 * A billing ACTIVATION event: any `subscription.*` lifecycle event or a paid
 * transaction (`transaction.paid` / `transaction.completed`). The synthetic
 * `deposit-credit-applied` marker (the pilot deposit credit) is NOT an
 * activation — pilot accounts are excluded from this population anyway.
 */
export function isActivationEvent(type: string): boolean {
  return type.startsWith('subscription.') || type === 'transaction.paid' || type === 'transaction.completed'
}

/**
 * "Ever on a paid subscription" (the free-plan numerator): the account has
 * ANY billing_events activation (decision 6). Webhooks are the only source
 * of subscription state, so an account the provider never touched has no
 * rows and reads as never paid.
 */
export function hasEverPaid(events: LaunchBillingEventInput[]): boolean {
  return events.some((event) => isActivationEvent(event.type))
}

/**
 * The plan at ONE instant, derived from subscription history (design
 * decision 6: "derived from subscription history — not the plan at report
 * time"). The billing_events rows are replayed in `occurredAt` order up to
 * the instant: a paid transaction activates; a `subscription.*` event sets
 * the status its payload carried (`data.status`); anything else is ignored.
 * Paid at the instant ⇔ the reconstructed status is one of the statuses
 * that carry the PAID plan — 'active', 'trialing', and 'past_due' (the
 * ≤ 7-day grace keeps Solo, mirroring subscriptionGrantsSolo's grace).
 * A 'canceled' event ends the paid plan at the report's lens — the
 * period-end nuance (cancel-at-period-end keeps access) is not
 * reconstructable from status alone, and counting post-cancel support as
 * FREE minutes is the honest direction for a cost lens. No events at all →
 * free at every instant.
 */
const PAID_STATUSES: readonly SubscriptionStatus[] = ['active', 'trialing', 'past_due']

export function planAtInstant(events: LaunchBillingEventInput[], at: Date): 'free' | 'paid' {
  const ordered = [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
  let status: SubscriptionStatus | null = null
  for (const event of ordered) {
    if (event.occurredAt.getTime() > at.getTime()) break
    if (event.type === 'transaction.paid' || event.type === 'transaction.completed') {
      status = 'active'
    } else if (event.type.startsWith('subscription.') && event.statusFromPayload !== null) {
      status = event.statusFromPayload
    }
  }
  return status !== null && PAID_STATUSES.includes(status) ? 'paid' : 'free'
}

/**
 * The AI route of an account's LATEST AI-DRAFTED version: among the versions
 * whose provenance is an AI draft with a route (`source === 'ai'`), the
 * highest-version row (importedAt breaks same-version ties across
 * workflows) — its route. Versions with any other provenance (recorded,
 * imported, the sample, a restore, a REPAIR) are not drafts and never mask
 * the AI draft: a workflow drafted on the hosted route and later repaired
 * still counts as 'hosted'. No AI-drafted version at all → 'no-ai', the
 * template's "no AI-drafted version" row. Callers pass every version of ALL
 * the account's workflows, so this is per account.
 */
export function latestDraftRoute(versions: LaunchVersionInput[]): AiRoute | 'no-ai' {
  let latest: LaunchVersionInput | null = null
  for (const row of versions) {
    const provenance = row.provenance
    if (provenance === null || provenance.source !== 'ai' || provenance.route === undefined) continue
    if (
      latest === null ||
      row.version > latest.version ||
      (row.version === latest.version && row.importedAt.getTime() > latest.importedAt.getTime())
    ) {
      latest = row
    }
  }
  return latest?.provenance?.route ?? 'no-ai'
}

// ---------------------------------------------------------------------------
// Shares and verdicts
// ---------------------------------------------------------------------------

/**
 * The share of one route (or the total): working-without-help over DECIDED
 * accounts (design decision 3: pending accounts are excluded from the
 * share; decided = working or not-working). No decided accounts → no share
 * and no verdict (the template's second "no data" cause). The verdict uses
 * the SAME undecided rule as the phase 2 gate (decision 7) via the imported
 * decideShare.
 */
export function routeShare(
  workingWithoutHelp: number,
  decided: number,
  threshold: number,
): { share: number | null; verdict: ShareVerdict | null } {
  if (decided <= 0) return { share: null, verdict: null }
  return { share: workingWithoutHelp / decided, verdict: decideShare(workingWithoutHelp, decided, threshold) }
}

/** Support minutes in half-hour blocks → minutes (BLOCK_MINUTES comes from metrics.js — one home). */
export function blocksToMinutes(blocks: number): number {
  return blocks * BLOCK_MINUTES
}
