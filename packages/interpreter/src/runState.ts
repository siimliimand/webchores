/**
 * The run state model (design.md decision 7).
 *
 * One status vocabulary for queue, engine, side panel, backend ingest and the
 * run history. Everything here is plain JSON: the host persists a RunState in
 * `chrome.storage.local` after every step boundary and reloads it on the next
 * event — this module never stores anything itself.
 *
 * Statuses:
 * - internal `queued`, `running` — owned by the run-queue host.
 * - waiting `sign-in-requested`, `ask-human` — see below.
 * - terminal `succeeded`, `failed-and-notified`, `expired-missed`,
 *   `skipped-duplicate`, `stopped-by-user` — final, reported to the backend.
 *
 * WAITING RUNS ARE NOT THE ACTIVE RUN. A run in `sign-in-requested` or
 * `ask-human` has released the device slot: the queue host may start other
 * queued runs while it waits, and the waiting run resumes only when no other
 * run is active (delta requirement "Waiting runs do not block the queue").
 * This module only encodes the states and their legal transitions; enforcing
 * the single-slot rule is the queue host's job, not the model's.
 */

/** Every status a run can carry, in one vocabulary. */
export const RUN_STATUSES = [
  // internal — the run-queue host owns these
  'queued',
  'running',
  // waiting — the run released the device slot
  'sign-in-requested',
  'ask-human',
  // terminal — final, reported
  'succeeded',
  'failed-and-notified',
  'expired-missed',
  'skipped-duplicate',
  'stopped-by-user',
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/** Terminal statuses: no event may move a run out of them. */
export const TERMINAL_RUN_STATUSES = [
  'succeeded',
  'failed-and-notified',
  'expired-missed',
  'skipped-duplicate',
  'stopped-by-user',
] as const
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number]

/** Waiting statuses: the run holds its tab but has released the device slot. */
export const WAITING_RUN_STATUSES = ['sign-in-requested', 'ask-human'] as const
export type WaitingRunStatus = (typeof WAITING_RUN_STATUSES)[number]

/**
 * Legal status transitions. Everything not listed here is rejected by
 * `canTransition` — notably terminal → anything (e.g. `succeeded` → `running`)
 * and the direct jump `queued` → `succeeded` (a queued run must actually run).
 *
 * Highlights:
 * - `running` → `running` is legal on purpose: a step boundary keeps the run
 *   running while the state (step index, vars, log) moves forward.
 * - waiting → `expired-missed` covers a sign-in request whose late-run window
 *   ends while the run still waits.
 * - waiting → `failed-and-notified` covers a watchdog deadline firing during a
 *   wait, or the sign-in flow giving up with a report.
 * - `queued` → `stopped-by-user` covers the user cancelling a held run.
 */
export const TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  queued: ['running', 'skipped-duplicate', 'failed-and-notified', 'expired-missed', 'stopped-by-user'],
  running: [
    'running',
    'succeeded',
    'failed-and-notified',
    'expired-missed',
    'stopped-by-user',
    'sign-in-requested',
    'ask-human',
  ],
  'sign-in-requested': ['running', 'failed-and-notified', 'expired-missed', 'stopped-by-user'],
  'ask-human': ['running', 'failed-and-notified', 'expired-missed', 'stopped-by-user'],
  succeeded: [],
  'failed-and-notified': [],
  'expired-missed': [],
  'skipped-duplicate': [],
  'stopped-by-user': [],
}

/** True when the transition `from` → `to` is legal. */
export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return TRANSITIONS[from].includes(to)
}

export function isTerminal(status: RunStatus): status is TerminalRunStatus {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)
}

export function isWaiting(status: RunStatus): status is WaitingRunStatus {
  return (WAITING_RUN_STATUSES as readonly string[]).includes(status)
}

/** Why a run is waiting; the machine records it alongside the status. */
export type WaitingReason = 'captcha' | 'sign-in' | 'question'

/** One check of a step's expected result, as recorded in the run log (task 8.1). */
export interface CheckResult {
  /** Which declared check: `textVisible`, `fieldEquals` or `elementPresent`. */
  check: string
  passed: boolean
  /** The expected value from the workflow document (never page content). */
  expected?: string
}

/** One executed step in the run log (task 8.1). No page content, ever. */
export interface StepLogEntry {
  stepId: string
  status: 'passed' | 'failed' | 'warned' | 'skipped'
  /** The locator that matched, for ranked-locator logging (task 3.4). */
  locatorMatched?: string
  checkResults?: CheckResult[]
  /** Warnings such as a fallback locator matching (never page content). */
  warnings?: string[]
  startedAt: string
  endedAt: string
}

/** The scheduled occurrence this run belongs to; null for on-demand runs. */
export interface OccurrenceRef {
  id: string
  dueTimeIso: string
}

/**
 * The full, resumable run state — everything the host needs to persist after
 * every step and to reload on the next event. JSON-serialisable by
 * construction; a test pins that guarantee.
 */
export interface RunState {
  runId: string
  workflowId: string
  occurrence: OccurrenceRef | null
  trigger: 'scheduled' | 'on-demand'
  status: RunStatus
  /** Index of the NEXT step to execute; re-running it is safe (v1 is read-only). */
  stepIndex: number
  /** Variables set by `transform` steps so far. */
  vars: Record<string, string>
  resolvedInputs: Record<string, string>
  /** Restarts after `tab-gone` / `chrome-restart` interruptions; budget is 2. */
  restartCount: number
  /**
   * The occurrence's due time this run belongs to ("workflow id plus scheduled
   * due time" identity, design decision 7). Opaque to the engine; the host
   * sets it at queue time and the backend matches results against it.
   */
  startedAtDueRef: string
  log: StepLogEntry[]
  /** Set only on `failed-and-notified`. */
  failure?: { code: string; stepId?: string; message: string }
  /** Set only on waiting statuses. */
  waiting?: { reason: WaitingReason; stepId: string; sinceIso: string }
}

export interface CreateRunStateParams {
  runId: string
  workflowId: string
  trigger: 'scheduled' | 'on-demand'
  startedAtDueRef: string
  /** Required for scheduled runs; null/omitted for on-demand runs. */
  occurrence?: OccurrenceRef | null
  resolvedInputs?: Record<string, string>
  vars?: Record<string, string>
}

/** A fresh run in the queue, ready for `startRun`. */
export function createRunState(params: CreateRunStateParams): RunState {
  return {
    runId: params.runId,
    workflowId: params.workflowId,
    occurrence: params.occurrence ?? null,
    trigger: params.trigger,
    status: 'queued',
    stepIndex: 0,
    vars: params.vars ?? {},
    resolvedInputs: params.resolvedInputs ?? {},
    restartCount: 0,
    startedAtDueRef: params.startedAtDueRef,
    log: [],
  }
}
