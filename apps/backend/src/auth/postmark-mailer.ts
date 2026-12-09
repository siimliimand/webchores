import type { Mailer, OutgoingEmail } from './mailer.js'

/**
 * Postmark implementation of the Mailer interface (task 9.8). Plain fetch
 * against the REST API — no SDK dependency (one HTTP endpoint is not worth a
 * package). Selected in src/server.ts when MAILER=postmark; unit tests inject
 * a fake fetch, so no network is touched in the suite.
 *
 * The mailer itself is transport-only: it maps every API error to a typed
 * `PostmarkDeliveryError` carrying the provider code and message. Persisting
 * the outcome into `email_log` (recipient + reason on failure — the
 * "delivery failure is visible" requirement) is the EMAIL WORKER's job, so
 * the log has exactly one writer and dedupe stays consistent (see
 * src/jobs/email-worker.ts).
 */

const DEFAULT_API_BASE = 'https://api.postmarkapp.com'

/** A Postmark API error, typed so callers can distinguish transient from permanent. */
export class PostmarkDeliveryError extends Error {
  /** Postmark's numeric ErrorCode (0 would be success; e.g. 300 = invalid recipient, 403 = wrong token). */
  readonly code: number
  /** The provider's message, verbatim — this is what lands in email_log.failure_reason. */
  readonly providerMessage: string

  constructor(code: number, providerMessage: string) {
    super(`Postmark delivery failed (code ${code}): ${providerMessage}`)
    this.name = 'PostmarkDeliveryError'
    this.code = code
    this.providerMessage = providerMessage
  }
}

export interface PostmarkSendResult {
  /** Postmark MessageId from a 2xx response. */
  messageId: string
}

export interface PostmarkMailerOptions {
  /** Postmark server token (env POSTMARK_TOKEN). */
  serverToken: string
  /** From address, e.g. 'BWA <no-reply@example.com>' (env POSTMARK_FROM). */
  from: string
  /** Postmark message stream; defaults to Postmark's 'outbound'. */
  messageStream?: string
  /** API base override (tests only; production default is api.postmarkapp.com). */
  apiBaseUrl?: string
  /** Fetch implementation override (tests inject a fake; no network in the suite). */
  fetchImpl?: typeof fetch
}

/** The subset of the Postmark /email response this mailer reads. */
interface PostmarkResponse {
  MessageId?: string
  ErrorCode?: number
  Message?: string
}

export class PostmarkMailer implements Mailer {
  readonly #serverToken: string
  readonly #from: string
  readonly #messageStream: string
  readonly #apiBase: string
  readonly #fetchImpl: typeof fetch

  constructor(options: PostmarkMailerOptions) {
    this.#serverToken = options.serverToken
    this.#from = options.from
    this.#messageStream = options.messageStream ?? 'outbound'
    this.#apiBase = options.apiBaseUrl ?? DEFAULT_API_BASE
    this.#fetchImpl = options.fetchImpl ?? fetch
  }

  /**
   * The Mailer interface entry point (returns void — the pinned contract).
   * The email worker calls {@link deliver} instead so it can read the
   * provider MessageId for email_log.
   */
  async send(email: OutgoingEmail): Promise<void> {
    await this.deliver(email)
  }

  /**
   * Sends one email via POST /email. Resolves with the provider MessageId on
   * success; rejects with PostmarkDeliveryError (API error payload) or the
   * original network error wrapped in one (transport failure). NEVER
   * resolves-or-rejects silently: the caller decides whether the outcome is
   * retried — the failure reason is always available for email_log.
   */
  async deliver(email: OutgoingEmail): Promise<PostmarkSendResult> {
    let response: Response
    try {
      response = await this.#fetchImpl(`${this.#apiBase}/email`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Postmark-Server-Token': this.#serverToken,
        },
        body: JSON.stringify({
          From: this.#from,
          To: email.to,
          Subject: email.subject,
          TextBody: email.text,
          ...(email.html !== undefined ? { HtmlBody: email.html } : {}),
          // add-email-file-attachments: attachment bytes are already base64 on
          // our interface, exactly Postmark's wire format. Postmark rejects
          // messages above 10 MB total — our own 413 upload cap upstream is
          // stricter, so deliver() never needs to police size itself.
          ...(email.attachments?.length
            ? {
                Attachments: email.attachments.map((attachment) => ({
                  Name: attachment.filename,
                  Content: attachment.contentBase64,
                  ContentType: attachment.contentType,
                })),
              }
            : {}),
          // Tag = kind so Postmark's dashboard groups our emails the way
          // email_log.kind does.
          Tag: email.kind,
          MessageStream: this.#messageStream,
        }),
      })
    } catch (cause) {
      // Network/DNS failure: typed too, so the worker logs one consistent shape.
      const reason = cause instanceof Error ? cause.message : String(cause)
      throw new PostmarkDeliveryError(-1, `network error: ${reason}`)
    }

    const body = (await response.json().catch(() => ({}))) as PostmarkResponse
    if (!response.ok || (body.ErrorCode ?? 0) !== 0) {
      throw new PostmarkDeliveryError(
        body.ErrorCode ?? -response.status,
        body.Message ?? `HTTP ${response.status}`,
      )
    }
    return { messageId: body.MessageId ?? 'unknown' }
  }
}
