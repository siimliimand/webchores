/**
 * The alert channel for the jobs system (task 9.7). Keeping this behind a
 * one-method interface means deploy (9.12) can wire a webhook or a paging
 * tool later without touching the workers — v1 is deliberately honest and
 * boring: alerts are loud log lines on stderr, never silent.
 *
 * Alert kinds used today:
 * - 'detector-gap'        expected run past its window with neither a
 *                         terminal result nor a sent missed-run notice —
 *                         the detector missed it or its enqueue was lost.
 * - 'stuck-expected-run'  an expected run sat in a non-terminal state well
 *                         past its window (detector has not caught up).
 * - 'notice-undelivered'  detector claimed a notice, but no email_log 'sent'
 *                         row exists for it (enqueue lost or delivery kept
 *                         failing).
 * - 'self-check-failed'   the synthetic-run detector check did not pass —
 *                         the monitor itself is broken (9.11). "The monitor
 *                         is broken" is exactly the silent failure the
 *                         baseline forbids, so this alert fires instead.
 */
export interface JobAlert {
  kind: 'detector-gap' | 'stuck-expected-run' | 'notice-undelivered' | 'self-check-failed'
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
 * webhook in an Alerts implementation and passes it to startWorkers().
 */
export class LogAlerts implements Alerts {
  readonly #write: (line: string) => void

  constructor(write: (line: string) => void = (line) => console.error(line)) {
    this.#write = write
  }

  async alert(alert: JobAlert): Promise<void> {
    const details = alert.details
      ? ' ' + Object.entries(alert.details)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
          .join(' ')
      : ''
    this.#write(`[jobs:alert] kind=${alert.kind} message=${JSON.stringify(alert.message)}${details}`)
  }
}
