import type { AiUsagePurpose, RunStatus, RunTriggerKind, SubscriptionStatus, SupportBucket, VersionProvenanceJson } from '../db/schema.js'

/**
 * Input row types for the launch report (tasks 2.1–2.3 of
 * add-launch-metrics) — the sibling of `types.ts` for the phase 3 gate and
 * the free-plan check. Plain data, no DB: the CLI script
 * (`scripts/launch-report.ts`) reads the tables and passes rows in, so the
 * metric functions (`launch-metrics.ts`) and the report builder
 * (`launch-report.ts`) stay pure and testable from fixtures alone.
 *
 * Two account lists, because the two sections have different populations
 * (decision 6): the phase 3 gate counts accounts created in the report
 * window (`--since` .. `--end`, design decision 2 — an account, not a
 * device), while the free-plan check's denominator is every account created
 * after the launch date (decision 015), which is NOT bounded by `--since`.
 * The script loads both; every other row list carries the union's data and
 * each section scopes to its own list by accountId.
 *
 * Pilot accounts are excluded by the loader (decision 015: their deposits
 * and payments are a different population; the report header says so).
 */

/** The four AI drafting routes (task 1.1's provenance vocabulary). */
export type AiRoute = 'paste' | 'own-key' | 'hosted' | 'connector'

/** One auth `user` row (an ACCOUNT — design decision 2 — never a device). */
export interface LaunchAccountInput {
  accountId: string
  email: string
  createdAt: Date
}

/**
 * One backed-up workflow. `deletedAt` is deliberately not carried: the gate
 * asks whether the account got a working workflow, and a workflow deleted
 * after its first successes still answers that question.
 */
export interface LaunchWorkflowInput {
  workflowId: string
  accountId: string
  name: string
}

/** The two v1 workflow kinds (add-watch-workflows), as parsed from a version's stored document. */
export type DocKind = 'fetch' | 'watch'

/**
 * One stored workflow version. `provenance` is the row's parsed jsonb value
 * (null = unknown — the report lists those accounts, never guesses);
 * `kind` is the version document's `kind` field, read through the backup
 * envelope by the loader (`{ doc, testCases }` — the inner document is
 * verbatim). Null when the value is malformed/absent.
 */
export interface LaunchVersionInput {
  workflowId: string
  version: number
  importedAt: Date
  provenance: VersionProvenanceJson | null
  kind: DocKind | null
}

/**
 * One device-scope approval of a workflow version, as loaded (NOT deduped):
 * devices duplicate approvals, so the report builder reduces them to the
 * earliest approvedAt per (workflowId, version) — the same hygiene
 * gate-report applies, kept here so the "first approved version" definition
 * has exactly one home (`launch-metrics.ts`).
 */
export interface LaunchApprovalInput {
  workflowId: string
  version: number
  approvedAt: Date
}

/** One run outcome. Only scheduled runs count for the working definition (design decision 3). */
export interface LaunchRunInput {
  workflowId: string
  status: RunStatus
  startedAt: Date
  triggerKind: RunTriggerKind
}

/**
 * One expected-run occurrence (the backend's schedule of what it expects the
 * device to deliver). `withdrawnAt` non-null rows are excluded by the
 * "first due" derivation — a withdrawn schedule has no next occurrence.
 */
export interface LaunchExpectedRunInput {
  workflowId: string
  dueTime: Date
  withdrawnAt: Date | null
}

/** One support_log entry (setup bucket disqualifies, ongoing does not — design decision 4). */
export interface LaunchSupportEntryInput {
  accountId: string
  bucket: SupportBucket
  blocks: number
  happenedAt: Date
}

/** One paired device's latest contact — the heartbeat liveness of an account (design decision 6). */
export interface LaunchDeviceInput {
  accountId: string
  lastSeenAt: Date
}

/**
 * One billing_events row (append-only webhook feed — the ONLY source of
 * subscription state, add-billing design decision 5, so it alone carries the
 * subscription history; a subscriptions row can never disagree with it).
 * `statusFromPayload` is the provider status the loader read defensively out
 * of `payload.data.status` (null when absent/not one of the five statuses);
 * the pure code never touches Paddle shapes.
 */
export interface LaunchBillingEventInput {
  accountId: string
  type: string
  occurredAt: Date
  statusFromPayload: SubscriptionStatus | null
}

/**
 * One ai_usage row (add-hosted-ai-drafting's cost ledger): one hosted
 * drafting/repair call, attributable to the workflow. Only SETTLED rows
 * carry a real cost (`settledAt` null = the reservation's worst case is
 * still open; failed calls settle to zeros), so the cost definition reads
 * settled rows only. The token counts ride along for the tokens-per-built-
 * workflow metric (add-guided-builder task 6.1, design decision 10).
 */
export interface LaunchAiUsageInput {
  accountId: string
  workflowId: string | null
  purpose: AiUsagePurpose
  costMicroUsd: number
  inputTokens: number
  outputTokens: number
  settledAt: Date | null
}

/** Everything the report builder needs. `since`/`end`/`launch` anchor the windows. */
export interface LaunchInput {
  /** The report period start (`--since`, required) — the phase 3 population window. */
  since: Date
  /** The report end (`--end`, default now) — anchors every window. */
  end: Date
  /** The launch date (decision 015 target, `--launch`, default 2027-01-12). */
  launch: Date
  /** Accounts created in [since, end], pilot accounts excluded — the phase 3 population. */
  periodAccounts: LaunchAccountInput[]
  /** Accounts created after `launch` (≤ end), pilot accounts excluded — the free-plan denominator source. */
  postLaunchAccounts: LaunchAccountInput[]
  workflows: LaunchWorkflowInput[]
  versions: LaunchVersionInput[]
  approvals: LaunchApprovalInput[]
  runs: LaunchRunInput[]
  expectedRuns: LaunchExpectedRunInput[]
  supportEntries: LaunchSupportEntryInput[]
  devices: LaunchDeviceInput[]
  billingEvents: LaunchBillingEventInput[]
  aiUsage: LaunchAiUsageInput[]
  /**
   * False when the `ai_usage` table does not exist yet (pre
   * add-hosted-ai-drafting database) — the cost line then renders exactly
   * "not measured", as the template shows, instead of guessing zeros.
   */
  aiUsageAvailable: boolean
}
