/**
 * The outcome reporter (task 8.2): every TERMINAL *and* WAITING run state
 * becomes (a) a run-history record (the panel's "last run") and (b) one
 * `run-result` outbox entry carrying the ingest contract's fields — the
 * flush loop (task 8.3) delivers it.
 *
 * One choke point for both writers — the runner host's `recordOutcome` and
 * the scheduler's expired/refused-occurrence records — so the contract
 * fields (workflow name, started/finished, scheduled due time, trigger
 * kind, notice flag, per-step log) are filled identically everywhere.
 *
 * WAITING IS A REPORTED STATE, NOT AN ENDING (spec): a waiting entry has
 * `finishedAt: null` and `noticeWanted: false` — it is not a notice (the
 * sign-in EMAIL entry is separate and exists). The backend applies results
 * last-write-wins per (device, runId), so this entry is always followed by
 * the run's terminal entry, which wins.
 *
 * Pure over the stores; no browser. Runs are never blocked by this — the
 * outbox enqueue is fire-and-forget storage, delivery is task 8.3's loop.
 */

import { isTerminal, type RunState } from '@bwa/interpreter'
import {
  appendRunRecord,
  enqueueOutboxEntry,
  loadWorkflowRecord,
  type RunResultOutboxEntry,
} from '../lib/stores'
import { newOutboxId } from './ids'

export interface RecordOutcomeOptions {
  /** Injected clock's current instant. */
  now: Date
  /** The workflow's display name when the caller has the doc; loaded from the workflow store otherwise. */
  workflowName?: string
}

/**
 * The moment the run STARTED: its first executed step's start time; runs
 * that never executed a step (pre-start refusals, expired occurrences) use
 * the recording moment. The contract's `startedAt` is non-null.
 */
export function runStartedAt(state: RunState, recordedAt: string): string {
  const first = state.log[0]
  return typeof first?.startedAt === 'string' ? first.startedAt : recordedAt
}

/** Build the run-result outbox entry for one recorded state (pure). */
export function buildRunResultEntry(
  state: RunState,
  params: { workflowName: string; recordedAt: string },
): RunResultOutboxEntry {
  const terminal = isTerminal(state.status)
  return {
    id: newOutboxId(state.runId, state.status, params.recordedAt),
    runId: state.runId,
    workflowId: state.workflowId,
    occurrenceId: state.occurrence?.id,
    summary: {
      status: state.status,
      ...(terminal ? { endedAt: params.recordedAt } : {}),
      ...(state.failure !== undefined ? { failure: state.failure } : {}),
    },
    // Task 2.1 (add-offline-aware-scheduling): a superseded occurrence names
    // the one that superseded it — pinned contract field, present ONLY on
    // 'skipped-superseded' (the wire layer carries it verbatim).
    ...(state.status === 'skipped-superseded' && state.supersededBy !== undefined
      ? { supersededBy: { id: state.supersededBy.id, dueTimeIso: state.supersededBy.dueTimeIso } }
      : {}),
    attempts: 0,
    queuedAt: params.recordedAt,
    workflowName: params.workflowName,
    startedAt: runStartedAt(state, params.recordedAt),
    finishedAt: terminal ? params.recordedAt : null,
    // "the occurrence's scheduled due time" — waiting runs' expiry already
    // computes it from the same source (`runDueInstant` = the occurrence's
    // dueTimeIso); null for on-demand runs, which have no occurrence.
    scheduledDueTime: state.occurrence?.dueTimeIso ?? null,
    triggerKind: state.trigger,
    // A terminal state IS the notice-worthy event (default true, task 8.4);
    // a waiting state is not a notice — false. A REPLAY run (task 4.1 of
    // add-recorder, design decision 8) is a diagnostic replay of a recording:
    // its result lands in history and the outbox for the record, but it must
    // not email the user like a fetched result.
    noticeWanted: terminal && state.replay !== true,
    // The full per-step log (task 8.1). It carries NO page content — the
    // no-leak invariant is pinned by tests on both this entry and history.
    log: state.log,
  }
}

/**
 * Record one state: append the history record (the FULL RunState — the log
 * rides along) and enqueue the run-result entry. Returns the entry.
 */
export async function recordRunOutcome(state: RunState, opts: RecordOutcomeOptions): Promise<RunResultOutboxEntry> {
  const recordedAt = opts.now.toISOString()
  const workflowName =
    opts.workflowName ?? (await loadWorkflowRecord(state.workflowId))?.name ?? state.workflowId
  await appendRunRecord({
    runId: state.runId,
    workflowId: state.workflowId,
    occurrenceId: state.occurrence?.id,
    state,
    recordedAt,
  })
  const entry = buildRunResultEntry(state, { workflowName, recordedAt })
  await enqueueOutboxEntry(entry)
  return entry
}
