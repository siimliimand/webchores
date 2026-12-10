import type { Alerts, JobAlert } from './alerts.js'

/**
 * The webhook Alerts channel (task 9.12, decision-log 004 deploy wave): POSTs
 * every job alert as JSON to a webhook URL (Slack-compatible incoming
 * webhooks, a pager, a plain collector — anything that accepts a POST).
 *
 * CONTRACT (same bar as LogAlerts, never louder): alert() NEVER throws and
 * NEVER rejects — a broken webhook must not break, retry-loop, or crash a
 * worker. Failures are reported through the injected onError sink (stderr in
 * production) and the alert is dropped; the jobs system's own logs and the
 * database (email_log, expected_runs states) remain the durable record.
 *
 * Payload shape (documented for webhook receivers):
 * `{ kind, message, details?, at }` — `kind` is one of the JobAlert kinds
 * ('detector-gap' | 'stuck-expected-run' | 'notice-undelivered' |
 * 'missing-schedule-alarm' | 'unexpected-schedule' | 'self-check-failed' |
 * 'billing-reconcile-failed'),
 * `at` is the ISO instant the alert was relayed.
 *
 * Selected by env `ALERTS_WEBHOOK_URL` in src/server.ts (startWorkers wiring);
 * unset → the stderr LogAlerts default. `deploy/alerts-webhook.mjs` is the
 * standalone ops mirror of this class for manual drills.
 */
export interface WebhookAlertsOptions {
  /** The webhook endpoint (https in production; local URLs for tests). */
  url: string
  /** Injectable fetch (tests); default: the ambient global fetch. */
  fetch?: typeof fetch
  /** POST timeout in milliseconds; default 5000. */
  timeoutMs?: number
  /** Failure sink; default console.error. Receives the error, never throws. */
  onError?: (error: unknown) => void
}

export class WebhookAlerts implements Alerts {
  readonly #url: string
  readonly #doFetch: typeof fetch
  readonly #timeoutMs: number
  readonly #onError: (error: unknown) => void

  constructor(options: WebhookAlertsOptions) {
    this.#url = options.url
    this.#doFetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.#timeoutMs = options.timeoutMs ?? 5000
    this.#onError = options.onError ?? ((error) => console.error('[jobs:alerts-webhook] delivery failed', error))
  }

  async alert(alert: JobAlert): Promise<void> {
    const body = JSON.stringify({
      kind: alert.kind,
      message: alert.message,
      ...(alert.details !== undefined ? { details: alert.details } : {}),
      at: new Date().toISOString(),
    })
    try {
      const response = await this.#doFetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
      if (!response.ok) {
        // Drain the body so the socket is released, then report honestly.
        await response.body?.cancel().catch(() => {})
        this.#onError(new Error(`webhook responded ${response.status}`))
      }
    } catch (error) {
      // Timeout, DNS failure, connection refused — all the same: log, drop,
      // never propagate. A webhook is best-effort by contract.
      this.#onError(error)
    }
  }
}
