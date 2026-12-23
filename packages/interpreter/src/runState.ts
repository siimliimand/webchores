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
 *   `skipped-duplicate`, `skipped-superseded`, `stopped-by-user` — final,
 *   reported to the backend.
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
  'skipped-superseded',
  'stopped-by-user',
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/** Terminal statuses: no event may move a run out of them. */
export const TERMINAL_RUN_STATUSES = [
  'succeeded',
  'failed-and-notified',
  'expired-missed',
  'skipped-duplicate',
  'skipped-superseded',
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
 * - `ask-human` → `skipped-superseded` covers a page-changed wait the repair
 *   restart replaced with a fresh run of the same occurrence (add-repair-flow).
 * - `queued` → `stopped-by-user` covers the user cancelling a held run.
 * - `queued` → `skipped-superseded` covers a missed occurrence that a newer one
 *   superseded (policy `latest`, design decision 6 of
 *   add-offline-aware-scheduling) — it is decided BEFORE it runs and therefore
 *   never reaches `running`.
 */
export const TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  queued: [
    'running',
    'skipped-duplicate',
    'skipped-superseded',
    'failed-and-notified',
    'expired-missed',
    'stopped-by-user',
  ],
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
  'ask-human': ['running', 'failed-and-notified', 'expired-missed', 'stopped-by-user', 'skipped-superseded'],
  succeeded: [],
  'failed-and-notified': [],
  'expired-missed': [],
  'skipped-duplicate': [],
  'skipped-superseded': [],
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

/**
 * Why a run is waiting; the machine records it alongside the status.
 *
 * add-repair-flow (task 1.2): `page-changed` joins the vocabulary — the run
 * did not fail-and-notify; it WAITS for a repair offer (the side panel's
 * repair flow works on the kept-open automation tab and the failure-time
 * snapshot). The failure itself rides `RunState.failure` with
 * `failure.pageChanged` naming the kind (not-found / ambiguous /
 * list-missing).
 */
export type WaitingReason = 'captcha' | 'sign-in' | 'question' | 'page-changed'

/**
 * One active `loop` iteration (tasks 3.6). The state model is a flat
 * step index, so the machine routes loop bodies with ONE frame — nested
 * loops are not supported in v1 (entering an inner loop replaces the
 * frame; the outer loop then continues flat, which the module docs note).
 * JSON-serialisable: the host persists it with the rest of the state.
 */
export interface LoopFrame {
  /** The `loop` step that owns this frame. */
  loopStepId: string
  /** Completed iterations. */
  iteration: number
  /** The body's step ids, in the order the loop executes them. */
  bodyIds: string[]
  /** Index into `bodyIds` of the NEXT body step to execute. */
  bodyPos: number
  /** For `over` loops: the materialised items; null for `while`/plain loops. */
  items: string[] | null
  /** For `over` loops: the variable name the array came from; null otherwise. */
  overVar: string | null
  /**
   * Result pages (`loop.pages`). `iteration` counts items on the CURRENT page.
   * The page number from 1 (absent = 1, as saved by an older version).
   */
  page?: number
  /** Items finished on the result pages before this one. */
  itemsBefore?: number
  /** Addresses of the result pages done, without `#…`, so no page is done twice. */
  visited?: string[]
  /** The pager was on an earlier result page; its disappearing is a changed page. */
  sawPager?: boolean
  /** Per optional read in the body: items where the value was there and where it was missing. */
  optionalReads?: Record<string, { present: number; missing: number }>
  /** The item being done now: what identifies it (hashed), and its link (device only). */
  currentId?: string
  currentLink?: string
  /** Attempts already made at this item after a short problem (0..3). */
  attempt?: number
  /** The item was given up for now: `redo` tries it again after a pause, `aside` sets it aside. Read by the loop step. */
  abort?: 'redo' | 'aside'
  /** Rows each collect step held when this item began: an unfinished item gives its rows back. */
  rowMarks?: Record<string, number>
  /** Length of `donePending` when this item began (absent = 0): an unfinished item gives its inner items back. */
  doneMark?: number
  /** This item is a set-aside one being tried once more at the end. */
  retryOf?: string
}

/** One value for a cell of a Google Sheet, handed to the host as soon as it was read (live rows). */
export interface PendingCell {
  /** The `collect` step whose Sheet it belongs to. */
  stepId: string
  /** Identity of the item whose row it is; '' outside a repeat (the host uses the run id). */
  itemKey: string
  column: string
  value: string
}

/** A planned pause (a repeat's pause between items or result pages). */
export interface PauseRecord {
  /** Which pause point this is, so a pause served once is not served again. */
  key: string
  /** ISO time the pause ends. */
  until: string
  /** The drawn length in seconds. */
  seconds: number
}

/** An item that could not be done now (add-builder-conditions-and-paging, group 9). */
export interface AsideItem {
  /** Hashed identity. */
  id: string
  /** Its link, when it had one (device only; the panel lists it). */
  link?: string
  /** Why, in words for the run log. */
  reason: string
  /** `transient`: a page problem; `aside`: something was not found or a check failed. */
  reasonKind: 'transient' | 'aside'
  attempts: number
  /** The result page it was on (for the way back after it). */
  pageUrl: string
  /** Tried once more at the end already. */
  retried?: true
}

/**
 * What a long repeat has done so far. It rides the run state, survives a
 * restart of the run and is taken over by a continued run. Only hashes of
 * the items are kept besides the links of the ones set aside.
 */
export interface ItemProgress {
  loopStepId: string
  /** Hashed identities of the items that are done, in the order they finished. */
  done: string[]
  aside: AsideItem[]
  /** Items that failed again at the end: left out. */
  leftOut: AsideItem[]
  /** Items passed over because they were done already (this run). */
  skipped: number
  /** Items finished or set aside, and those that failed, for the stop rules. */
  tried: number
  failed: number
  /** Failed items in a row. */
  failStreak: number
  /** Addresses of the result pages from the first to the one being done. */
  pageUrls: string[]
  /** The end-of-job pass over the set-aside items is running. */
  retrying?: boolean
  /** Inner repeats only: the identity (hashed) of the outer item this progress belongs to. */
  parentId?: string
  /** Do not go on before this moment (ISO): a pause between attempts. */
  retryAt?: string
  /** The pause is waiting for the computer to be online. */
  waitingOnline?: boolean
  lastFinishedAt?: string
}

/** One produced `output` record (task 3.6). Never carries file bytes. */
export interface RunOutput {
  stepId: string
  kind: 'local_file' | 'email_notice'
  /** The interpolated `path` (local_file). Naming is the extension saver's job (task group 7). */
  path?: string
  /** The interpolated `subject` (email_notice). */
  subject?: string
  createdAtIso: string
}

/**
 * One watched item (add-watch-workflows task 2.2) as the compare result and
 * the changes variable carry it: the row's whole text, plus its cells by
 * field name in table mode — the shape the notice's changed lines render
 * from (`changeCount`, up to 50 lines).
 */
export interface CompareItem {
  text: string
  fields?: Record<string, string>
}

/**
 * What the compare step contributes to the run state (design decision 2:
 * compute, don't write). The compare executor computes this against the
 * seen-items store and the host commits it — in ONE `chrome.storage.local`
 * write with the `succeeded` terminal record, never on a failed/stopped run.
 * Plain JSON: it rides the persisted state like everything else.
 */
export interface WatchCompareResult {
  /** The fingerprint this result was computed under (`compareFingerprint`). */
  fingerprint: string
  /**
   * True when this check started a NEW baseline: the store was empty or its
   * fingerprint differed (design decision 4). Nothing was reported
   * (`added`/`removed` empty); `keys`/`savedCopy` are the baseline.
   */
  baseline: boolean
  /** Items on the page the store had not seen (empty on a baseline). */
  added: CompareItem[]
  /** Saved-copy items missing from the page; classified only for `report: new_and_removed`. */
  removed: CompareItem[]
  /**
   * ALL current items' keys (SHA-256 hex): the store's intended content on
   * success. The host applies its size cap/eviction (design decision 3)
   * over exactly these.
   */
  keys: string[]
  /** The saved copy to store with the keys (design decision 1: text, device-only). */
  savedCopy: CompareItem[]
}

/**
 * The rows one `collect` step read, waiting on the run state (add-workflow-
 * memory design decision 5): the step only ADDS here; the host merges them
 * with the stored collection and commits only when the run ends `succeeded`.
 * Several turns of a loop, or several runs of the step, add up under the same
 * `stepId`. Plain JSON, like everything on the state. Never logged, never
 * sent: `recordRunOutcome` removes the rows before the state is saved.
 */
export interface CollectedRows {
  stepId: string
  /** The file, with its placeholders resolved (per_run files may name a value). */
  file: string
  mode: 'append' | 'per_run'
  separator: 'comma' | 'semicolon'
  /** Key columns; absent means every row is added. */
  key?: string[]
  /** Column names, in order. */
  columns: string[]
  /** One record per row, keyed by column name; a missing cell is ''. */
  rows: Record<string, string>[]
}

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
  /**
   * The executing step's type (navigate/type/click/assert/download/…).
   * Required: the machine always knows the step it is executing, and the
   * ingest wire contract (`stepLogEntrySchema.type`, min 1) carries it.
   */
  type: string
  status: 'passed' | 'failed' | 'warned' | 'skipped'
  /**
   * add-readiness-check (task 2.2, design decision 2): `nothing-found` is
   * set ONLY on the item step's `nothingFound: "succeed_empty"` pass — the
   * step found nothing, the run still ends `succeeded` ("Nothing to fetch
   * this time"), no file is saved and the idempotency key is NOT recorded.
   * add-repair-flow (task 1.2): `page-changed` is set on a step entry whose
   * failure was classified repairable (locator miss / ambiguity / missing
   * Watch list) — the run WAITS for repair. The backend wire schema accepts
   * any non-empty string (`routes/schemas.ts`); notice composers key the
   * "Nothing to fetch this time" wording off the nothing-found value.
   */
  outcome?: 'nothing-found' | 'page-changed'
  /** The locator that matched, for ranked-locator logging (task 3.4). */
  locatorMatched?: string
  /**
   * The matched element's computed role and accessible name — semantic
   * identity only, never page content (same privacy discipline as
   * locatorMatched); repair self-apply compares these (add-repair-flow
   * task 1.1). Set together, only when the adapter reported both.
   */
  matchedRole?: string
  matchedName?: string
  checkResults?: CheckResult[]
  /** Warnings such as a fallback locator matching (never page content). */
  warnings?: string[]
  /**
   * add-soak-evidence-report (task 1.1): the capture method that produced a
   * download step's file ('fetch' | 'blob-catch' | 'watch' — the adapter's
   * `DownloadMethod`). Set ONLY on a `download` step entry whose download
   * succeeded; the backend stores it on the step log row so the per-site
   * download-method table can count methods. Metadata only, never page
   * content.
   */
  captureMethod?: 'fetch' | 'blob-catch' | 'watch'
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
  /** The tab the run works in; absent means `main` (an older saved state goes on there). */
  activeTab?: string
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
  /**
   * The failure context. Set on `failed-and-notified` — and SINCE
   * add-repair-flow (task 1.2) also on a `page-changed` WAIT, where
   * `pageChanged` names the repairable kind (`not-found` / `ambiguous` /
   * `list-missing`) so the host and the side panel know what to offer.
   * Device-side only: the wire mapping (`buildRunResultEntry` /
   * `toRunResultWireEntry`) never serializes `failure`, so the field cannot
   * leak page semantics to the backend.
   */
  failure?: { code: string; stepId?: string; message: string; pageChanged?: 'not-found' | 'ambiguous' | 'list-missing' }
  /** Set only on waiting statuses. `message` carries the question or failure context (never page content). */
  waiting?: {
    reason: WaitingReason
    stepId: string
    sinceIso: string
    message?: string
    severalAsk?: true
    /**
     * add-soak-evidence-report (task 1.1, design decision 2): the origin of
     * the page the step waited on — scheme + host ONLY (`https://bank.example`),
     * never a path, query or content. The sign-in request is raised per site,
     * so the backend keeps the wait's site from this field; undefined when no
     * page could be read (the wait is stored without an origin).
     */
    origin?: string
  }
  /** Set only on `skipped-superseded`: the occurrence that superseded this one. */
  supersededBy?: OccurrenceRef
  /**
   * The active `loop` frame while the machine executes a loop body
   * (single slot — v1 has no nested loops). Undefined outside a loop.
   */
  loop?: LoopFrame
  /**
   * The frames of the repeats around the innermost one, outermost first
   * (add-nested-repeats-pauses-and-live-rows). `loop` is always the innermost
   * frame, so a run with one repeat looks as it always did; a saved state
   * without this field is a stack of one.
   */
  outerLoops?: LoopFrame[]
  /** Progress of the repeats inside another repeat; `progress` stays the outermost repeat's. */
  innerProgress?: ItemProgress[]
  /** A planned pause between items or result pages: the host waits until `until` before the next step. */
  pause?: PauseRecord
  /** Values read since the host last took them; the host moves them to its writing queue after each step. */
  cellsPending?: PendingCell[]
  /** Items opened so far by all repeats together (the run-wide limit). */
  itemsOpened?: number
  /** Does at most this many items of an `each` loop (the host sets it for a test run). */
  eachLimit?: number
  /** Output records produced by `output` steps so far (task 3.6). */
  outputs?: RunOutput[]
  /**
   * Consecutive executor-returned jumps (branch chains). A pure branch
   * cycle accumulates them; any real step execution resets the count.
   * Exceeding the budget ends the run instead of pinging-pong forever.
   */
  jumpCount?: number
  /** Retry bookkeeping for the CURRENT step: how many retries already ran. */
  stepRetry?: { stepId: string; attempt: number }
  /**
   * Set to `true` only when the run was finalized as `failed-and-notified`
   * FROM A STEP FAILURE — the step's own `onFail` and the workflow's
   * `onFailure.retry` exhausted (harden-run-correctness task 2.4) — and the
   * workflow declares `onFailure.then: "pause_and_notify"`. The interpreter
   * only SURFACES the flag: pausing the schedule until the user resumes it
   * is the HOST's move (resuming re-establishes `enabledAt`). `stop` (the
   * default) or no `onFailure.then` leaves the flag unset, and endings that
   * are not step failures — the watchdog deadline, refusals, interruptions
   * — never set it.
   */
  pauseSchedule?: boolean
  /**
   * add-readiness-check (task 2.2, design decision 2): set to `true` ONLY on
   * a `succeeded` run that ended through the item step's `nothingFound:
   * "succeed_empty"` answer — "Nothing to fetch this time": no file was
   * saved, and THE HOST MUST NOT RECORD THE IDEMPOTENCY KEY, so a later
   * on-demand run for the same item can still fetch it once it appears.
   * Every other ending (including every other success) leaves it unset; the
   * runner keys its key-recording guard off exactly this field. The
   * interpreter stays pure: resolving and recording the key remain the
   * host's business — this flag is only the signal.
   */
  nothingFound?: true
  /**
   * The compare step's result (add-watch-workflows design decision 2), set
   * when a compare step PASSED and kept until the run ends. The host
   * commits it to the seen-items store ONLY when the run finalizes
   * `succeeded` — in the same storage write as the terminal record — so a
   * failed, stopped or interrupted run leaves the store untouched and the
   * next check reports the same items again. `startRun` clears it.
   */
  watchCommit?: WatchCompareResult
  /**
   * Rows the run's `collect` steps read so far (add-workflow-memory), cleared
   * by `startRun` and by a restart like `watchCommit`. The host merges and
   * commits them only together with the `succeeded` record.
   */
  collectPending?: CollectedRows[]
  /**
   * Hashed identities of the items that loops with `skipKnown` finished. The
   * host adds them to the device's memory ONLY with the `succeeded` record, as
   * `watchCommit`. Never filled on a test run, trial or replay.
   */
  donePending?: string[]
  /**
   * The address a click step with `open: "address"` was loading when it paused
   * or failed: a resume or a retry of that step loads it again, since the list
   * it was read from is no longer on the page. Device-only.
   */
  openingAddress?: { stepId: string; url: string }
  /** The day this run started (`YYYY-MM-DD`, the computer's time zone); `{{run_date}}` in a row. */
  runDate?: string
  /** What a long repeat has done so far (items done, set aside, left out). */
  progress?: ItemProgress
  /**
   * Names of remembered inputs the USER set for this run (add-workflow-memory
   * design decision 2): such a value is used for the run but never moves the
   * stored value. Set by the host from the queue entry.
   */
  userSetInputs?: string[]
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
  userSetInputs?: string[]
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
    ...(params.userSetInputs !== undefined && params.userSetInputs.length > 0 ? { userSetInputs: params.userSetInputs } : {}),
  }
}
