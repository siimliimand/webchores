/**
 * The transactional email boundary. Better Auth's send hooks (verification,
 * password reset) and the later product notifications (run notices, sign-in
 * requests, missed runs — tasks 9.8+) all go through this interface, so the
 * provider swap never touches auth or route code.
 *
 * Postmark (with SPF/DKIM on the product domain, delivery-failure logging into
 * `email_log`) arrives in task 9.8 behind this same interface.
 */

export type EmailKind =
  // Better Auth transactional emails
  | 'email-verification'
  | 'password-reset'
  // Product notification emails (later waves; matches email_log.kind values)
  | 'run-notice'
  | 'failure'
  | 'sign-in'
  | 'missed-run'
  | 'grouped-sign-in'
  | 'offline-device'

export interface OutgoingEmail {
  to: string
  kind: EmailKind
  subject: string
  text: string
  html?: string
  /** Present for product emails; lets the mailer write email_log rows (9.8). */
  accountId?: string
}

export interface Mailer {
  send(email: OutgoingEmail): Promise<void>
}
