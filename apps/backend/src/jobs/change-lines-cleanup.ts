import { lte } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { runChangeLines } from '../db/schema.js'

/**
 * Expired Watch change-lines cleanup (add-watch-workflows, tasks 4.2). The
 * email worker deletes a run's row right after the provider accepts the
 * notice (send-then-delete, design decision 7); this sweep is the backstop
 * for lines that never reach an accepted email — unpaired devices, failed
 * sends abandoned at the deadline — at their 72-hour expiresAt (ingest +
 * 72 h; decision 7: "expires_at 72 h"). The run-attachments pattern's job,
 * registered the same way (src/jobs/register.ts).
 */

export interface ChangeLinesCleanupDeps {
  db: Db
  log: (line: string) => void
}

export interface ChangeLinesCleanupOptions {
  now?: Date
}

export interface ChangeLinesCleanupResult {
  /** Number of expired run_change_lines rows deleted. */
  deletedChangeLines: number
}

export async function runChangeLinesCleanup(
  deps: ChangeLinesCleanupDeps,
  options: ChangeLinesCleanupOptions = {},
): Promise<ChangeLinesCleanupResult> {
  const now = options.now ?? new Date()

  // returning() instead of a bare delete so the deletion COUNT is real —
  // the log line must be honest, not assumed (same discipline as retention).
  const deleted = await deps.db
    .delete(runChangeLines)
    .where(lte(runChangeLines.expiresAt, now))
    .returning({ id: runChangeLines.id })

  deps.log(`[jobs:change-lines-cleanup] deleted ${deleted.length} expired change-lines row(s) (expires_at <= ${now.toISOString()})`)
  return { deletedChangeLines: deleted.length }
}
