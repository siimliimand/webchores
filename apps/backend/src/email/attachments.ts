import type { RunNoticeAttachment } from './compose.js'

/**
 * Attachment decision helpers for run-notice emails (add-email-file-attachments).
 * Pure functions — no DB, no clock: the email worker (and the ingest seam)
 * resolve the stored facts and pass them in. Shared by jobs/email-worker.ts and
 * ingest/apply.ts so both sides read the workflow document identically.
 *
 * The skip-marker note-string contract is PINNED with the extension unit
 * (task 3.1), which writes these step-log warnings:
 * - `attachment skipped: watch method — saved as <filename or '(unknown)'>`
 * - `attachment skipped: too large (<size> MB) — saved as <filename>`
 * Parsing: take the text after `attachment skipped: ` as the reason part;
 * `savedAs` is whatever follows the LAST ` — saved as `.
 */

export const ATTACHMENT_SKIP_PREFIX = 'attachment skipped: '
export const ATTACHMENT_SAVED_AS_MARKER = ' — saved as '
const ATTACHMENT_SAVED_AS_UNKNOWN = '(unknown)'

/** The 1-hour wait (design decision 2): deadline = (finishedAt ?? startedAt) + 1h. */
export const ATTACHMENT_WAIT_MS = 60 * 60 * 1000

/** Poll cadence (task 2.4): first attempt +15 s (the ingest seam's startAfter), subsequent polls +30 s. */
export function attachmentPollDelayMs(poll: number): number {
  return poll >= 1 ? 30_000 : 15_000
}

/** The instant past which the notice stops waiting and goes out without the file. */
export function attachmentWaitDeadlineFromRun(finishedAt: Date | null, startedAt: Date): Date {
  return new Date((finishedAt ?? startedAt).getTime() + ATTACHMENT_WAIT_MS)
}

/**
 * True when the workflow document declares an attachment on its email_notice
 * output (task 1.1's `attach: "<stepId>"`). Defensive shape checks: docs are
 * stored verbatim JSON and this runs on unvalidated historic versions too — a doc
 * that cannot be read is simply not an attach workflow.
 *
 * The column value may be the BACKUP ENVELOPE, not the document: sync/backup.ts
 * stores `workflow_versions.doc` as `{ doc, testCases, active? }` (the schema is
 * frozen; test cases and the active marker live in the envelope, the inner doc
 * verbatim). `workflowDocOf` unwraps it — a workflow document itself never has a
 * top-level `doc` field (the schema is strictObject), so the unwrap is
 * unambiguous. Bare documents (never-synced fallbacks, historic rows) pass
 * through unchanged.
 */
export function hasAttachOutput(columnValue: unknown): boolean {
  return attachOutputIn(workflowDocOf(columnValue))
}

/** The document inside a stored `workflow_versions.doc` value: the envelope's inner `doc`, or the value itself. */
function workflowDocOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  const inner = (value as { doc?: unknown }).doc
  return typeof inner === 'object' && inner !== null ? inner : value
}

function attachOutputIn(doc: unknown): boolean {
  if (typeof doc !== 'object' || doc === null) return false
  const steps = (doc as { steps?: unknown }).steps
  if (!Array.isArray(steps)) return false
  return steps.some((step) => {
    if (typeof step !== 'object' || step === null) return false
    const candidate = step as { type?: unknown; kind?: unknown; attach?: unknown }
    return candidate.type === 'output' && candidate.kind === 'email_notice' && typeof candidate.attach === 'string'
  })
}

export interface ParsedSkipWarning {
  reason: 'watch-method' | 'too-large'
  savedAs: string
}

/**
 * Parses one pinned skip-marker warning. Returns null when the string does not
 * carry the prefix (ordinary locator-fallback warnings etc. are ignored).
 */
export function parseAttachmentSkipWarning(warning: string): ParsedSkipWarning | null {
  if (!warning.startsWith(ATTACHMENT_SKIP_PREFIX)) return null
  const rest = warning.slice(ATTACHMENT_SKIP_PREFIX.length)
  const markerAt = rest.lastIndexOf(ATTACHMENT_SAVED_AS_MARKER)
  const reason = markerAt >= 0 ? rest.slice(0, markerAt) : rest
  const savedAs = markerAt >= 0 ? rest.slice(markerAt + ATTACHMENT_SAVED_AS_MARKER.length) : ATTACHMENT_SAVED_AS_UNKNOWN
  if (reason.startsWith('too large')) return { reason: 'too-large', savedAs }
  if (reason.startsWith('watch method')) return { reason: 'watch-method', savedAs }
  return null
}

export interface AttachmentNoticeInput {
  /** The run's workflow declares an attach on its latest email_notice output. */
  attachWorkflow: boolean
  /** The run's stored status (attachment lines are a SUCCESS-notice concern). */
  status: string
  /** The run's run_attachments rows, first-first (pilot scope: one attachment). */
  attachmentRows: ReadonlyArray<{ filename: string; mime: string; sizeBytes: number }>
  /** The run's step-log warnings (seq order), carrying the pinned skip markers. */
  warnings: readonly string[]
  /** now − (finishedAt ?? startedAt): past 1 h the wait gives up. */
  elapsedMs: number
}

export type AttachmentNoticeDecision =
  | { action: 'irrelevant' }
  | { action: 'wait' }
  | { action: 'send'; attachment?: RunNoticeAttachment }

/**
 * The attach-aware run-notice decision (tasks 2.3–2.5), pure for unit tests:
 *
 * - `irrelevant` — non-attach workflows and non-succeeded runs compose exactly
 *   as before (byte-identical text; no attachment field on the email).
 * - `send` with `attached` — a row exists: the WORKER loads its bytes and
 *   carries them on the composed email.
 * - `send` with a `missing` reason — the extension reported why (pinned skip
 *   markers), or the wait expired. The notice explains the missing file.
 * - `wait` — an attach workflow succeeded, nothing arrived yet, and the run
 *   ended less than an hour ago: hold the notice (no email_log row, no
 *   noticeSentAt) and poll for the upload.
 *
 * Multiple rows or multiple skip warnings: the first wins (pilot scope is one
 * attachment per notice).
 */
export function attachmentNoticeDecision(input: AttachmentNoticeInput): AttachmentNoticeDecision {
  if (!input.attachWorkflow || input.status !== 'succeeded') return { action: 'irrelevant' }

  const [row] = input.attachmentRows
  if (row) {
    return {
      action: 'send',
      attachment: { status: 'attached', filename: row.filename, sizeBytes: row.sizeBytes },
    }
  }

  for (const warning of input.warnings) {
    const parsed = parseAttachmentSkipWarning(warning)
    if (parsed) {
      return {
        action: 'send',
        attachment: { status: 'missing', reason: parsed.reason, savedAs: parsed.savedAs },
      }
    }
  }

  if (input.elapsedMs < ATTACHMENT_WAIT_MS) return { action: 'wait' }
  return { action: 'send', attachment: { status: 'missing', reason: 'not-available-in-time' } }
}
