import { lte } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { runAttachments } from '../db/schema.js'

/**
 * Expired run-attachment cleanup (add-email-file-attachments, task 2.6). The
 * email worker deletes a run's rows right after the provider accepts the
 * notice (send-then-delete); this sweep is the backstop for files that never
 * reach an accepted email — over-cap metadata reasons, unpaired devices,
 * failed sends abandoned at the deadline — at their 72-hour expiresAt
 * (file-capture spec: "kept by the backend ... for at most 72 hours").
 */

export interface AttachmentCleanupDeps {
  db: Db
  log: (line: string) => void
}

export interface AttachmentCleanupOptions {
  now?: Date
}

export interface AttachmentCleanupResult {
  /** Number of expired run_attachment rows deleted. */
  deletedAttachments: number
}

export async function runAttachmentCleanup(
  deps: AttachmentCleanupDeps,
  options: AttachmentCleanupOptions = {},
): Promise<AttachmentCleanupResult> {
  const now = options.now ?? new Date()

  // returning() instead of a bare delete so the deletion COUNT is real —
  // the log line must be honest, not assumed (same discipline as retention).
  const deleted = await deps.db
    .delete(runAttachments)
    .where(lte(runAttachments.expiresAt, now))
    .returning({ id: runAttachments.id })

  deps.log(`[jobs:attachment-cleanup] deleted ${deleted.length} expired attachment(s) (expires_at <= ${now.toISOString()})`)
  return { deletedAttachments: deleted.length }
}
