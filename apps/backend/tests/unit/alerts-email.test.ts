import { describe, expect, it } from 'vitest'
import { EmailAlerts } from '../../src/jobs/alerts-email.js'
import type { Mailer, OutgoingEmail } from '../../src/auth/mailer.js'

/**
 * The email Alerts channel (close-pilot-hosting-gaps) — fake Mailer, no
 * network, no DB. The point of the class is the rate limit (one email per
 * alert kind per 15 minutes, record-then-send) and the contract: alert()
 * never throws, failures land on onError and the alert is dropped.
 */

/** Mailer test double in the ConsoleMailer style: captures into .sent. */
class FakeMailer implements Mailer {
  readonly sent: OutgoingEmail[] = []
  /** When set, the NEXT send() rejects with this error (one-shot). */
  failNext: unknown = null

  async send(email: OutgoingEmail): Promise<void> {
    if (this.failNext !== null) {
      const error = this.failNext
      this.failNext = null
      throw error
    }
    this.sent.push(email)
  }
}

describe('EmailAlerts (close-pilot-hosting-gaps)', () => {
  it('the same kind fired TEN times within fifteen minutes sends exactly ONE email', async () => {
    let now = 0
    const mailer = new FakeMailer()
    const alerts = new EmailAlerts({ mailer, to: 'ops@example.com', now: () => now })

    // One alert per minute for ten minutes — every sweep inside the window.
    for (let minute = 0; minute < 10; minute++) {
      now = minute * 60_000
      await alerts.alert({ kind: 'stuck-expected-run', message: `stuck run, sweep ${minute}` })
    }

    expect(mailer.sent).toHaveLength(1)
    expect(mailer.sent[0]!.text).toContain('stuck run, sweep 0')
  })

  it('sends again once the window has passed', async () => {
    let now = 0
    const mailer = new FakeMailer()
    const alerts = new EmailAlerts({ mailer, to: 'ops@example.com', now: () => now })

    await alerts.alert({ kind: 'detector-gap', message: 'first gap' })
    now += 15 * 60_000 + 1
    await alerts.alert({ kind: 'detector-gap', message: 'gap again, window passed' })

    expect(mailer.sent).toHaveLength(2)
    expect(mailer.sent[1]!.text).toContain('gap again, window passed')
  })

  it('rate limits per kind: two different kinds alternating ten times send two emails', async () => {
    const mailer = new FakeMailer()
    const alerts = new EmailAlerts({ mailer, to: 'ops@example.com', now: () => 0 })

    for (let i = 0; i < 10; i++) {
      await alerts.alert({ kind: 'detector-gap', message: `gap sweep ${i}` })
      await alerts.alert({ kind: 'self-check-failed', message: `check sweep ${i}` })
    }

    expect(mailer.sent).toHaveLength(2)
    expect(mailer.sent[0]!.subject).toContain('detector-gap')
    expect(mailer.sent[1]!.subject).toContain('self-check-failed')
  })

  it('a rejecting mailer never rejects alert(): the error lands on onError and the window still holds', async () => {
    let now = 0
    const mailer = new FakeMailer()
    mailer.failNext = new Error('postmark responded 500')
    const errors: unknown[] = []
    const alerts = new EmailAlerts({ mailer, to: 'ops@example.com', now: () => now, onError: (error) => errors.push(error) })

    await expect(alerts.alert({ kind: 'notice-undelivered', message: 'notice lost' })).resolves.toBeUndefined()
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('postmark responded 500')
    expect(mailer.sent).toHaveLength(0)

    // Record-then-send: the FAILED attempt stamped the window, so the very
    // same kind firing again cannot retry-storm the provider either.
    now = 60_000
    await alerts.alert({ kind: 'notice-undelivered', message: 'notice lost again' })
    expect(mailer.sent).toHaveLength(0)
    expect(errors).toHaveLength(1)
  })

  it('the email carries to, kind=ops-alert, subject, details and the plain-text footer', async () => {
    const mailer = new FakeMailer()
    const alerts = new EmailAlerts({ mailer, to: 'ops@example.com', now: () => 0 })

    await alerts.alert({
      kind: 'notice-undelivered',
      message: 'notice claimed but never sent',
      details: { noticeId: '42', workflowName: 'Monthly statements' },
    })

    const email = mailer.sent[0]!
    expect(email.to).toBe('ops@example.com')
    expect(email.kind).toBe('ops-alert')
    expect(email.subject).toBe('[BWA alert] notice-undelivered: notice claimed but never sent')
    expect(email.text).toContain('kind: notice-undelivered')
    expect(email.text).toContain('message: notice claimed but never sent')
    expect(email.text).toMatch(/^at: \d{4}-\d{2}-\d{2}T/m)
    expect(email.text).toContain('  noticeId=42')
    expect(email.text).toContain('  workflowName=Monthly statements')
    expect(email.text).toContain('Rate limit: one email per alert kind per 15 minutes. The database/logs hold the durable record.')
    expect(email.html).toBeUndefined()

    // No details → no `details:` block.
    await alerts.alert({ kind: 'unexpected-schedule', message: 'unknown nextDue' })
    expect(mailer.sent[1]!.text).not.toContain('details:')
  })

  it('a message long enough to blow the Postmark subject limit truncates to 200 chars with an ellipsis', async () => {
    const mailer = new FakeMailer()
    const alerts = new EmailAlerts({ mailer, to: 'ops@example.com', now: () => 0 })

    await alerts.alert({ kind: 'detector-gap', message: 'x'.repeat(250) })

    const subject = mailer.sent[0]!.subject
    expect(subject.length).toBe(200)
    expect(subject.endsWith('…')).toBe(true)
    expect(subject.startsWith('[BWA alert] detector-gap: ')).toBe(true)
  })
})
