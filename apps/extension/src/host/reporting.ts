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
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  appendRunRecord,
  countSuccessForVersion,
  enqueueOutboxEntry,
  loadNoticePrefs,
  loadStoredAttachments,
  loadWorkflowRecord,
  removeStoredAttachments,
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
 * How many successes of the current approved version still notify under the
 * default limit (task 6.1, design decision 9): "The first two send a
 * success notice; after that success notices are off unless the user turns
 * them on for that workflow."
 */
export const SUCCESS_NOTICE_LIMIT = 2

/**
 * True when the document's email output attaches a file
 * (add-email-file-attachments): any `email_notice` output with an `attach`.
 * The document is trusted (ATTACH_INVALID already validated the reference).
 */
function hasAttachOutput(doc: WorkflowDocument | undefined): boolean {
  return doc?.steps.some((step) => step.type === 'output' && step.kind === 'email_notice' && step.attach !== undefined) ?? false
}

/**
 * The success-notice decision for one recorded state (task 6.1): undefined
 * for every state whose notice flag keeps its built-in meaning (failures,
 * sign-in, missed runs, duplicates — all unaffected; waiting; replays).
 * For a `succeeded` run the DEVICE counts successful runs per approved
 * version (reset when a new version is approved, i.e. when the record's
 * `activeVersion` changes): the first `SUCCESS_NOTICE_LIMIT` successes of
 * the version notify, later ones only when the per-workflow toggle is on.
 * Replays never count (they are diagnostic runs that never notify).
 *
 * add-email-file-attachments (design decision 6, task 2.5's device half):
 * a workflow whose email output ATTACHES a file gets its success notice on
 * EVERY successful run — choosing attachments means the user wants every
 * file, so the limit never suppresses it and the per-workflow toggle is
 * irrelevant. Implemented as "counts as success notices on".
 */
async function successNoticeDecision(state: RunState): Promise<boolean | undefined> {
  if (state.status !== 'succeeded' || state.replay === true) return undefined
  const record = await loadWorkflowRecord(state.workflowId)
  if (record === undefined) return undefined
  const version = record.activeVersion
  if (version === undefined) return undefined // never approved here: keep the built-in flag
  if (hasAttachOutput(record.versions[version]?.doc)) return true // attachments: every success notifies
  const [prefs, count] = await Promise.all([
    loadNoticePrefs(),
    countSuccessForVersion(state.workflowId, version),
  ])
  if (prefs[state.workflowId]?.successNotices === true) return true // the user turned them on
  return count.successes <= SUCCESS_NOTICE_LIMIT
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
  params: { workflowName: string; recordedAt: string; noticeWanted?: boolean },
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
    // Task 6.1: `recordRunOutcome` overrides this for SUCCESSES — the
    // success-notice limit (first two per approved version, unless the
    // per-workflow toggle is on). Failure/sign-in/missed-run notices keep
    // the built-in flag (task 6.2: always on).
    noticeWanted: params.noticeWanted ?? (terminal && state.replay !== true),
    // The full per-step log (task 8.1). It carries NO page content — the
    // no-leak invariant is pinned by tests on both this entry and history.
    log: state.log,
  }
}

/**
 * Record one state: append the history record (the FULL RunState — the log
 * rides along) and enqueue the run-result entry. Returns the entry. For a
 * `succeeded` state the success-notice decision is computed first (task
 * 6.1 — the count and the per-workflow toggle), so the entry's
 * `noticeWanted` reflects the limit; every other state keeps the built-in
 * flag.
 *
 * add-email-file-attachments (task 3.2): on a TERMINAL record, bytes the
 * download hooks kept for this run become `attachment-upload` entries
 * enqueued IMMEDIATELY AFTER the run-result entry — the outbox delivers in
 * queue order, so the result (which the notice hangs off) always reaches
 * the backend first, then the file. WAITING records enqueue nothing (the
 * run may still resume — and the terminal record would re-enqueue); the
 * refs are consumed here, so the upload happens exactly once per run.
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
  const noticeWanted = await successNoticeDecision(state)
  const entry = buildRunResultEntry(state, { workflowName, recordedAt, ...(noticeWanted !== undefined ? { noticeWanted } : {}) })
  await enqueueOutboxEntry(entry)
  if (isTerminal(state.status)) {
    const refs = await loadStoredAttachments(state.runId)
    for (const ref of refs) {
      await enqueueOutboxEntry({
        kind: 'attachment-upload',
        id: newOutboxId(`${state.runId}:${ref.stepId}`, 'attachment', recordedAt),
        workflowClientId: state.workflowId,
        runId: state.runId,
        stepId: ref.stepId,
        filename: ref.filename,
        mime: ref.mime,
        sizeBytes: ref.sizeBytes,
        attempts: 0,
        createdAt: recordedAt,
      })
    }
    if (refs.length > 0) await removeStoredAttachments(state.runId) // consumed: the outbox entry is the once-token now
  }
  return entry
}
