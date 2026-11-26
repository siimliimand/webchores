/**
 * The per-site hourly run cap (task 5.4, baseline: "Runs per site are rate
 * limited").
 *
 * SPEC QUOTE (openspec/specs/run-scheduling/spec.md):
 *   "The extension MUST enforce a cap on runs per site per hour. A trigger
 *    arriving above the cap MUST be held in the queue, not dropped."
 *   Scenario "Cap reached": "the excess runs wait in the queue and the user
 *   can see them there."
 *
 * The baseline fixes the RULE but deliberately leaves the NUMBER open, so it
 * lives here as one named constant: six run STARTS per site per rolling
 * hour — enough headroom that a catch-up burst after days offline drains a
 * site's queue within one window, tight enough that no site sees more than
 * one run-start per ~10 minutes.
 *
 * Window semantics: ROLLING — a run counts while its recorded moment is
 * inside the last hour relative to the injected `now`. Counting reads the
 * run history (runId → workflow → primary domain): every history entry
 * records a run that occupied the device slot. `expired-missed` entries are
 * the one exception — those runs never started, so they do not count.
 *
 * QUEUE RULE (documented here because maybeStartNext implements it): the cap
 * blocks PER SITE, never the whole queue. When the next entry's site is at
 * cap, every entry for THAT site is skipped (stays pending, visibly, in
 * arrival order), but a later entry for a DIFFERENT site may start. This
 * keeps one busy site from starving the others (no head-of-line blocking
 * across sites) while preserving strict arrival order within a site.
 */

import type { WorkflowDocument } from '@bwa/workflow-schema'
import type { RunRecord } from '../lib/stores'

/** The cap value: run starts per site inside the rolling window. */
export const SITE_RUNS_PER_HOUR = 6

/** The rolling window length. */
export const SITE_CAP_WINDOW_MS = 60 * 60 * 1000

/**
 * The site a run belongs to: the workflow's FIRST declared domain. v1
 * workflows are single-site (the soak fixtures all declare one); a
 * multi-domain workflow counts against its primary site.
 */
export function primarySiteOf(doc: WorkflowDocument): string {
  return doc.permissions.domains[0] ?? ''
}

/**
 * True when `site` has reached the hourly cap: `SITE_RUNS_PER_HOUR` runs
 * started within the last `windowMs` relative to the injected `now`.
 * `expired-missed` history entries do not count (those runs never started).
 */
export function isSiteAtCap(params: {
  site: string
  /** The run history, oldest first (any order — counting is order-independent). */
  history: RunRecord[]
  /** workflowId → primary site (the caller precomputes it from the workflow store). */
  siteByWorkflow: Record<string, string>
  /** Injected clock — tests control time through it. */
  now: Date
  cap?: number
  windowMs?: number
}): boolean {
  const cap = params.cap ?? SITE_RUNS_PER_HOUR
  const windowMs = params.windowMs ?? SITE_CAP_WINDOW_MS
  const cutoff = params.now.getTime() - windowMs
  let started = 0
  for (const record of params.history) {
    if (record.state.status === 'expired-missed') continue // never started
    if (params.siteByWorkflow[record.workflowId] !== params.site) continue
    if (Date.parse(record.recordedAt) >= cutoff) started += 1
  }
  return started >= cap
}
