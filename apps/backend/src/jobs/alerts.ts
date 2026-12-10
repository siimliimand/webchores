/**
 * The alert channel for the jobs system (task 9.7). Keeping this behind a
 * one-method interface means deploy (9.12) can wire a webhook or a paging
 * tool later without touching the workers — v1 is deliberately honest and
 * boring: alerts are loud log lines on stderr, never silent.
 *
 * Alert kinds used today:
 * - 'detector-gap'            expected run past its window with neither a
 *                             terminal result nor a sent missed-run notice —
 *                             the detector missed it or its enqueue was lost.
 * - 'stuck-expected-run'      an expected run sat in a state that should have
 *                             moved: 'awaiting-device' whose device has been
 *                             back (first contact after the row began
 *                             awaiting) for over an hour with still no state
 *                             (design decision 3 of add-offline-aware-
 *                             scheduling; measured from `device_returned_at`
 *                             per fix-offline-and-recorder-review), or an
 *                             unknown state past the window.
 * - 'notice-undelivered'      detector claimed a notice, but no email_log
 *                             'sent' row exists for it (enqueue lost or
 *                             delivery kept failing).
 * - 'missing-schedule-alarm'  a device keeps making contact but its heartbeat
 *                             no longer lists a next due time for one of its
 *                             REGISTERED schedules — lost alarm on a running
 *                             Chrome (device-sync spec, surfaced at once,
 *                             not after the late window).
 * - 'unexpected-schedule'     a heartbeat lists a next due time for a clientId
 *                             with no active registration on this device —
 *                             the backend did not expect that schedule.
 * - 'self-check-failed'       the synthetic-run detector check did not pass —
 *                             the monitor itself is broken (9.11). "The
 *                             monitor is broken" is exactly the silent
 *                             failure the baseline forbids, so this alert
 *                             fires instead.
 * - 'billing-reconcile-failed' the daily billing reconciliation (add-billing
 *                             task 2.3) could not fetch or apply provider
 *                             subscription state for a stale account — the
 *                             webhook outage backstop (design risk 3) is
 *                             itself failing.
 * - 'ai-usage-missing'        the hosted-AI vendor answered a drafting turn
 *                             WITHOUT usage data (add-hosted-ai-drafting
 *                             design decision 3) — the request was billed at
 *                             the worst case in the ledger and someone must
 *                             check the vendor's usage reporting before the
 *                             caps stop meaning anything.
 */
export interface JobAlert {
  kind:
    | 'detector-gap'
    | 'stuck-expected-run'
    | 'notice-undelivered'
    | 'missing-schedule-alarm'
    | 'unexpected-schedule'
    | 'self-check-failed'
    | 'billing-reconcile-failed'
    | 'ai-usage-missing'
  /** One-line human summary (goes to the log / webhook subject). */
  message: string
  /** Identifiers for drill-down: expectedRunId, workflowName, dedupeKey, … */
  details?: Record<string, string | number | null>
}

export interface Alerts {
  alert(alert: JobAlert): Promise<void>
}

/**
 * Default channel: stderr log lines in a greppable format. Deploy wraps a
 * webhook in an Alerts implementation and passes it to startWorkers() and the
 * heartbeat route. The last `keep` alerts stay readable on `sent` (same
 * capture pattern as ConsoleMailer) so tests assert on the EXACT production
 * channel instead of a parallel test double.
 */
export class LogAlerts implements Alerts {
  readonly #write: (line: string) => void
  readonly sent: JobAlert[] = []
  readonly #keep: number

  constructor(
    write: (line: string) => void = (line) => console.error(line),
    opts: { keep?: number } = {},
  ) {
    this.#write = write
    this.#keep = opts.keep ?? 200
  }

  async alert(alert: JobAlert): Promise<void> {
    this.sent.push(alert)
    if (this.sent.length > this.#keep) this.sent.shift()
    const details = alert.details
      ? ' ' + Object.entries(alert.details)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
          .join(' ')
      : ''
    this.#write(`[jobs:alert] kind=${alert.kind} message=${JSON.stringify(alert.message)}${details}`)
  }
}
