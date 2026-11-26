import type { Mailer, OutgoingEmail } from './mailer.js'

/**
 * Logs every email to stdout instead of sending it. Default for dev/test
 * (MAILER=console): verification and reset links are visible in the server
 * log, and integration tests read `mailer.sent` to capture tokens. Keeps the
 * last `keep` emails so long test runs don't grow unbounded.
 */
export class ConsoleMailer implements Mailer {
  readonly sent: readonly OutgoingEmail[] = []
  private readonly keep: number

  constructor(opts: { keep?: number; log?: (line: string) => void } = {}) {
    this.keep = opts.keep ?? 200
    this.#log = opts.log ?? ((line) => console.log(line))
  }

  #log: (line: string) => void

  async send(email: OutgoingEmail): Promise<void> {
    ;(this.sent as OutgoingEmail[]).push(email)
    if (this.sent.length > this.keep) {
      ;(this.sent as OutgoingEmail[]).shift()
    }
    this.#log(`[mailer:console] kind=${email.kind} to=${email.to} subject=${JSON.stringify(email.subject)}`)
    this.#log(`[mailer:console] text=${JSON.stringify(email.text)}`)
  }
}
