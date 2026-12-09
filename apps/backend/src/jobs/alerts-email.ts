import type { Mailer } from '../auth/mailer.js'
import type { Alerts, JobAlert } from './alerts.js'

/**
 * Postmark (like most providers) caps the subject line; we target 200
 * characters and cut with an ellipsis rather than risk a 300-code rejection
 * for a long message.
 */
const SUBJECT_MAX = 200

/** One email per alert kind per 15 minutes (the default rate limit window). */
const DEFAULT_RATE_LIMIT_MS = 15 * 60 * 1000

/**
 * Truncate to `max` characters, ending on an ellipsis when anything was cut.
 */
function truncateWithEllipsis(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, max - 1) + '…'
}

/**
 * The email Alerts channel (deploy wave, close-pilot-hosting-gaps): relays
 * job alerts to the operator's mailbox through the Mailer, so a pilot host
 * with no webhook can still wake a person. Plain text only — ops mail is for
 * reading, not rendering.
 *
 * CONTRACT (same bar as LogAlerts and WebhookAlerts, never louder): alert()
 * NEVER throws and NEVER rejects — a broken mailer must not break,
 * retry-loop, or crash a worker. Failures are reported through the injected
 * onError sink and the alert is dropped; the jobs system's own logs and the
 * database (expected_runs states, the alert's stderr line) remain the durable
 * record.
 *
 * RATE LIMIT: one email per alert kind per 15 minutes. The detectors sweep
 * every few minutes, so a genuinely stuck job re-fires on every sweep —
 * without the window it would flood the operator's inbox within an hour and
 * train everyone to ignore the mailbox. The trade-off is stated honestly:
 * the send timestamp is stamped BEFORE attempting delivery (record-then-
 * send), so a failing mailer cannot retry-storm the provider either — but
 * one failed send also silences that kind for the whole window. That is the
 * accepted cost; the durable record stays in the database/logs per the
 * alerts contract.
 *
 * Selected by env `ALERTS_EMAIL` in src/server.ts, and only when
 * `ALERTS_WEBHOOK_URL` is unset — the webhook wins when both are set (it is
 * the richer channel); email is the rate-limited fallback channel.
 */
export interface EmailAlertsOptions {
  /** The Mailer (PostmarkMailer in production; tests inject a fake). */
  mailer: Mailer
  /** The ops mailbox that receives every alert email. */
  to: string
  /** Suppression window per alert kind in milliseconds; default 15 minutes. */
  rateLimitMs?: number
  /** Injectable clock (tests); default Date.now. Millisecond epoch. */
  now?: () => number
  /** Failure sink; default console.error. Receives the error, never throws. */
  onError?: (error: unknown) => void
}

export class EmailAlerts implements Alerts {
  readonly #mailer: Mailer
  readonly #to: string
  readonly #rateLimitMs: number
  readonly #now: () => number
  readonly #onError: (error: unknown) => void
  /** Alert kind → epoch ms of the last send ATTEMPT for that kind. */
  readonly #lastSentAt = new Map<string, number>()

  constructor(options: EmailAlertsOptions) {
    this.#mailer = options.mailer
    this.#to = options.to
    this.#rateLimitMs = options.rateLimitMs ?? DEFAULT_RATE_LIMIT_MS
    this.#now = options.now ?? (() => Date.now())
    this.#onError = options.onError ?? ((error) => console.error('[jobs:alerts-email] delivery failed', error))
  }

  async alert(alert: JobAlert): Promise<void> {
    const now = this.#now()
    const lastSentAt = this.#lastSentAt.get(alert.kind)
    if (lastSentAt !== undefined && now - lastSentAt < this.#rateLimitMs) {
      // Inside the suppression window: return WITHOUT sending. This IS the
      // feature — a stuck job firing every sweep cannot flood the inbox.
      return
    }
    // Record-then-send: stamp the attempt BEFORE delivery, so a failing
    // mailer cannot retry-storm the provider either. Cost (stated in the
    // class docs): one failed send silences this kind for the window.
    this.#lastSentAt.set(alert.kind, now)
    try {
      await this.#mailer.send({
        to: this.#to,
        kind: 'ops-alert',
        subject: truncateWithEllipsis(`[BWA alert] ${alert.kind}: ${alert.message}`, SUBJECT_MAX),
        text: this.plainText(alert),
      })
    } catch (error) {
      // Provider error, network failure, misconfiguration — all the same:
      // report, drop, never propagate. Email alerts are best-effort by
      // contract.
      this.#onError(error)
    }
  }

  /**
   * The plain-text body: kind, message, the ISO instant, then details as
   * indented key=value lines when present, and a footer that tells the reader
   * why the next identical alert may take up to 15 minutes to arrive.
   */
  private plainText(alert: JobAlert): string {
    const lines = [
      `kind: ${alert.kind}`,
      `message: ${alert.message}`,
      `at: ${new Date().toISOString()}`,
    ]
    if (alert.details !== undefined) {
      lines.push('details:')
      for (const [key, value] of Object.entries(alert.details)) {
        lines.push(`  ${key}=${String(value)}`)
      }
    }
    lines.push('', 'Rate limit: one email per alert kind per 15 minutes. The database/logs hold the durable record.')
    return lines.join('\n')
  }
}
