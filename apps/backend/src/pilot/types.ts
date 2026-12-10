import type { ExpectedRunState, RunStatus, VersionProvenanceJson } from '../db/schema.js'

/**
 * Input row types for the pilot gate report (tasks 2.1/2.2 of
 * add-pilot-instrumentation; the repair provenance lookup is add-launch-metrics
 * task 2.4). Plain data, no DB: the CLI scripts (task 2.3) read the tables and
 * pass rows in, so the metric functions stay pure and testable from fixtures
 * alone.
 */

/** The two price groups the demand test distinguishes (spec: groups reported separately). */
export type PriceGroup = 15 | 39

/** Support time buckets: 'setup' (onboarding, building, first runs) vs 'ongoing' (everything after approval+scheduling). */
export type SupportBucket = 'setup' | 'ongoing'

/** Report group keys: the two price groups plus the total. */
export type GroupKey = 'total' | '15' | '39'

/**
 * One pilot account. `priceGroupSeen` is the demand-test record (what the
 * pilot was willing to pay); `priceConverted` is what they actually pay and
 * decides the report group. `endedAt === null` means the pilot is active;
 * group metrics cover active pilots only.
 */
export interface PilotAccountInput {
  accountId: string
  email: string
  priceGroupSeen: PriceGroup
  /** USD/month the pilot actually pays — may differ from the price group seen. */
  priceConverted: number
  depositDollars: number
  pilotStartAt: Date
  endedAt: Date | null
}

/**
 * One manual payment entry (billing is manual in phase 2). Append-only: a
 * correction is a new entry with a negative amount and a note (design
 * decision 2), so the history of a number stays visible.
 */
export interface PilotPaymentInput {
  accountId: string
  paymentId: string
  /** Negative = correction entry retracting an earlier one. */
  amountDollars: number
  paidAt: Date
  note: string | null
}

/**
 * One support-time entry in half-hour blocks (spec: entries rounded to
 * blocks — 40 minutes are stored as two blocks).
 */
export interface SupportEntryInput {
  accountId: string
  bucket: SupportBucket
  /** Half-hour blocks, rounded up from minutes by the recording CLI. */
  blocks: number
  happenedAt: Date
}

/** A pilot workflow with the declared sites of its latest version doc (`permissions.domains`). */
export interface WorkflowInfoInput {
  workflowId: string
  accountId: string
  name: string
  sites: string[]
}

/**
 * One expected-run occurrence with the delivered run's status attached
 * (null when nothing was delivered). State 'missed-notice-sent' means the
 * occurrence expired missed; 'awaiting-device' is neutral (design decision
 * 4: liveness reads expected runs).
 */
export interface ExpectedRunInput {
  workflowId: string
  dueTime: Date
  state: ExpectedRunState
  runStatus: RunStatus | null
}

/** Whether a live (withdrawnAt null) schedule registration exists for the workflow. */
export interface ScheduleInput {
  workflowId: string
  live: boolean
}

/**
 * One device-scope approval of a workflow version. The same version can be
 * approved on several devices; the caller dedupes to the EARLIEST approvedAt
 * per (workflowId, version) before measuring (design decision 3).
 */
export interface ApprovalInput {
  workflowId: string
  version: number
  approvedAt: Date
}

/** One run outcome. Only scheduled runs count for the outcomes-by-state gate number. */
export interface RunOutcomeInput {
  workflowId: string
  accountId: string
  status: RunStatus
  startedAt: Date
  triggerKind: 'schedule' | 'on-demand'
}

/**
 * One run-raised sign-in request, traced as an email_log row of kind
 * 'sign-in' (the terminal delivery later overwrites the runs row, so the
 * request survives only here). Carries no workflow or site — attribution
 * follows the account's declared sites (design decision 5).
 */
export interface SignInRequestInput {
  accountId: string
  requestedAt: Date
}

/** Everything the report builder needs. `reportEnd` anchors all windows. */
export interface ReportInput {
  accounts: PilotAccountInput[]
  payments: PilotPaymentInput[]
  supportEntries: SupportEntryInput[]
  workflows: WorkflowInfoInput[]
  expectedRuns: ExpectedRunInput[]
  schedules: ScheduleInput[]
  approvals: ApprovalInput[]
  runs: RunOutcomeInput[]
  signInRequests: SignInRequestInput[]
  /**
   * Recorded provenance per (workflowId, version) (add-launch-metrics task
   * 2.4): the script joins the workflow_versions.provenance column, already
   * defensively parsed (a malformed value arrives absent, exactly what
   * parseVersionProvenance stores). A missing entry reads as UNKNOWN
   * provenance for the repairs split — the report lists it, never guesses.
   * Optional so existing fixtures stay valid.
   */
  provenanceByWorkflowVersion?: Record<string, Record<number, VersionProvenanceJson>>
  reportEnd: Date
}
