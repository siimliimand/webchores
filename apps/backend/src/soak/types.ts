import type { ExpectedRunState, RunStatus } from '../db/schema.js'

/**
 * Input row types for the soak evidence report (add-soak-evidence-report
 * tasks 2.1/2.2). Plain data, no DB: the CLI script reads the tables and
 * passes rows in, so the metric functions stay pure and testable from
 * fixtures alone — the same discipline as src/pilot. Each row cites the
 * table it comes from; the script is the only place that knows SQL.
 */

/**
 * One scheduled occurrence with everything the no-silent-failure audit reads
 * (expected_runs, joined to its delivered run's final status when one was
 * delivered). `lateWindowEnd` is the audit's "late window still open" edge.
 */
export interface SoakExpectedRunInput {
  workflowId: string
  accountId: string
  workflowName: string
  dueTime: Date
  lateWindowEnd: Date
  state: ExpectedRunState
  /** Set when the owning schedule registration was withdrawn — listed separately, never a failure. */
  withdrawnAt: Date | null
  /** The delivered run's final status; null when nothing was delivered. */
  runStatus: RunStatus | null
}

/**
 * One recorded waiting period of a run (run_waits). `runStatus` is the
 * FINAL status of the wait's run — a wait whose run became 'expired-missed'
 * ended by expiry and must not start a signed-in span (design decision 3).
 */
export interface SoakWaitInput {
  accountId: string
  kind: RunStatus
  /** The waiting page's origin (scheme + host); null when the device could not read it. */
  siteOrigin: string | null
  startedAt: Date
  endedAt: Date | null
  runStatus: RunStatus | null
}

/**
 * One download step log row reduced to what the method table counts
 * (step_logs joined to runs + workflows). The step log carries no site, so
 * the SITE attribution follows the workflow's declared sites (the latest
 * version's `permissions.domains`, the same discipline as the gate report's
 * sign-in attribution): exactly one declared site → that site; zero or
 * several → the `unattributed` list names the workflow instead of guessing.
 */
export interface SoakDownloadInput {
  workflowId: string
  accountId: string
  /** The capture method that produced the file; null on pre-field payloads. */
  captureMethod: 'fetch' | 'blob-catch' | 'watch' | null
}

/** A workflow's declared sites (latest version doc, `permissions.domains`). */
export interface SoakWorkflowSitesInput {
  workflowId: string
  sites: string[]
}

/**
 * One device-day aggregate (device_contact_days). The row IS the aggregate —
 * no per-contact times exist anywhere (device-sync spec).
 */
export interface SoakContactDayInput {
  deviceId: string
  deviceName: string
  day: string
  count: number
}

/** One offline-period email recorded in the window (email_log, kind 'offline-device'). */
export interface SoakOfflineEmailInput {
  accountId: string
  sentAt: Date
}

/** Everything the report builder needs. `since`/`until` select the window. */
export interface SoakInput {
  since: Date
  until: Date
  expectedRuns: SoakExpectedRunInput[]
  waits: SoakWaitInput[]
  downloads: SoakDownloadInput[]
  workflowSites: SoakWorkflowSitesInput[]
  contactDays: SoakContactDayInput[]
  offlineEmails: SoakOfflineEmailInput[]
}
