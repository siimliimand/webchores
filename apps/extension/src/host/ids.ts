/**
 * Identity helpers for the runner host (design.md decision 7): run ids and
 * the occurrence identity ("workflow id plus scheduled due time") shared by
 * queue, results and idempotency. Pure — no browser, no clock of its own.
 */

let sequence = 0

/** Fresh run id, unique per worker lifetime and unreadable enough to stay opaque. */
export function newRunId(now: Date): string {
  sequence += 1
  return `run-${now.getTime().toString(36)}-${sequence.toString(36)}`
}

/**
 * The occurrence identity this run belongs to (decision 7). On-demand runs
 * have no scheduled occurrence; their ref carries the enqueue moment so the
 * backend can still tell two manual runs apart.
 */
export function dueRef(
  workflowId: string,
  occurrence: { id: string; dueTimeIso: string } | null,
  fallbackTime: Date,
): string {
  if (occurrence === null) return `${workflowId}@on-demand:${fallbackTime.toISOString()}`
  return `${workflowId}@${occurrence.dueTimeIso}`
}

/** Outbox entry id: one result per run per recorded state. */
export function newOutboxId(runId: string, status: string, recordedAt: string): string {
  return `${runId}:${status}:${recordedAt}`
}
