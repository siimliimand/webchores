import type { Mailer, OutgoingEmail } from './mailer.js'

/**
 * Attachment metadata as captured/logged by the console mailer
 * (add-email-file-attachments): name + byte size ONLY — the file content
 * itself never lands in logs or test captures.
 */
export interface CapturedAttachment {
  filename: string
  sizeBytes: number
}

/** A captured outgoing email; attachments are reduced to metadata. */
export type CapturedEmail = Omit<OutgoingEmail, 'attachments'> & {
  attachments?: readonly CapturedAttachment[]
}

/**
 * Logs every email to stdout instead of sending it. Default for dev/test
 * (MAILER=console): verification and reset links are visible in the server
 * log, and integration tests read `mailer.sent` to capture tokens. Keeps the
 * last `keep` emails so long test runs don't grow unbounded.
 */
export class ConsoleMailer implements Mailer {
  readonly sent: readonly CapturedEmail[] = []
  private readonly keep: number

  constructor(opts: { keep?: number; log?: (line: string) => void } = {}) {
    this.keep = opts.keep ?? 200
    this.#log = opts.log ?? ((line) => console.log(line))
  }

  #log: (line: string) => void

  async send(email: OutgoingEmail): Promise<void> {
    // add-email-file-attachments: an email carrying attachments is logged and
    // captured with name + byte size per attachment — NEVER the content. (The
    // decoded byte count, not the base64 length, is what reads naturally.)
    const attachments = email.attachments?.map((attachment) => ({
      filename: attachment.filename,
      sizeBytes: Buffer.from(attachment.contentBase64, 'base64').length,
    }))
    // The override always wins: emails without attachments capture `attachments: undefined`.
    const captured: CapturedEmail = { ...email, attachments }
    ;(this.sent as CapturedEmail[]).push(captured)
    if (this.sent.length > this.keep) {
      ;(this.sent as CapturedEmail[]).shift()
    }
    this.#log(`[mailer:console] kind=${email.kind} to=${email.to} subject=${JSON.stringify(email.subject)}`)
    this.#log(`[mailer:console] text=${JSON.stringify(email.text)}`)
    for (const attachment of attachments ?? []) {
      this.#log(`[mailer:console] attachment "${attachment.filename}" (${attachment.sizeBytes} bytes)`)
    }
  }
}
