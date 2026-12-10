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
  // The late-attachment email (add-email-file-attachments): a run notice went
  // out before its file upload landed; the file follows in this separate email.
  | 'attachment-email'
  // Lapsed-backup emails (add-billing, design decision 7): sent DIRECTLY by
  // the backup-lapse sweep (jobs/backup-lapse.ts), not through the notice
  // email queue — no email_log row is written for them; the sweep dedupes
  // through billing_events marker rows instead.
  | 'backup-lapsed'
  | 'backup-deletion-warning'
  // Ops emails (jobs alerting — sent to the operator mailbox, never written
  // to email_log): the backend's own alert channel.
  | 'ops-alert'

/** One file attached to an outgoing email (add-email-file-attachments). */
export interface OutgoingAttachment {
  filename: string
  /** The file bytes, base64-encoded (Postmark's wire format, verbatim). */
  contentBase64: string
  contentType: string
}

export interface OutgoingEmail {
  to: string
  kind: EmailKind
  subject: string
  text: string
  html?: string
  /** Present for product emails; lets the mailer write email_log rows (9.8). */
  accountId?: string
  /**
   * File attachments (add-email-file-attachments): stored user-file bytes,
   * delivered only when the workflow document declares attach — still never
   * page content. Cap upstream (10 MB decoded, checked at upload).
   */
  attachments?: readonly OutgoingAttachment[]
}

export interface Mailer {
  send(email: OutgoingEmail): Promise<void>
}
