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

import { isTerminal, type RunState, type WatchCompareResult } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  appendRunRecord,
  applyAutonomy,
  captureTestCasesFromRun,
  enqueueOutboxEntry,
  flushAutonomyFor,
  loadNoticePrefs,
  loadRatingForRun,
  loadRunFlag,
  loadStoredAttachments,
  loadWorkflowRecord,
  removeStoredAttachments,
  resetRepairFailures,
  type RunResultOutboxEntry,
} from '../lib/stores'
import { applyRunOutcomeToAutonomy } from './autonomy'
import { newOutboxId } from './ids'
import type { MemoryCommit } from './memoryStore'

export interface RecordOutcomeOptions {
  /** Injected clock's current instant. */
  now: Date
  /** The workflow's display name when the caller has the doc; loaded from the workflow store otherwise. */
  workflowName?: string
  /**
   * Overrides the built-in notice flag of a NON-success state (a success's
   * flag is the autonomy level's decision). The repair restart records its
   * superseded original with `false`: the restart reports the outcome.
   */
  noticeWanted?: boolean
  /**
   * The memory commit of a `succeeded` run (add-workflow-memory): the next
   * remembered values and merged collections, written in the SAME storage
   * write as this record. Ignored for any other state and for diagnostics.
   */
  memory?: MemoryCommit
}

/**
 * True when the document's email output attaches a file
 * (add-email-file-attachments): any `email_notice` output with an `attach`.
 * The document is trusted (ATTACH_INVALID already validated the reference).
 */
function hasAttachOutput(doc: WorkflowDocument | undefined): boolean {
  return doc?.steps.some((step) => step.type === 'output' && step.kind === 'email_notice' && step.attach !== undefined) ?? false
}

/**
 * True when the document's email output declares `includeChanges`
 * (add-watch-workflows design decision 7): only then do the changed lines
 * themselves travel with the run result — without it the notice carries the
 * count only, and no item text ever leaves the device.
 */
function hasIncludeChangesOutput(doc: WorkflowDocument | undefined): boolean {
  return doc?.steps.some((step) => step.type === 'output' && step.kind === 'email_notice' && step.includeChanges === true) ?? false
}

/** The device-side caps for `changeLines` — the backend 400s on overflow. */
const MAX_CHANGE_LINES = 50
const MAX_CHANGE_LINES_TOTAL_BYTES = 10 * 1024
/** Byte reserve for the eventual "and N more" marker line (5-digit headroom). */
const MARKER_RESERVE_BYTES = 16

/**
 * The changed items rendered into the notice's lines (design decision 7):
 * added items as their whole text, removed items prefixed "removed: " —
 * whitespace collapsed so one row is exactly one line. Capped at 50 lines
 * and 10 KB UTF-8 TOTAL; on overflow the device appends the "and N more"
 * truncation line (the backend rejects an overflow rather than truncate).
 */
export function watchChangeLines(commit: WatchCompareResult): string[] {
  const items: Array<{ text: string; removed: boolean }> = [
    ...commit.added.map((item) => ({ text: item.text, removed: false })),
    ...commit.removed.map((item) => ({ text: item.text, removed: true })),
  ]
  const rendered = items.map((item) => `${item.removed ? 'removed: ' : ''}${item.text.replace(/\s+/g, ' ').trim()}`).filter((line) => line !== '')
  const lines: string[] = []
  let bytes = 0
  let overflow = 0
  // Reserve one line slot AND the marker's bytes so the FINISHED array —
  // marker included — never exceeds either cap (the backend validates the
  // whole array, not the lines alone).
  for (const line of rendered) {
    const lineBytes = BufferText.byteLength(line)
    if (lines.length + 1 > MAX_CHANGE_LINES - 1 || bytes + lineBytes + MARKER_RESERVE_BYTES > MAX_CHANGE_LINES_TOTAL_BYTES) {
      overflow = rendered.length - lines.length
      break
    }
    lines.push(line)
    bytes += lineBytes
  }
  if (overflow > 0) lines.push(`and ${overflow} more`)
  return lines
}

/** Minimal UTF-8 byte length (TextEncoder where available, Buffer otherwise). */
const BufferText = {
  byteLength(text: string): number {
    return new TextEncoder().encode(text).length
  },
}

/**
 * The watch fields one succeeded run's outbox entry carries (task 3.2):
 * undefined when the run carries no compare result (a Fetch run, or a Watch
 * run that died before its compare — a broken page). On a commit:
 * `changeCount` always (0 on a baseline), `baselineSavedCount` ONLY on a
 * baseline, `changeLines` only under the doc's `includeChanges`.
 */
function watchEntryFields(state: RunState, doc: WorkflowDocument | undefined): { changeCount: number; baselineSavedCount?: number; changeLines?: string[] } | undefined {
  const commit = state.watchCommit
  if (state.status !== 'succeeded' || commit === undefined) return undefined
  if (isDiagnostic(state)) return undefined // replays/trials are diagnostic: no notice fields either
  const changed = commit.added.length + commit.removed.length
  return {
    changeCount: commit.added.length,
    ...(commit.baseline === true ? { baselineSavedCount: commit.savedCopy.length } : {}),
    // Lines only when the doc declares includeChanges AND something changed —
    // a baseline or no-change check carries no lines at all.
    ...(hasIncludeChangesOutput(doc) && changed > 0 ? { changeLines: watchChangeLines(commit) } : {}),
  }
}

/**
 * The success-notice decision for one recorded state (add-ratings-and-
 * autonomy task 2.1, design decision 8): the stopgap "first two successes
 * per approved version" counter is REMOVED — the workflow's autonomy LEVEL
 * decides. Undefined for every state whose notice flag keeps its built-in
 * meaning (failures, sign-in, missed runs, duplicates — all unaffected;
 * waiting; replays; readiness trials). For a `succeeded` run, in the
 * decision's contractual order:
 * 1. the per-workflow toggle ON → true (the user forced notices);
 * 2. an ATTACH output → true (choosing attachments means every file is
 *    wanted — the level is irrelevant);
 * 3. a WATCH check that FOUND CHANGES → true (add-watch-workflows design
 *    decision 8: the change alert is the whole point of watching — the
 *    default success-notice limit never suppresses it);
 * 4. level 0 or 2 → true (on trial / every run reviewed);
 * 5. level 3 → false (quiet — the run still lands in history). Baseline
 *    checks (baselineSavedCount present, changeCount 0) and no-change checks
 *    have no rule 3 hit and follow the limit like any fetch success.
 * The level is read through the autonomy store and FLUSHED first, so an
 * unrated success whose 24-hour grace elapsed counts before the decision
 * (the lazy 24-hour rule, design decision 4 — the flush writes only when a
 * pending candidate actually converted).
 */
async function successNoticeDecision(state: RunState, now: string): Promise<boolean | undefined> {
  // Trials (add-readiness-check task 3.3) are diagnostic like replays: they
  // keep the built-in (quiet) flag and never consult the level.
  if (state.status !== 'succeeded' || state.replay === true || state.trial !== undefined) return undefined
  const record = await loadWorkflowRecord(state.workflowId)
  if (record === undefined) return undefined
  const version = record.activeVersion
  if (version === undefined) return undefined // never approved here: keep the built-in flag
  const prefs = await loadNoticePrefs()
  if (prefs[state.workflowId]?.successNotices === true) return true // the user turned them on
  if (hasAttachOutput(record.versions[version]?.doc)) return true // attachments: every success notifies
  if ((state.watchCommit?.added.length ?? 0) > 0) return true // watch changes always notify (decision 8)
  const level = (await flushAutonomyFor(state.workflowId, now)).level
  return level !== 3 // levels 0 and 2 notify every success; level 3 is quiet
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
  params: { workflowName: string; recordedAt: string; noticeWanted?: boolean; watch?: { changeCount: number; baselineSavedCount?: number; changeLines?: string[] } },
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
    // Watch-result fields (add-watch-workflows task 3.2, additive): present
    // only on a succeeded run that carried a compare result — the count, the
    // baseline marker and (under includeChanges) the changed lines.
    ...(params.watch !== undefined
      ? {
          changeCount: params.watch.changeCount,
          ...(params.watch.baselineSavedCount !== undefined ? { baselineSavedCount: params.watch.baselineSavedCount } : {}),
          ...(params.watch.changeLines !== undefined ? { changeLines: params.watch.changeLines } : {}),
        }
      : {}),
    // add-soak-evidence-report (task 1.1): the waiting page's origin
    // (scheme + host only) rides waiting entries so the backend can keep the
    // wait's site. `state.waiting` exists only while the run is waiting, so
    // terminal entries never carry the field.
    ...(state.waiting?.origin !== undefined ? { waitingOrigin: state.waiting.origin } : {}),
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
    // not email the user like a fetched result. A TRIAL run (add-readiness-
    // check task 3.3) is the same kind of diagnostic — a readiness-evidence
    // fetch the user confirms in the panel — so it stays quiet too.
    // Task 2.1 of add-ratings-and-autonomy: `recordRunOutcome` overrides this
    // for SUCCESSES — the AUTONOMY LEVEL decides (levels 0/2 notify, level 3
    // is quiet, the toggle and attachments force true). Failure/sign-in/
    // missed-run notices keep the built-in flag (task 6.2: always on).
    noticeWanted: params.noticeWanted ?? (terminal && state.replay !== true && state.trial === undefined),
    // The full per-step log (task 8.1). It carries NO page content — the
    // no-leak invariant is pinned by tests on both this entry and history.
    log: state.log,
  }
}

/**
 * Record one state: append the history record (the FULL RunState — the log
 * rides along) and enqueue the run-result entry. Returns the entry. For a
 * `succeeded` state the success-notice decision is computed first (task 2.1
 * of add-ratings-and-autonomy — the level, the toggle and the attach rule),
 * so the entry's `noticeWanted` reflects the level; every other state keeps
 * the built-in flag.
 *
 * add-ratings-and-autonomy (tasks 1.3 + 3.2): this is the LEVEL ENGINE's
 * and failed-run capture's CHOKE POINT. After the history append, terminal
 * outcomes and an `ask-human` pause feed the pure engine
 * (`applyRunOutcomeToAutonomy`: failure/ask-human demote one rung, a clean
 * success parks as a pending 24-hour candidate); a terminal
 * `failed-and-notified` run is captured as a test case (design decision 5).
 * REPLAY runs are skipped ENTIRELY — they never count, never demote and
 * never capture (design decision 6) — and readiness TRIALS are skipped the
 * same way (the same kind of diagnostic). Neither feed can fail the
 * recording itself: they are wrapped, logged, never thrown.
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
  const record = await loadWorkflowRecord(state.workflowId)
  const workflowName = opts.workflowName ?? record?.name ?? state.workflowId
  // add-watch-workflows (design decision 2): a succeeded run's compare
  // commit lands in the SAME storage write as this terminal record —
  // `appendRunRecord` merges it into the seen-items store under one
  // `setMany`. A failed/stopped/crashed run never reaches this call with a
  // commit to apply, so the store stays untouched and the items re-report.
  // A replay or trial is diagnostic: its compare result must not consume the
  // workflow's seen items, so diagnostics pass no commit.
  const watchCommit = state.status === 'succeeded' && state.watchCommit !== undefined && !isDiagnostic(state)
    ? { workflowId: state.workflowId, commit: state.watchCommit, at: recordedAt }
    : undefined
  // The items a loop with `skipKnown` finished are remembered the same way:
  // only with a succeeded record, never by a diagnostic or a test run.
  const doneCommit = state.status === 'succeeded' && (state.donePending?.length ?? 0) > 0 && !isDiagnostic(state) && state.eachLimit === undefined
    ? { workflowId: state.workflowId, ids: state.donePending as string[] }
    : undefined
  // Task 3.2: the outbox entry's watch fields (count, baseline marker,
  // changed lines under includeChanges). RunState does not carry the version
  // it executed (the same honest gap `captureTestCasesFromRun` documents) —
  // best effort: the record's active version.
  const doc =
    state.watchCommit !== undefined
      ? (record?.activeVersion !== undefined ? record.versions[record.activeVersion]?.doc : undefined)
      : undefined
  const watchFields = watchEntryFields(state, doc)
  // add-workflow-memory (design decision 5): collected rows are device-only
  // memory, never history. The record, the log and the outbox see the state
  // without them; the counts live in the step log.
  const reported = withoutCollectedRows(state, record)
  await appendRunRecord(
    {
      runId: state.runId,
      workflowId: state.workflowId,
      occurrenceId: state.occurrence?.id,
      state: reported,
      recordedAt,
    },
    watchCommit,
    opts.memory !== undefined && state.status === 'succeeded' && !isDiagnostic(state) ? opts.memory : undefined,
    doneCommit,
  )
  if (isDiagnostic(state)) {
    // Replays and trials never count, never demote, never capture
    // (design decision 6): the engine and the case store see nothing — and
    // a diagnostic success is not a CLEAN run either, so the chronic
    // repair-failure counter is not reset by one (add-repair-flow task 3.4).
  } else {
    await feedAutonomyEngine(state, recordedAt)
    if (state.status === 'failed-and-notified') await captureFailedRunCase(state, opts.now)
    if (state.status === 'succeeded') {
      // add-repair-flow (task 3.4): a CLEAN run resets the chronic
      // repair-failure counter (a repair that holds breaks the streak).
      // Guarded: a reset failure never disturbs the outcome record.
      try {
        await resetRepairFailures(state.workflowId)
      } catch (error) {
        console.error('[bwa] the repair-failure reset failed', error)
      }
    }
  }
  const noticeWanted = opts.noticeWanted ?? (await successNoticeDecision(state, recordedAt))
  const entry = buildRunResultEntry(reported, {
    workflowName,
    recordedAt,
    ...(noticeWanted !== undefined ? { noticeWanted } : {}),
    ...(watchFields !== undefined ? { watch: watchFields } : {}),
  })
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

/**
 * The state minus the rows its `collect` steps read (they stay on the device,
 * in memory only): the pending rows themselves, and the variable a collect
 * step reads its rows from, whose value is the text of those same rows. A
 * variable used only for a `collect` source is not kept in history or the
 * outbox; every other variable is untouched. `donePending` and
 * `openingAddress` are left out too.
 */
function withoutCollectedRows(state: RunState, record: { versions: Record<number, { doc: WorkflowDocument }> } | undefined): RunState {
  // Every stored version is read: the run's own version is not on the state.
  const sources = Object.values(record?.versions ?? {}).flatMap((entry) =>
    entry.doc.steps.flatMap((step) => (step.type === 'collect' && step.source !== undefined ? [step.source] : [])),
  )
  if (state.collectPending === undefined && state.donePending === undefined && state.openingAddress === undefined && sources.length === 0) return state
  const rest: RunState = { ...state }
  delete rest.collectPending
  // The items to remember and an address being opened are device bookkeeping, not history.
  delete rest.donePending
  delete rest.openingAddress
  if (sources.length > 0) {
    rest.vars = Object.fromEntries(Object.entries(state.vars).filter(([name]) => !sources.includes(name)))
  }
  return rest
}

/** A REPLAY or readiness-TRIAL run — diagnostic, invisible to the level engine and the case store. */
function isDiagnostic(state: RunState): boolean {
  return state.replay === true || state.trial !== undefined
}

/**
 * The level engine's store-side feed (task 1.3): load the state, apply the
 * pure outcome step (the facts that make a success UNCLEAN — a flag or a
 * needs-fix/wrong verdict already on record — ride along so a late-recorded
 * outcome cannot double-count a run whose rating or flag already demoted),
 * save + record the event. Terminal outcomes AND an `ask-human` pause feed
 * the ladder (a pause is not clean, design decision 3); every other state
 * (waits that are not ask-human, duplicates, expiries, user stops) neither
 * counts nor demotes, so it never reaches the engine at all.
 */
async function feedAutonomyEngine(state: RunState, recordedAt: string): Promise<void> {
  if (!isTerminal(state.status) && state.status !== 'ask-human') return
  try {
    const [flag, rating] = await Promise.all([loadRunFlag(state.runId), loadRatingForRun(state.workflowId, state.runId)])
    await applyAutonomy(
      state.workflowId,
      (current) =>
        applyRunOutcomeToAutonomy(
          current,
          {
            runId: state.runId,
            status: state.status,
            ...(flag !== undefined ? { flagged: true } : {}),
            ...(rating !== undefined ? { verdict: rating.verdict } : {}),
          },
          recordedAt,
        ),
      recordedAt,
    )
  } catch (error) {
    console.error('[bwa] autonomy engine feed failed', error)
  }
}

/**
 * Every failed run becomes a test case (task 3.2, design decision 5): the
 * case expects a future version to SUCCEED on the same inputs and due time.
 * The problem text quotes the run's own failure report; the rated-run
 * capture path (the rating sheet, task 3.1) adds the mustNotReproduce
 * expectations on top — this hook is only the automatic failed-run half.
 */
async function captureFailedRunCase(state: RunState, now: Date): Promise<void> {
  try {
    await captureTestCasesFromRun(state, {
      origin: 'failed-run',
      problem: `Run ${state.runId} failed: ${state.failure?.message ?? state.failure?.code ?? 'the run ended failed-and-notified'}`,
      now,
    })
  } catch (error) {
    console.error('[bwa] failed-run test-case capture failed', error)
  }
}
