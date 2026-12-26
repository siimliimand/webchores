/**
 * The resumable, event-driven state machine (task 3.2).
 *
 * Purity rules:
 * - No `chrome.*`, no DOM, no timers. The HOST arms a watchdog alarm
 *   (`chrome.alarms`, design.md decision 6) per step and delivers a `deadline`
 *   event when it fires; the engine only reacts. The HOST persists the state
 *   after every returned state; the machine never stores.
 * - Time is injected: every entry point takes `now()` from the host. Cron,
 *   time zones and DST live in `@bwa/workflow-schema` (occurrence math,
 *   task 2.4) — nothing here computes due times.
 * - Every entry point takes the current `RunState` and returns a NEW one.
 *   Concurrent calls are the host's bug to avoid (last write wins); the
 *   machine itself holds no mutable state.
 *
 * Driving pattern (one step executed per entry-point call, to completion):
 * - `startRun` — prechecks, then executes step 0.
 * - `advance` with `step-completed` — executes the step at `stepIndex`.
 * - `advance` with `resume` — a waiting run (or a run continued after a
 *   worker restart) re-executes the step at `stepIndex`. Re-running is safe
 *   because v1 runs are read-only: if the worker died after a step completed
 *   but before the host saved, that step simply runs again.
 * - `advance` with `interrupted` — `tab-gone` / `chrome-restart` restart from
 *   step 0 with `restartCount++` (bookkeeping only; the host reopens its
 *   windows and then drives with `resume`). The third interruption ends the
 *   run (`RESTART_BUDGET_EXHAUSTED`, at most two restarts — task 3.10).
 *   `worker-restart` continues from the saved step; the host checks tab
 *   liveness and passes `resume` when the tab survived.
 * - `advance` with `deadline` — the watchdog won: `failed-and-notified`
 *   naming the step (`STEP_DEADLINE`). On an already-terminal state every
 *   event is a no-op, so a racing alarm cannot corrupt a finished run.
 * - `advance` with `stop-request` — the kill switch: `stopped-by-user`.
 *
 * When a step fails, the machine first considers the workflow's retry
 * policy (task 3.7): a read-only step (non-acting types, or acting types
 * with `effect: "read"`) failing with a retryable kind (locator miss,
 * expect mismatch — the in-page wait timeout included) re-runs within the
 * same run, once per policy retry, each attempt logging its own entry.
 * Once retries are spent, the step's `onFail` hook applies:
 * `request_sign_in` → `sign-in-requested` ONLY when a sign-in signal is
 * present (task 6.1: a sign-in form, or the tab having left the workflow's
 * sites); without a signal the run ends `failed-and-notified` with
 * `BROKEN_PAGE`. `ask_human` → `ask-human` (both waiting; the queue ignores
 * waiting runs), `stop`/absent → `failed-and-notified` naming the step and
 * the failed check. On THAT finalization the workflow's failure policy
 * applies (task 2.4): `onFailure.then: "pause_and_notify"` sets
 * `pauseSchedule` on the run state for the host to pause the schedule
 * (`stop`/absent leave it unset; watchdog, refusals and interruptions are
 * not step failures and never set it).
 *
 * add-watch-workflows (design decision 5, as reshaped by add-repair-flow
 * task 1.2) carves ONE exception: a BROKEN PAGE in a watch workflow — the
 * compare's source extract loses its container, or the watched list is empty
 * without `allowEmpty` (the compare re-reads the list and enforces the same
 * gate) — no longer ends the run: like every page-changed failure it WAITS
 * for repair (`ask-human`, reason `page-changed`), with no retry and no
 * `onFail` detour, and `pauseSchedule: true` whatever the failure policy
 * says (the baseline requires "pause for repair" — the host pauses through
 * the same path the old FAIL used). The compare's own result rides the run
 * state (`watchCommit`) and the HOST commits it to the seen-items store only
 * when the run ends `succeeded` — a failed, stopped or interrupted run leaves
 * the store untouched (design decision 2).
 *
 * add-repair-flow (task 1.2): PAGE-CHANGED failures wait for repair instead
 * of failing-and-notifying. The classification lives on the failed
 * `StepOutcome` (`pageChanged: 'not-found' | 'ambiguous' | 'list-missing'`,
 * set at the outcome-production sites: resolveTarget for locator misses and
 * ambiguities, `brokenPageOutcome` for a Watch list) and the failure
 * pipeline — AFTER the retry policy is spent, and after the item step's
 * standing answers had their interception chance — turns a classified
 * outcome into `waitForUser(state, 'page-changed', …)`. The wait precedes
 * the `onFail`/`onFailure.then` policies (a repair offer replaces the
 * failure notice), carries the failure context on `state.failure`
 * (`failure.pageChanged` names the kind; device-side only), and forces
 * `pauseSchedule` for `list-missing`. Everything else — expect mismatches,
 * the sign-in probe's BROKEN_PAGE report (NO marker), file-type checks,
 * server errors, refusals — stays unclassified and fails exactly as before.
 * EXCEPTION (regression-1 fix): DIAGNOSTIC runs (`opts.diagnostic` — the
 * extension's replays, self-tests and trials deliberately run a broken
 * version to produce a failing verdict) never wait; their classified
 * failures take the old failed-and-notified path.
 *
 * Target uniqueness (tasks 2.1–2.3, design decisions 1–3): a locator that
 * matches several visible elements ends uniqueness-bound steps with
 * `AMBIGUOUS_MATCH` naming the locator and the count — no fall-through to
 * later locators; a `within` scope must resolve to exactly one container
 * before the target's locators try inside it.
 *
 * Standing answers (add-readiness-check tasks 2.1–2.3, design decisions
 * 1–3): the workflow-level `cases` declaration names ONE item step
 * (`cases.item`, a download/extract/click step). When THAT step — or its
 * `within` scope — finds nothing, the declared `nothingFound` replaces the
 * baseline miss (`succeed_empty` → the run ends `succeeded` with the step
 * logged `outcome: 'nothing-found'`, the pinned "Nothing to fetch this
 * time" note, no file and `nothingFound: true` on the state so the host
 * records NO idempotency key; `ask` → an ask-human pause until the item
 * appears); when it matches several elements, `several` replaces the
 * ambiguity failure (`ask` → an ask-human pause naming the count whose
 * resume continues ON THE ELEMENT THE USER ACTIVATED via the adapter's
 * dispatch). `stop` — and steps that are not the item step — keep the
 * baseline failure results exactly as they were.
 *
 * Control flow (tasks 3.5/3.6): the flat machine knows ONE next step
 * (`stepIndex`). `branch` jumps via a `{kind:'jump'}` outcome the advance
 * loop resolves to the target's index; `loop` routes its body with the
 * `loop` frame on the run state (body ids + positions), re-entering the
 * loop step at every iteration boundary — the machine routes, executors
 * never recurse. A pure branch cycle (jumps with no step in between)
 * trips the `BRANCH_CYCLE` budget instead of pinging forever.
 */

import {
  ACTING_STEP_TYPES,
  defaultTimeoutMs,
  evaluateComparison,
  compareFingerprint,
  interpolate,
  isTableSource,
  MAIN_TAB,
  parseItemLocator,
  PlaceholderResolutionError,
  stepAfterPath,
  resolveCollectSource,
  resolveCompareSource,
  validateWorkflow,
  type BranchOp,
  type Comparison,
  type Expectations,
  type NothingFoundAction,
  type SeveralAction,
  type TransformFn,
  type WorkflowDocument,
  type WorkflowStep,
} from '@bwa/workflow-schema'
import { assertWithinSites, checkUrlAllowed } from './boundary'
import { bytesMatchMime, mimeMatchesDeclared } from './downloadChecks'
import { prechecks } from './precheck'
import { runTransform } from './transforms'
import { ITEM_RETRY_PAUSES_MS, classifyItemFailure, emptyProgress, hashIdentity, identitiesOf, rowMarksOf, tooManyFailures, trimRows } from './items'
import { cellsFor } from './cells'
import { CONTINUE_WITHIN_MS, MAX_ITEMS_OPENED, decidePause, limitStartsAt, enclosingOf, progressOf, withProgressOf, withoutProgressOf } from './nesting'
import { type AsideItem, type CollectedRows, type CompareItem, type ItemProgress, type LoopFrame, type PauseRecord, type RunOutput, type WatchCompareResult, canTransition, isTerminal, isWaiting, type CheckResult, type RunState, type WaitingReason } from './runState'
import type { ItemScope } from './locators'
import type { DownloadArmOptions, DownloadMethod, NextPageSpec, PageAdapter, PageCaptureKind, PageSession, PlainEvent, ReadResult, RowColumn, ScopedTarget, SignInSignal } from './adapter'
import { PaymentButtonError } from './adapter'

/** Events the host delivers; each one steps the machine forward. */
export type MachineEvent =
  | { type: 'step-completed' }
  | { type: 'deadline'; stepId: string }
  | { type: 'interrupted'; reason: 'worker-restart' | 'tab-gone' | 'chrome-restart' }
  | { type: 'resume' }
  | { type: 'stop-request' }
  /** A tab of the run was closed that no later step needs: only noted in the log (decision 8). */
  | { type: 'tab-closed'; name: string }

/** Named failure codes the machine itself produces. */
export const FAILURE_CODES = {
  /** A tab of the run is gone or was never opened. */
  TAB_LOST: 'TAB_LOST',
  /** The host's watchdog fired before the step completed (design decision 6). */
  STEP_DEADLINE: 'STEP_DEADLINE',
  /** An unfinished job was left for more than 7 days (not counting planned pauses). */
  CONTINUE_EXPIRED: 'CONTINUE_EXPIRED',
  /** Three interruptions; the restart budget of two is spent (task 3.10). */
  RESTART_BUDGET_EXHAUSTED: 'RESTART_BUDGET_EXHAUSTED',
  /** The step's expected result did not hold in time. */
  EXPECT_MISMATCH: 'EXPECT_MISMATCH',
  /** The resolved or landed URL is outside the declared sites (task 3.9). */
  OFF_SITE: 'OFF_SITE',
  /** A bundled transform function failed. */
  TRANSFORM_FAILED: 'TRANSFORM_FAILED',
  /** No executor is registered for the step type (registry gap). */
  EXECUTOR_MISSING: 'EXECUTOR_MISSING',
  /** The adapter breaks the port contract (trusted input, no observers). */
  ADAPTER_REJECTED: 'ADAPTER_REJECTED',
  /** None of a target's locators matched anything on the page (task 3.4). */
  LOCATOR_MISS: 'LOCATOR_MISS',
  /**
   * A locator (or a `within` scope) matched MORE THAN ONE visible element
   * (task 2.1): the step ends naming the locator string and the count —
   * it never falls through to later locators nor guesses among the
   * candidates (design decision 1). Not retryable: the ambiguity is
   * structural (the document needs a `within` scope), not a page timing
   * problem.
   */
  AMBIGUOUS_MATCH: 'AMBIGUOUS_MATCH',
  /**
   * The expected page was missing AND the page showed no sign-in signal
   * (task 6.1): a broken-page report ends the run instead of a sign-in
   * request for a site that is merely down.
   */
  BROKEN_PAGE: 'BROKEN_PAGE',
  /** A `loop` step wanted another iteration beyond its `maxIterations` cap (task 3.6). */
  ITERATION_CAP: 'ITERATION_CAP',
  /** Branch jumps ping-ponged with no step executing in between (cycle guard). */
  BRANCH_CYCLE: 'BRANCH_CYCLE',
  /** Anything else a step executor or the document produced. */
  STEP_FAILED: 'STEP_FAILED',
  /**
   * The adapter exposes no download hooks (`adapter.downloads === null`) —
   * the optional `downloads` permission is absent or the adapter cannot
   * capture. The message NAMES the permission (task 7, decision 8: a
   * scheduled run without the grant fails with a named reason).
   */
  DOWNLOADS_UNAVAILABLE: 'DOWNLOADS_UNAVAILABLE',
  /**
   * The adapter exposes no seen-items store (`adapter.seenItems === null`,
   * add-watch-workflows task 2.1) — a watch workflow cannot compare without
   * its device store, so the compare step fails naming the missing port
   * (the same named-refusal shape as DOWNLOADS_UNAVAILABLE).
   */
  SEEN_ITEMS_UNAVAILABLE: 'SEEN_ITEMS_UNAVAILABLE',
  /**
   * A `collect` step found its list but it has no rows, and `onEmpty` is
   * `stop` (add-workflow-memory design decision 9): the data has ended. The
   * run fails and the schedule pauses (`pauseSchedule`), so the user hears
   * about it through the usual failure notice.
   */
  NO_MORE_ROWS: 'NO_MORE_ROWS',
  /**
   * Too many items of a long repeat failed (five in a row, or over a tenth
   * of at least fifty): the job stops as failed and keeps its progress.
   */
  ITEMS_FAILING: 'ITEMS_FAILING',
  /**
   * The step would press a clear payment button (add-ai-judged-steps design
   * decision 4): it was not pressed. Ends the run at once, also inside a
   * repeat: no retry, no repair, no question. Nothing about it is a changed page.
   */
  PAYMENT_BUTTON: 'PAYMENT_BUTTON',
} as const

/**
 * add-readiness-check (task 2.2, design decision 2): the PINNED note the item
 * step logs on a `nothingFound: "succeed_empty"` ending — the exact wording
 * the run notice reads ("Nothing to fetch this time"). Exported so the
 * notice composers (backend email worker, side panel) cannot drift from the
 * engine; it rides the step log entry's `warnings` (stored verbatim by the
 * ingest) next to the typed `outcome: 'nothing-found'`.
 */
export const NOTHING_FOUND_NOTE = 'Nothing to fetch this time'

// ---------------------------------------------------------------------------
// Step executor registry
// ---------------------------------------------------------------------------

/**
 * Diagnostic records an executor contributes to the step log entry (task
 * 8.1's shape). Never page content: expected values and check names only.
 */
export interface StepLogger {
  check(result: CheckResult): void
  warn(message: string): void
  note(message: string): void
  /**
   * Record which locator matched (ranked-locator logging, task 3.4).
   * add-repair-flow (task 1.1): the adapter MAY also hand over the matched
   * element's computed role and accessible name (semantic identity only,
   * never page content) — the run log records both so the repair flow's
   * self-apply can compare them. Additive second parameter: existing
   * callers passing only the locator keep compiling. Regression-2 fix: the
   * two fields are independent — a matched row carries its role but no
   * accessible name (the name would be the whole row text: page content),
   * so either half may arrive alone.
   */
  matchedLocator(locator: string, matched?: { role?: string; name?: string }): void
}

/**
 * What an executor reports. The machine merges the logger's records into the
 * log entry regardless of the outcome kind, so failed checks are reported.
 *
 * `jump` is the control-flow directive for `branch` (tasks 3.5/3.6): the
 * advance loop resolves `stepId` to a flat index and moves there — the
 * machine routes, executors never recurse. `loop` installs or redirects the
 * loop frame (`LoopFrame` = install, `null` = clear, undefined = the machine
 * redirects within the active body, or exits when the target lies outside).
 */
export type StepOutcome =
  | {
      kind: 'passed'
      setVars?: Record<string, string>
      /** An `output` record to append to the run state (task 3.6). */
      output?: RunOutput
      /**
       * add-soak-evidence-report (task 1.1): the capture method that produced
       * the download step's file — mapped onto the step log entry's
       * `captureMethod` so the method reaches the backend's step_logs. Set
       * only by the download executor on a successful download.
       */
      downloadMethod?: DownloadMethod
      /**
       * The compare step's result (add-watch-workflows design decision 2):
       * merged onto the run state's `watchCommit` — the host commits it to
       * the seen-items store only when the run finalizes `succeeded`.
       */
      watchCommit?: WatchCompareResult
      /**
       * The rows a `collect` step read (add-workflow-memory): ADDED to the
       * run state's `collectPending`; the host merges and commits them only
       * when the run ends `succeeded`.
       */
      collect?: CollectedRows
      /**
       * An optional `extract` read its value (`missing: false`) or found it
       * missing: counted in the repeat's frame, so a field that is missing on
       * every item is found out as a changed page.
       */
      optionalRead?: { stepId: string; missing: boolean }
      /** The progress of a long repeat, as the loop step leaves it. */
      progress?: ItemProgress
      /** The tab the run works in from here on (a `tab` step). */
      activeTab?: string
    }
  | {
      kind: 'pause'
      reason: WaitingReason
      message: string
      /** Recorded on `waiting` for the side panel. */
      waitingMessage?: string
      /** The item address being opened: the resumed step loads it again. */
      opening?: string
      /**
       * add-readiness-check (task 2.3): this pause is the item step's
       * `several: "ask"` standing answer — recorded as `waiting.severalAsk`
       * so the resume re-runs the step in continue-on-the-user's-element
       * mode instead of refusing the ambiguity again.
       */
      severalAsk?: true
    }
  | {
      kind: 'failed'
      code: string
      message: string
      /**
       * add-watch-workflows (design decision 5): the watched page is BROKEN —
       * the compare step's container is gone, or the list is empty without
       * `allowEmpty`. The machine ends the run HERE: no retry, no `onFail`
       * detour, and `pauseSchedule: true` whatever the workflow's failure
       * policy says (the baseline requires "pause for repair").
       */
      brokenPage?: true
      /**
       * add-repair-flow (task 1.2): the failure is REPAIRABLE because the
       * page changed — `not-found` (no locator / scope container found),
       * `ambiguous` (several candidates), `list-missing` (a Watch list's
       * container gone or empty without allowEmpty; always with
       * `brokenPage: true`). The failure pipeline turns a classified
       * outcome into an `ask-human` wait with reason `page-changed`
       * instead of ending the run. Everything else (expect mismatches, the
       * sign-in probe's BROKEN_PAGE — which carries NO marker — file
       * checks, refusals) stays unclassified and fails exactly as before.
       * Classification lives at the outcome-production sites (resolveTarget,
       * `brokenPageOutcome`, the compare executor) — one place per producer,
       * so the failure pipeline only reads the marker.
       */
      pageChanged?: 'not-found' | 'ambiguous' | 'list-missing'
      /**
       * add-workflow-memory: the run ends HERE and the schedule pauses — no
       * retry, no `onFail` detour, whatever `onFailure.then` says. Used by
       * `NO_MORE_ROWS`: the data has ended, so another run would only fail
       * the same way.
       */
      pauseSchedule?: true
      /** In a long repeat this sets ONE item aside, whatever the code would do (an item's address off the sites). */
      itemOnly?: true
      /** The item address being opened: a retry of the step loads it again. */
      opening?: string
    }
  | {
      kind: 'jump'
      stepId: string
      setVars?: Record<string, string>
      loop?: LoopFrame | null
      progress?: ItemProgress
      /** Come back to this step with every frame as it is (a pause: nothing else changes). */
      stay?: true
      /** A planned pause starts (the record), or the one served is over (null). */
      pause?: PauseRecord | null
      /** An item was opened: counted against the run-wide limit. */
      openedItem?: true
    }
  | {
      /**
       * add-readiness-check (task 2.2, design decision 2): the item step
       * found nothing and the document answers `nothingFound:
       * "succeed_empty"`. The run ends `succeeded` — NOT a new terminal
       * state — with the step log entry marked `outcome: 'nothing-found'`
       * and the pinned note, no file, and `nothingFound: true` on the state
       * so the host skips the idempotency record. Remaining steps do not
       * run (there is nothing left to fetch).
       */
      kind: 'nothing-found'
    }

/**
 * Everything an executor needs. `values` is the interpolation scope
 * (declared inputs, then variables set by earlier transforms — computed
 * values win); `deadline` is the step's time limit as a Date, computed by
 * the machine from the step's `expect.timeoutMs` or the default.
 */
export interface StepContext {
  doc: WorkflowDocument
  step: WorkflowStep
  stepIndex: number
  /** Live session for acting steps; null for navigate (it opens its own). */
  session: PageSession | null
  values: Record<string, string>
  resolvedInputs: Record<string, string>
  deadline: Date
  adapter: PageAdapter
  logger: StepLogger
  now: () => Date
  /** The run's workflow id — the seen-items store is per-workflow (task 2.1). */
  workflowId: string
  /** The active loop frame, when the machine is mid-body (task 3.6). */
  loopFrame: LoopFrame | undefined
  /** At most this many items of an `each` loop, when the host limits the run. */
  eachLimit?: number
  /** What the repeat has done so far; absent on trials and replays (`eachLimit` set), which keep none. */
  progress?: ItemProgress
  /** Inner repeats: the identity (hashed) of the outer item being done. */
  parentId?: string
  /** The planned pause of the state, when one was started. */
  pause?: PauseRecord
  /** Random numbers in [0, 1) for the length of a pause; injected so the engine stays pure. */
  random: () => number
  /** True on test runs, trials and session tries: pauses are shortened. */
  diagnostic?: boolean
  /** How many item identities `donePending` holds now. */
  doneCount?: number
  /** The item address this step was opening when it paused or failed (`RunState.openingAddress`). */
  openingAddress?: string
  /** How many rows each collect step holds now. */
  rowCounts?: Record<string, number>
  /** The day the run started (`YYYY-MM-DD`), for `{{run_date}}` in a row. */
  runDate?: string
  /** The tab the run works in; absent means `main`. */
  activeTab?: string
  /** True when another step ran since this one last did (or it never ran): a navigate step must load its page. */
  freshVisit: boolean
  /**
   * add-readiness-check (task 2.3): true when THIS execution re-enters the
   * step after the user answered its `several: "ask"` pause — the step
   * continues ON THE ELEMENT THE USER ACTIVATED (the adapter's dispatch
   * resolves it; a re-query would refuse the same ambiguity again). Set by
   * the machine from the cleared waiting record; never persisted beyond it.
   */
  continueAfterAsk?: boolean
}

/** One step type's behaviour. Registered per type; never store state here. */
export type StepExecutor = (ctx: StepContext) => Promise<StepOutcome>

/**
 * The executor registry. Task group 3.5/3.6 extends it exactly like this:
 *
 * ```ts
 * registerExecutor('click', clickExecutor)
 * ```
 *
 * Prechecks gate on `implementedStepTypes()`, so registering an executor
 * automatically un-refuses workflows that use the type.
 */
const executors: Record<string, StepExecutor | undefined> = {}

export function registerExecutor(type: string, executor: StepExecutor): void {
  executors[type] = executor
}

/**
 * Removes an executor from the registry — the test hook for the refusal
 * paths (a schema-valid type THIS build suddenly cannot execute must be
 * refused before the first step, STEP_TYPE_REJECTED). Production code never
 * unregisters.
 */
export function unregisterExecutor(type: string): void {
  delete executors[type]
}

export function getExecutor(type: string): StepExecutor | undefined {
  return executors[type]
}

/** Step types this build can actually execute (the precheck gate). */
export function implementedStepTypes(): string[] {
  return Object.keys(executors).filter((type) => executors[type] !== undefined)
}

// ---------------------------------------------------------------------------
// Expected-result checking
// ---------------------------------------------------------------------------

function stepTimeoutMs(step: WorkflowStep): number {
  const expect: Expectations | undefined = 'expect' in step ? step.expect : undefined
  return expect?.timeoutMs ?? defaultTimeoutMs
}

function interpolateOr(value: string, values: Record<string, string>): { ok: true; value: string } | { ok: false; error: PlaceholderResolutionError } {
  try {
    return { ok: true, value: interpolate(value, values) }
  } catch (e) {
    if (e instanceof PlaceholderResolutionError) return { ok: false, error: e }
    throw e
  }
}

/**
 * Evaluates every declared page-level check through the adapter's observer
 * wait, recording each result in the log. `mime`/`minBytes`/`maxBytes` are
 * download-step checks (task group 7) and are ignored here.
 */
async function checkExpectations(
  session: PageSession,
  expect: Expectations,
  values: Record<string, string>,
  deadline: Date,
  logger: StepLogger,
): Promise<{ failed: CheckResult | null }> {
  let failed: CheckResult | null = null
  const record = (check: string, passed: boolean, expected?: string) => {
    const result: CheckResult = { check, passed, expected }
    logger.check(result)
    if (!passed && failed === null) failed = result
  }

  if (expect.textVisible !== undefined) {
    const text = interpolateOr(expect.textVisible, values)
    if (text.ok) {
      const outcome = await session.waitFor({ textVisible: text.value }, deadline)
      record('textVisible', outcome.met, text.value)
    } else {
      record('textVisible', false, expect.textVisible)
    }
  }
  if (expect.fieldEquals !== undefined) {
    const expected = interpolateOr(expect.fieldEquals, values)
    if (expected.ok) {
      const outcome = await session.waitFor({ fieldEquals: expected.value }, deadline)
      record('fieldEquals', outcome.met, expected.value)
    } else {
      record('fieldEquals', false, expect.fieldEquals)
    }
  }
  if (expect.elementPresent !== undefined) {
    const locator = interpolateOr(expect.elementPresent, values)
    if (locator.ok) {
      const outcome = await session.waitFor({ elementPresent: locator.value }, deadline)
      record('elementPresent', outcome.met, locator.value)
    } else {
      record('elementPresent', false, expect.elementPresent)
    }
  }
  return { failed }
}

function describeFailedCheck(failed: CheckResult): string {
  const expected = failed.expected !== undefined ? ` (expected ${JSON.stringify(failed.expected)})` : ''
  return `${failed.check}${expected}`
}

// ---------------------------------------------------------------------------
// Bundled executors (F1: navigate + transform)
// ---------------------------------------------------------------------------

/** Navigate: interpolate → site boundary → open → boundary again → captcha probe → expect checks. */
async function navigateExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'navigate') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `navigate executor invoked for step "${step.id}" of type "${step.type}"` }
  }

  const resolved = interpolateOr(step.url, ctx.values)
  if (!resolved.ok) {
    return {
      kind: 'failed',
      code: resolved.error.code,
      message: `Step "${step.id}" has an unresolvable placeholder in its URL: ${resolved.error.message}`,
    }
  }

  // Site boundary, first pass: the RESOLVED url (catches inputs pointing at
  // another site — task 3.9).
  const allowed = checkUrlAllowed(resolved.value, ctx.doc.permissions.domains)
  if (!allowed.allowed) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.OFF_SITE,
      message: `Step "${step.id}" resolves to "${resolved.value}", whose host ${
        allowed.host === '' ? 'is not a parseable URL and falls' : `"${allowed.host}" falls`
      } outside the declared sites (${ctx.doc.permissions.domains.join(', ')}); the run refuses to open it.`,
    }
  }

  const inOtherTab = ctx.activeTab !== undefined && ctx.activeTab !== MAIN_TAB
  const session = inOtherTab
    ? await ctx.adapter.openTab(ctx.activeTab as string, resolved.value, { load: true })
    : await ctx.adapter.openPage(resolved.value, { reuseExisting: true, ...(ctx.freshVisit ? { load: true } : {}) })

  // Site boundary, second pass: the tab may have redirected somewhere the
  // workflow never declared (task 3.9). No read, no action there.
  const landed = assertWithinSites(await session.currentUrl(), ctx.doc.permissions.domains)
  if (!landed.ok) {
    return { kind: 'failed', code: landed.code, message: `Step "${step.id}": ${landed.message}` }
  }

  // Captcha pause (task 3.10): never solve, ask the user.
  if (await session.isCaptchaPresent()) {
    return {
      kind: 'pause',
      reason: 'captcha',
      message: `Step "${step.id}": a captcha is present on the page; the run pauses until the user solves it.`,
    }
  }

  if (step.expect === undefined) return { kind: 'passed' }
  const { failed } = await checkExpectations(session, step.expect, ctx.values, ctx.deadline, ctx.logger)
  if (failed !== null) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.EXPECT_MISMATCH,
      message: `Step "${step.id}" expected result not met: ${describeFailedCheck(failed)}`,
    }
  }
  return { kind: 'passed' }
}

/** Transform: interpolate string args → run the bundled fn → set the variable. */
async function transformExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'transform') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `transform executor invoked for step "${step.id}" of type "${step.type}"` }
  }

  const args: Record<string, string> = {}
  for (const [name, raw] of Object.entries(step.args)) {
    if (typeof raw !== 'string') {
      args[name] = String(raw)
      continue
    }
    const interpolated = interpolateOr(raw, ctx.values)
    if (!interpolated.ok) {
      return {
        kind: 'failed',
        code: interpolated.error.code,
        message: `Step "${step.id}" has an unresolvable placeholder in arg "${name}": ${interpolated.error.message}`,
      }
    }
    args[name] = interpolated.value
  }

  const result = runTransform(step.fn as TransformFn, args)
  if (!result.ok) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.TRANSFORM_FAILED,
      message: `Step "${step.id}" (${step.fn}) failed: ${result.message}`,
    }
  }
  return { kind: 'passed', setVars: { [step.set]: result.value } }
}

registerExecutor('navigate', navigateExecutor)
registerExecutor('transform', transformExecutor)

/**
 * tab (task 4.2 of add-condition-paths-tabs-and-google-files): with an address
 * the named tab is opened, or the address is loaded in it; without one the run
 * only goes to the tab, which is neither loaded nor reloaded. Either way the
 * run works in that tab from the next step on.
 */
async function tabExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'tab') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `tab executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  let session: PageSession | null
  if (step.url === undefined) {
    session = await ctx.adapter.switchTab(step.name)
    if (session === null) {
      return { kind: 'failed', code: FAILURE_CODES.TAB_LOST, message: `Step "${step.id}" goes to the tab "${step.name}", which is not open.` }
    }
  } else {
    const resolved = interpolateOr(step.url, ctx.values)
    if (!resolved.ok) {
      return { kind: 'failed', code: resolved.error.code, message: `Step "${step.id}" has an unresolvable placeholder in its URL: ${resolved.error.message}` }
    }
    const allowed = checkUrlAllowed(resolved.value, ctx.doc.permissions.domains)
    if (!allowed.allowed) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.OFF_SITE,
        message: `Step "${step.id}" resolves to "${resolved.value}", whose host is outside the declared sites (${ctx.doc.permissions.domains.join(', ')}); the run refuses to open it.`,
      }
    }
    session = await ctx.adapter.openTab(step.name, resolved.value, { load: true })
    const landed = assertWithinSites(await session.currentUrl(), ctx.doc.permissions.domains)
    if (!landed.ok) return { kind: 'failed', code: landed.code, message: `Step "${step.id}": ${landed.message}` }
  }
  if (await session.isCaptchaPresent()) {
    return { kind: 'pause', reason: 'captcha', message: `Step "${step.id}": a captcha is present in the tab "${step.name}"; the run pauses until the user solves it.` }
  }
  if (step.expect !== undefined) {
    const { failed } = await checkExpectations(session, step.expect, ctx.values, ctx.deadline, ctx.logger)
    if (failed !== null) {
      return { kind: 'failed', code: FAILURE_CODES.EXPECT_MISMATCH, message: `Step "${step.id}" expected result not met: ${describeFailedCheck(failed)}` }
    }
  }
  return { kind: 'passed', activeTab: step.name }
}
registerExecutor('tab', tabExecutor)

// ---------------------------------------------------------------------------
// Bundled executors: page steps (tasks 3.5, 3.7)
//
// Shared shape for every step that acts on or reads the run's current page:
// site boundary re-check → ranked locator resolution via `session.read`
// (logging which locator matched, warning when a FALLBACK locator matched —
// task 3.4) → the plain event(s) → the declared expected result via the
// adapter's observer wait. A mismatch fails the step naming the check
// (`EXPECT_MISMATCH`), a target that matches nothing fails with
// `LOCATOR_MISS`, and a target that matches SEVERAL visible elements fails
// uniqueness-bound steps with `AMBIGUOUS_MATCH` — no fall-through, no
// guessing (tasks 2.1–2.3). A miss stays retryable within the workflow's
// retry policy (read-only steps) before the `onFail` hook applies; the
// ambiguity deliberately is not — running the step again cannot make two
// candidates one.
// ---------------------------------------------------------------------------

function stepIndexById(doc: WorkflowDocument, id: string): number | undefined {
  const index = doc.steps.findIndex((step) => step.id === id)
  return index === -1 ? undefined : index
}

function noSessionOutcome(stepId: string, type: string): StepOutcome {
  return {
    kind: 'failed',
    code: FAILURE_CODES.STEP_FAILED,
    message: `Step "${stepId}" (${type}) needs the run's open page, but no page session is open; a page step must follow a navigate step.`,
  }
}

/** The tab may have left the declared sites since the last step (task 3.9): re-check before reading or acting. */
async function assertOnSite(ctx: StepContext, session: PageSession): Promise<StepOutcome | null> {
  const landed = assertWithinSites(await session.currentUrl(), ctx.doc.permissions.domains)
  if (landed.ok) return null
  return {
    kind: 'failed',
    code: landed.code,
    message: `Step "${ctx.step.id}": ${landed.message}`,
  }
}

type TargetResolution = { ok: true; read: ReadResult } | { ok: false; outcome: StepOutcome; read?: ReadResult }

/**
 * Whether the step's target MUST resolve to exactly one visible element
 * (design decision 2, task 2.2): the acting steps (`click`, `type`,
 * `select`, `check`, `download`) and single-value `extract`/`assert`. A
 * list/table `extract` names its container via `within` — the container
 * itself must be unique (the scope resolution enforces that) but its ROWS
 * are the expected multiplicity, so the locators inside are exempt.
 * `wait_for` (presence) and `save_page` (page anchor) targets are
 * existence-style and stay outside the rule.
 */
function targetMustBeUnique(step: WorkflowStep): boolean {
  switch (step.type) {
    case 'click':
    case 'type':
    case 'select':
    case 'check':
    case 'download':
    case 'assert':
      return true
    case 'extract':
      return step.target.within === undefined
    default:
      return false
  }
}

// ---------------------------------------------------------------------------
// The item step's standing answers (add-readiness-check tasks 2.1–2.3,
// design decisions 1–3)
//
// `cases` is workflow-level and names ONE item step (`cases.item`, validated
// to be a download/extract/click step). When THAT step — or its `within`
// container scope — finds nothing or matches several elements, the declared
// standing answer replaces the baseline failure result:
// - `nothingFound: "succeed_empty"` ends the run `succeeded` with the
//   nothing-found outcome (no file, no idempotency record);
// - `nothingFound: "ask"` pauses as ask-human until the page shows the item;
// - `several: "ask"` pauses as ask-human naming the match count; the resume
//   continues on the element the user activated in the automation window;
// - `"stop"` (and an undeclared answer) keeps today's baseline failure —
//   including the retry policy and the `onFail` hook, unchanged.
// Steps OTHER than the item step always keep the baseline behaviour (spec
// scenario "Other step unaffected"): page problems there are not the
// workflow's standing answers.
// ---------------------------------------------------------------------------

/** The standing answers that apply to THIS step, or null when it is not the item step. */
function casesRoutingFor(ctx: StepContext): { nothingFound: NothingFoundAction | undefined; several: SeveralAction | undefined } | null {
  const cases = ctx.doc.cases
  if (cases?.item === undefined || cases.item !== ctx.step.id) return null
  return { nothingFound: cases.nothingFound, several: cases.several }
}

/** The ask-human pause outcome the standing answers produce (reason `question`, as `ask_human`). */
function casesPauseOutcome(message: string, severalAsk?: true): StepOutcome {
  return { kind: 'pause', reason: 'question', message, waitingMessage: message, ...(severalAsk !== undefined ? { severalAsk } : {}) }
}

/** The `several: "ask"` question (design decision 3): names the match count and what matched. */
function severalAskQuestion(noun: string, count: number, what: string): string {
  return `${count} ${noun} match ${JSON.stringify(what)}. Pick the right one in the automation window, then press Continue`
}

/** The `nothingFound: "ask"` question: the item is not on the page yet. */
function nothingFoundAskQuestion(what: string): string {
  return `Nothing on the page matches ${what} yet. Make it appear, then press Continue`
}

/** The `succeed_empty` outcome: pinned note first (the notice wording), then the log-safe detail. */
function nothingFoundOutcome(ctx: StepContext, detail: string): StepOutcome {
  ctx.logger.note(NOTHING_FOUND_NOTE)
  ctx.logger.note(`${detail} cases.nothingFound is "succeed_empty", so the run ends succeeded with nothing to fetch.`)
  return { kind: 'nothing-found' }
}

/**
 * Resolves a step's target by trying its locators IN DECLARED ORDER. The
 * adapter stops at the first locator with any visible match and reports its
 * candidate count; THIS module enforces the policies (design decision 2):
 * - a `within` scope that is not exactly one container ends the step
 *   (several → `AMBIGUOUS_MATCH`, none → `LOCATOR_MISS`), naming the scope;
 * - a matched locator that saw several visible elements ends the step with
 *   `AMBIGUOUS_MATCH` naming the locator string and the count — never a
 *   fall-through to later locators — for uniqueness-bound steps only;
 * - nothing matching at all stays the `LOCATOR_MISS` miss.
 *
 * Logs the matched locator; a fallback match (index > 0) logs a warning
 * naming the locator that was used, which upgrades the log entry to
 * `warned` (baseline "ranked order with warnings"). Every report is
 * log-safe: locator strings and counts, never page content.
 */
/** True when every locator is a caption: the field is called differently on different pages (add-ai-led-building decision 12). */
function isOneOfSeveralCaptions(locators: readonly string[]): boolean {
  return locators.length > 1 && locators.every((locator) => locator.startsWith('beside='))
}

const CAPTION_WAIT_SLICE_MS = 500

/**
 * A field with several captions may be missing, so the step that opened its page cannot wait for one of them. The read
 * waits itself, for any of them, as long as its own `expect.timeoutMs` says; without it nothing is waited for.
 */
async function waitForAnyCaption(ctx: StepContext, session: PageSession): Promise<void> {
  const step = ctx.step
  if (step.type !== 'extract' || step.optional !== true || step.expect?.timeoutMs === undefined) return
  const { locators } = step.target
  if (!isOneOfSeveralCaptions(locators)) return
  const slices = Math.ceil(step.expect.timeoutMs / CAPTION_WAIT_SLICE_MS)
  for (let slice = 0; slice < slices && ctx.now().getTime() < ctx.deadline.getTime(); slice += 1) {
    const until = new Date(Math.min(ctx.deadline.getTime(), ctx.now().getTime() + CAPTION_WAIT_SLICE_MS))
    // A page that is being replaced (the click that opened the item) may answer nothing:
    // that is "not there yet", and the next slice asks the new page.
    const outcome = await session.waitFor({ elementPresent: locators[slice % locators.length] as string }, until).catch(() => ({ met: false }))
    if (outcome.met) return
  }
}

async function resolveTarget(ctx: StepContext, session: PageSession): Promise<TargetResolution> {
  const step = ctx.step
  if (!('target' in step) || step.target === undefined) {
    return {
      ok: false,
      outcome: {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Step "${step.id}" (${step.type}) declares no target.`,
      },
    }
  }

  // The `within` scope's containsText is a placeholder surface (task 2.3):
  // the ENGINE interpolates it with the run's values — the adapter receives
  // the resolved text, the declared template stays in the document.
  let target = step.target
  if (target.within !== undefined) {
    const scope = interpolateOr(target.within.containsText, ctx.values)
    if (!scope.ok) {
      return {
        ok: false,
        outcome: {
          kind: 'failed',
          code: scope.error.code,
          message: `Step "${step.id}" has an unresolvable placeholder in its within scope: ${scope.error.message}`,
        },
      }
    }
    target = { ...target, within: { ...target.within, containsText: scope.value } }
  }

  // A target inside the current item of a loop (add-point-first-building
  // 6.3): the container is that loop's n-th list element, n being the loop's
  // own counter. A step that is not inside a running loop has no item; the
  // validator refuses that, this is the run-time backstop.
  let itemScope: ItemScope | undefined
  if (step.target.item !== undefined) {
    const loop = ctx.doc.steps.find((candidate) => candidate.id === step.target?.item)
    const position = Number(ctx.values[`${step.target.item}_item`])
    if (loop === undefined || loop.type !== 'loop' || loop.each === undefined || !Number.isInteger(position) || position < 1) {
      return {
        ok: false,
        outcome: {
          kind: 'failed',
          code: FAILURE_CODES.STEP_FAILED,
          message: `Step "${step.id}" reads inside the current item of "${step.target.item}", but that repeat is not running.`,
        },
      }
    }
    itemScope = { items: loop.each, position }
  }
  const plain: ScopedTarget = { locators: target.locators, ...(target.within !== undefined ? { within: target.within } : {}) }
  const read = await session.read(itemScope !== undefined ? { ...plain, within: itemScope } : plain)

  // Scope outcome (task 2.3): exactly one container, or the step ends —
  // several containers are an ambiguity, none a not-found miss (which the
  // retry policy may answer: the container can still appear). The ITEM
  // STEP's standing answers (add-readiness-check) replace the baseline
  // failure when declared.
  if (read.scope !== undefined && itemScope !== undefined) {
    ctx.logger.warn(`item ${itemScope.position} of the list is no longer on the page`)
    return {
      ok: false,
      read,
      outcome: {
        kind: 'failed',
        code: FAILURE_CODES.LOCATOR_MISS,
        pageChanged: 'not-found',
        message: `Step "${step.id}" reads inside item ${itemScope.position} of its list, which is no longer on the page; no other item's value is used.`,
      },
    }
  }
  if (read.scope !== undefined) {
    const declared = step.target.within
    const scopeDesc = `within scope (role "${declared?.role ?? ''}" containing ${JSON.stringify(target.within?.containsText ?? '')})`
    const routing = casesRoutingFor(ctx)
    if (read.scope.kind === 'ambiguous') {
      if (routing !== null && routing.several === 'ask') {
        if (ctx.continueAfterAsk === true) {
          // The continue pass (task 2.3): the user activated an element in
          // the automation window — proceed so the dispatch lands on THAT
          // element (the adapter prefers it among the locator's answers)
          // instead of refusing the same scope ambiguity again.
          ctx.logger.note(`continuing on the element the user activated (${read.scope.count} containers still match the scope)`)
          return { ok: true, read }
        }
        ctx.logger.note(`${scopeDesc} matched ${read.scope.count} containers; asking the user which to use`)
        return {
          ok: false,
          outcome: casesPauseOutcome(severalAskQuestion(`${declared?.role ?? 'container'}s`, read.scope.count, target.within?.containsText ?? ''), true),
        }
      }
      ctx.logger.warn(`${scopeDesc} matched ${read.scope.count} containers; no fall-through to the target's locators`)
      return {
        ok: false,
        outcome: {
          kind: 'failed',
          code: FAILURE_CODES.AMBIGUOUS_MATCH,
          // add-repair-flow (task 1.2): an ambiguity is the page having
          // changed — repairable (classification site: the producer).
          pageChanged: 'ambiguous',
          message: `Step "${step.id}" ${scopeDesc} matches ${read.scope.count} visible containers; the step ends instead of guessing which one.`,
        },
      }
    }
    if (routing !== null && routing.nothingFound === 'succeed_empty') {
      return { ok: false, read, outcome: nothingFoundOutcome(ctx, `Step "${step.id}" ${scopeDesc} matched no container;`) }
    }
    if (routing !== null && routing.nothingFound === 'ask') {
      ctx.logger.note(`${scopeDesc} matched no container; asking the user`)
      return {
        ok: false,
        read,
        outcome: casesPauseOutcome(nothingFoundAskQuestion(`${declared?.role ?? 'container'}s matching ${JSON.stringify(target.within?.containsText ?? '')}`)),
      }
    }
    ctx.logger.warn(`${scopeDesc} matched no container`)
    return {
      ok: false,
      read,
      outcome: {
        kind: 'failed',
        code: FAILURE_CODES.LOCATOR_MISS,
        // add-repair-flow (task 1.2): the scope's container is gone from the
        // page — repairable (classification site: the producer).
        pageChanged: 'not-found',
        message: `Step "${step.id}" ${scopeDesc} matches no visible container; the run stops for repair instead of guessing.`,
      },
    }
  }

  // Ambiguity (task 2.1): more than one visible element for the FIRST
  // locator that matched anything. Uniqueness-bound steps end here — later
  // locators are structural (CSS path, position) and were captured on the
  // recorded item, so falling through would fetch the WRONG element. The
  // item step's `several: "ask"` pauses instead (task 2.3); its CONTINUE
  // pass proceeds on the element the user activated — no re-query refusal.
  const matchCount = read.matchCount ?? 1
  if (read.matched && matchCount > 1 && targetMustBeUnique(step)) {
    const locator = read.matchedLocator ?? ''
    const routing = casesRoutingFor(ctx)
    if (routing === null || routing.several !== 'ask') {
      ctx.logger.warn(`locator "${locator}" matched ${matchCount} visible elements; no fall-through to later locators`)
      return {
        ok: false,
        outcome: {
          kind: 'failed',
          code: FAILURE_CODES.AMBIGUOUS_MATCH,
          // add-repair-flow (task 1.2): an ambiguity is the page having
          // changed — repairable (classification site: the producer). The
          // item step's `several: "ask"` interception above already
          // replaced this outcome when declared.
          pageChanged: 'ambiguous',
          message: `Step "${step.id}" locator "${locator}" matches ${matchCount} visible elements; the step ends instead of guessing which one, and later locators are not tried.`,
        },
      }
    }
    if (ctx.continueAfterAsk !== true) {
      ctx.logger.note(`${matchCount} elements answer "${locator}"; asking the user which to use`)
      return {
        ok: false,
        outcome: casesPauseOutcome(severalAskQuestion(step.type === 'extract' ? 'elements' : 'links', matchCount, locator), true),
      }
    }
    // The continue pass: fall through to the shared matched path below, so
    // the matched locator is logged exactly like any passing step.
    ctx.logger.note(`continuing on the element the user activated (${matchCount} elements still answer "${locator}")`)
  }

  if (!read.matched) {
    const routing = casesRoutingFor(ctx)
    if (routing !== null && routing.nothingFound === 'succeed_empty') {
      return {
        ok: false,
        read,
        outcome: nothingFoundOutcome(
          ctx,
          `Step "${step.id}" matched none of its ${step.target.locators.length} locators (${step.target.locators.join(', ')});`,
        ),
      }
    }
    if (routing !== null && routing.nothingFound === 'ask') {
      ctx.logger.note(`Step "${step.id}" matched none of its locators; asking the user`)
      return {
        ok: false,
        read,
        outcome: casesPauseOutcome(nothingFoundAskQuestion(JSON.stringify(step.target.locators[0] ?? ''))),
      }
    }
    return {
      ok: false,
      read,
      outcome: {
        kind: 'failed',
        code: FAILURE_CODES.LOCATOR_MISS,
        // add-repair-flow (task 1.2): no locator matched — the page changed
        // under the workflow (classification site: the producer). The item
        // step's standing answers above already replaced this outcome when
        // declared.
        pageChanged: 'not-found',
        message: `Step "${step.id}" matched none of its ${step.target.locators.length} locators (${step.target.locators.join(', ')}); the run stops for repair instead of guessing.`,
      },
    }
  }
  // add-repair-flow (task 1.1): the matched element's semantic identity
  // rides the log (role + accessible name, never page content) so the
  // repair flow's self-apply can compare old target to new.
  // Regression-2 fix: the halves pass through INDEPENDENTLY — the adapter
  // reports a row's role without an accessible name (the name would be the
  // whole row text), and the log records exactly what arrived.
  if (read.matchedLocator !== null) {
    ctx.logger.matchedLocator(read.matchedLocator, {
      ...(read.matchedRole !== undefined ? { role: read.matchedRole } : {}),
      ...(read.matchedName !== undefined ? { name: read.matchedName } : {}),
    })
  }
  // Captions of one field in several languages are equal answers, not a page that has changed.
  if ((read.locatorIndex ?? 0) > 0 && read.matchedLocator !== null && !isOneOfSeveralCaptions(step.target.locators)) {
    ctx.logger.warn(
      `fallback locator "${read.matchedLocator}" matched (position ${read.locatorIndex} of ${step.target.locators.length}); the primary locators no longer match.`,
    )
  }
  return { ok: true, read }
}

/** `type` / `select` need a value; a missing one is a document bug caught at run time. */
function requiredValue(ctx: StepContext, raw: string | undefined): { ok: true; value: string } | { ok: false; outcome: StepOutcome } {
  if (raw === undefined) {
    return {
      ok: false,
      outcome: {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Step "${ctx.step.id}" (${ctx.step.type}) declares no value.`,
      },
    }
  }
  const resolved = interpolateOr(raw, ctx.values)
  if (!resolved.ok) {
    return {
      ok: false,
      outcome: {
        kind: 'failed',
        code: resolved.error.code,
        message: `Step "${ctx.step.id}" has an unresolvable placeholder in its value: ${resolved.error.message}`,
      },
    }
  }
  return { ok: true, value: resolved.value }
}

async function checkDeclaredExpectations(ctx: StepContext, session: PageSession, expect: Expectations): Promise<StepOutcome | null> {
  const { failed } = await checkExpectations(session, expect, ctx.values, ctx.deadline, ctx.logger)
  if (failed === null) return null
  return {
    kind: 'failed',
    code: FAILURE_CODES.EXPECT_MISMATCH,
    message: `Step "${ctx.step.id}" expected result not met: ${describeFailedCheck(failed)}`,
  }
}

/** click / type / select / check share one shape; they differ in event and value handling. */
async function actingPageExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  const type = step.type
  if (type !== 'click' && type !== 'type' && type !== 'select' && type !== 'check') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `acting executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, type)

  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  if (step.type === 'click' && step.open === 'address') return openItemAddress(ctx, session, step)

  const resolution = await resolveTarget(ctx, session)
  if (!resolution.ok) return resolution.outcome

  let event: PlainEvent
  if (step.type === 'click') {
    event = { kind: 'click' }
  } else if (step.type === 'check' && step.value === undefined) {
    // A check without a value toggles (checkbox) via a plain click.
    event = { kind: 'click' }
  } else {
    const value = requiredValue(ctx, step.value)
    if (!value.ok) return value.outcome
    event = step.type === 'type' ? { kind: 'input', text: value.value } : { kind: 'change', value: value.value }
  }

  // Dispatch on the locator that actually matched — on a drifted page the
  // primary locators may not resolve for the dispatch any more. The `??`
  // first-declared locator covers the several-ask CONTINUE pass after a
  // scope ambiguity (add-readiness-check task 2.3): the read reported no
  // matched locator, and the dispatch must still name one for the adapter
  // to resolve onto the element the user activated.
  await session.dispatch(resolution.read.matchedLocator ?? step.target.locators[0] ?? '', event)

  // The action may have moved the tab (a click that navigates): the site
  // boundary holds before any expected-result READ on the new location.
  const moved = await assertOnSite(ctx, session)
  if (moved !== null) return moved

  if (step.expect === undefined) return { kind: 'passed' }
  const failed = await checkDeclaredExpectations(ctx, session, step.expect)
  return failed ?? { kind: 'passed' }
}

/** The `name` of the error an adapter throws when a tab finished loading a page it cannot read (it may carry `url`). */
export const PAGE_NOT_READABLE = 'PageNotReadableError'

/** The protocols an item's address may have: anything else opens no page. */
function isWebAddress(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * A click step with `open: "address"`: nothing is clicked. The address of the
 * resolved element's link is loaded in the run's own tab, under the same site
 * boundary as `navigate`, and the step's `expect` is checked there. An address
 * outside the sites fails this item only; inside a long repeat the others go
 * on. No message carries the address: it is page content.
 */
async function openItemAddress(ctx: StepContext, session: PageSession, step: Extract<WorkflowStep, { type: 'click' }>): Promise<StepOutcome> {
  let url = ctx.openingAddress
  if (url === undefined) {
    const resolution = await resolveTarget(ctx, session)
    if (!resolution.ok) return resolution.outcome
    const address = await session.readLinkAddress(resolution.read.matchedLocator ?? step.target.locators[0] ?? '')
    if (address === null || !isWebAddress(address)) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.LOCATOR_MISS,
        pageChanged: 'not-found',
        message: `Step "${step.id}" opens the item's own address, but the element has no link address.`,
      }
    }
    url = address
  }

  const domains = ctx.doc.permissions.domains
  const outside = (what: string, host: string): StepOutcome => ({
    kind: 'failed',
    code: FAILURE_CODES.OFF_SITE,
    itemOnly: true,
    message: `Step "${step.id}": the item's address ${what} "${host}", outside the declared sites (${domains.join(', ')}); ${what === 'is on' ? 'it was not opened' : 'nothing is read or done there'}.`,
  })
  const allowed = checkUrlAllowed(url, domains)
  if (!allowed.allowed) return outside('is on', allowed.host)

  let opened: PageSession
  try {
    opened =
      ctx.activeTab !== undefined && ctx.activeTab !== MAIN_TAB
        ? await ctx.adapter.openTab(ctx.activeTab, url, { load: true })
        : await ctx.adapter.openPage(url, { reuseExisting: true, load: true })
  } catch (e) {
    // The site sent the tab to a page the run may not read: that is this item's doing, not a slow page.
    if (e instanceof Error && e.name === PAGE_NOT_READABLE) {
      const at = (e as Error & { url?: string }).url
      const where = at === undefined ? undefined : checkUrlAllowed(at, domains)
      if (where === undefined) return { kind: 'failed', code: FAILURE_CODES.OFF_SITE, itemOnly: true, message: `Step "${step.id}": the item's address led to a site outside the declared sites (${domains.join(', ')}); nothing is read or done there.` }
      if (!where.allowed) return outside('led to', where.host)
    }
    return {
      kind: 'failed',
      code: FAILURE_CODES.BROKEN_PAGE,
      opening: url,
      message: `Step "${step.id}": the item's page did not load (${e instanceof Error ? e.message : String(e)}).`,
    }
  }
  const landed = checkUrlAllowed(await opened.currentUrl(), domains)
  if (!landed.allowed) return outside('led to', landed.host)

  if (await opened.isCaptchaPresent()) {
    return {
      kind: 'pause',
      reason: 'captcha',
      opening: url,
      message: `Step "${step.id}": a captcha is present on the page; the run pauses until the user solves it.`,
    }
  }
  if (step.expect === undefined) return { kind: 'passed' }
  const failed = await checkDeclaredExpectations(ctx, opened, step.expect)
  return failed === null ? { kind: 'passed' } : ({ ...failed, opening: url } as StepOutcome)
}

registerExecutor('click', actingPageExecutor)
registerExecutor('type', actingPageExecutor)
registerExecutor('select', actingPageExecutor)
registerExecutor('check', actingPageExecutor)

/**
 * The compare step whose SOURCE this extract fills, when one exists
 * (add-watch-workflows): the extract feeding a compare carries the
 * broken-page duties of design decision 5 — it must find its container, and
 * an empty list is a broken page unless the compare declares `allowEmpty`.
 * Undefined for a plain (non-watch) extract, whose behaviour is unchanged.
 */
function watchCompareFor(doc: WorkflowDocument, extract: WorkflowStep): Extract<WorkflowStep, { type: 'compare' }> | undefined {
  if (extract.type !== 'extract') return undefined
  return doc.steps.find((step): step is Extract<WorkflowStep, { type: 'compare' }> => {
    if (step.type !== 'compare') return false
    return resolveCompareSource(doc, step)?.step.id === extract.id
  })
}

/**
 * The collect step whose SOURCE this extract fills, when one exists
 * (add-workflow-memory): the extract feeding a collect must find its list
 * container (a missing one is a changed page, repairable); a list found with
 * no rows passes with the variable empty and the collect step decides what
 * the end of the data means (`onEmpty`).
 */
function collectFor(doc: WorkflowDocument, extract: WorkflowStep): Extract<WorkflowStep, { type: 'collect' }> | undefined {
  if (extract.type !== 'extract') return undefined
  return doc.steps.find((step): step is Extract<WorkflowStep, { type: 'collect' }> => {
    if (step.type !== 'collect' || step.source === undefined) return false
    return resolveCollectSource(doc, step)?.id === extract.id
  })
}

/**
 * extract: resolve the target and put the matched element's text into `vars`
 * under the step's declared `set` name, falling back to the step id when the
 * document gives no name. v1 extracts text; attribute extraction
 * needs a schema extension.
 *
 * add-watch-workflows (design decision 5): when THIS extract fills a
 * compare's source, a missing container or an empty list is a BROKEN PAGE —
 * the run fails with BROKEN_PAGE (the `brokenPage` marker ends it without
 * retry or `onFail` detour, pausing the schedule) instead of a locator
 * miss, so a broken page can never report "no changes". An empty list the
 * compare allows (`allowEmpty: true`) passes with the variable empty; the
 * declared row-presence `expect` is skipped — a legitimately empty list
 * must not fail a presence check.
 */
async function extractExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'extract') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `extract executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)

  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  await waitForAnyCaption(ctx, session)
  const resolution = await resolveTarget(ctx, session)
  if (!resolution.ok && step.optional === true) {
    // An optional read: nothing on the page is an empty value, not a failure.
    // Several answers still end the step; so does anything the page did to it.
    const read = resolution.read
    if (read !== undefined && read.matched === false && read.scope?.kind !== 'ambiguous') {
      ctx.logger.note(`the optional value of step "${step.id}" was missing on this page; it reads as empty`)
      return { kind: 'passed', setVars: { [step.set ?? step.id]: '' }, optionalRead: { stepId: step.id, missing: true } }
    }
  }
  if (!resolution.ok) {
    const compare = watchCompareFor(ctx.doc, step)
    const read = resolution.read
    if (compare !== undefined && read !== undefined) {
      // Decision 5 wins over the item-step standing answers (a watch
      // extract must not answer "nothing found" for a broken page).
      if (read.scope !== undefined && read.scope.kind === 'not-found') {
        return brokenPageOutcome(
          step.id,
          `Step "${step.id}"'s watched list (the source of compare step "${compare.id}") has no container: its within scope matches no visible element; the run reports a broken page instead of "no changes".`,
        )
      }
      if (read.scope === undefined && read.matched === false) {
        // The container resolved; the row locator found NOTHING — an empty
        // list. `allowEmpty` accepts it (the variable extracts empty and the
        // compare succeeds with no changes); otherwise it is a broken page.
        if (compare.allowEmpty === true) {
          ctx.logger.note(`the watched list (the source of compare step "${compare.id}") is empty; allowEmpty accepts it`)
          const varName = step.set ?? step.id
          return { kind: 'passed', setVars: { [varName]: '' } }
        }
        return brokenPageOutcome(
          step.id,
          `Step "${step.id}"'s watched list (the source of compare step "${compare.id}") is empty; an empty list is a broken page unless the workflow declares allowEmpty, so the run reports one instead of "no changes".`,
        )
      }
    }
    const collecting = collectFor(ctx.doc, step)
    if (collecting !== undefined && read !== undefined) {
      if (read.scope !== undefined && read.scope.kind === 'not-found') {
        return brokenPageOutcome(
          step.id,
          `Step "${step.id}"'s list (the source of collect step "${collecting.id}") has no container: its within scope matches no visible element; the run reports a changed page instead of an empty list.`,
        )
      }
      if (read.scope === undefined && read.matched === false) {
        ctx.logger.note(`the list (the source of collect step "${collecting.id}") has no rows; the collect step decides`)
        return { kind: 'passed', setVars: { [step.set ?? step.id]: '' } }
      }
    }
    return resolution.outcome
  }

  if (step.expect !== undefined) {
    const failed = await checkDeclaredExpectations(ctx, session, step.expect)
    if (failed !== null) return failed
  }
  const varName = step.set ?? step.id
  return {
    kind: 'passed',
    setVars: { [varName]: (resolution.read.text ?? '').trim() },
    ...(step.optional === true ? { optionalRead: { stepId: step.id, missing: false } } : {}),
  }
}

registerExecutor('extract', extractExecutor)

/**
 * assert: evaluate the declared expect WITHOUT acting. When the step
 * declares a target, resolving it is itself recorded as a check
 * (`targetResolved`) so a drifted page names the locator story too.
 */
async function assertExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'assert') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `assert executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)

  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  if (step.target !== undefined) {
    const resolution = await resolveTarget(ctx, session)
    if (!resolution.ok) return resolution.outcome
    ctx.logger.check({ check: 'targetResolved', passed: true })
  }

  if (step.expect === undefined) return { kind: 'passed' }
  const failed = await checkDeclaredExpectations(ctx, session, step.expect)
  return failed ?? { kind: 'passed' }
}

registerExecutor('assert', assertExecutor)

/**
 * wait_for (task 3.7): wait IN the page via the adapter's observer until
 * the declared conditions hold or the step's time limit passes. A target
 * without an explicit `elementPresent` check contributes its primary
 * locator as the presence condition. A timeout fails the step
 * (`EXPECT_MISMATCH`) and the `onFail` policy applies.
 */
async function waitForExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'wait_for') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `wait_for executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)

  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  const expect: Expectations = { ...step.expect }
  if (expect.elementPresent === undefined && step.target !== undefined) {
    expect.elementPresent = step.target.locators[0]
  }
  const failed = await checkDeclaredExpectations(ctx, session, expect)
  return failed ?? { kind: 'passed' }
}

registerExecutor('wait_for', waitForExecutor)

// ---------------------------------------------------------------------------
// Download step (tasks 7.1–7.6, design.md decision 11)
//
// The step IS the download trigger: the executor resolves the target, arms
// the hook (the ADAPTER picks the methods at arm time — plain-link detection
// is content-side — and owns delivery to disk), acts (clicks) when the armed
// shape needs it, then awaits whichever armed method fires. Bytes are saved
// by the hook BEFORE the outcome resolves; the watch method reports metadata
// only. Assertions (mime / minBytes / maxBytes) run through the same
// expected-check path as the page steps, naming the failed check.
//
// Registration is what un-refuses `download` documents: `implementedStepTypes()`
// gains 'download' and prechecks stop refusing them automatically. `save_page`
// lands with task 7.7.
// ---------------------------------------------------------------------------

/** The allowed preference order the executor hands the hook (the hook narrows). */
const DOWNLOAD_METHOD_PREFERENCE: readonly DownloadMethod[] = ['fetch', 'blob-catch', 'watch']

/**
 * add-email-file-attachments (file-capture): the attachment size cap —
 * 10 * 1024 * 1024 bytes, checked BEFORE any upload (the extension never
 * stores or sends a larger file; the backend rejects it with 413 as a
 * second guard). Exported so the extension's hook pre-caps against the
 * same constant and the two ends cannot drift.
 */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024

/**
 * Is this step an ATTACH SOURCE (add-email-file-attachments task 3.1)? True
 * when some `email_notice` output names it in `attach`. The document is
 * trusted here: `validateWorkflow` (ATTACH_INVALID) already rejected
 * dangling, forward or wrong-type references, so the engine only answers
 * "does an output attach this step".
 */
function isAttachSource(doc: WorkflowDocument, stepId: string): boolean {
  return doc.steps.some((step) => step.type === 'output' && step.kind === 'email_notice' && step.attach === stepId)
}

/** Collapses whitespace and trims — the stable digest keying the per-site method table. */
export function normalizeTargetSignature(locator: string): string {
  // Every item of a list downloads the same way: leave its position out.
  return (parseItemLocator(locator)?.list ?? locator).replace(/\s+/g, ' ').trim()
}

/** The boundary site key of a URL within the declared domains (empty when unknown). */
function downloadSiteKey(url: string, domains: readonly string[]): string {
  for (const domain of domains) {
    if (checkUrlAllowed(url, [domain]).allowed) return domain.toLowerCase()
  }
  return ''
}

/**
 * The download/save_page assertions of tasks 7.6/7.7, through the SAME check
 * path as the page expectations: every declared check is recorded (so the run
 * log shows all of them) and the first failure is returned for the
 * EXPECT_MISMATCH message. MIME: header comparison for every method, plus a
 * content check on captured bytes when a signature is known
 * (`/files/broken.pdf`). Sizes: bytes for the capturing methods, metadata
 * bytes for watch and for page captures (the engine never holds page bytes).
 */
function checkCaptureAssertions(
  expect: Expectations | undefined,
  capture: { bytes?: Uint8Array; metadata?: { mimeType?: string; bytes?: number } },
  logger: StepLogger,
): CheckResult | null {
  let failed: CheckResult | null = null
  const record = (check: string, passed: boolean, expected: string): void => {
    const result: CheckResult = { check, passed, expected }
    logger.check(result)
    if (!passed && failed === null) failed = result
  }

  if (expect?.mime !== undefined) {
    const headerOk = mimeMatchesDeclared(capture.metadata?.mimeType, expect.mime)
    // Captured bytes get the content-level verdict too (a lying header alone
    // must not pass); metadata-only (watch / save_page) stands on the header.
    const passed = headerOk && (capture.bytes === undefined || bytesMatchMime(capture.bytes, expect.mime))
    record('mime', passed, expect.mime)
  }
  const byteCount = capture.bytes?.length ?? capture.metadata?.bytes
  if (expect?.minBytes !== undefined) {
    record('minBytes', byteCount !== undefined && byteCount >= expect.minBytes, String(expect.minBytes))
  }
  if (expect?.maxBytes !== undefined) {
    record('maxBytes', byteCount !== undefined && byteCount <= expect.maxBytes, String(expect.maxBytes))
  }
  return failed
}

/**
 * download: resolve target → arm (methods + saveName/siteKey/targetSignature)
 * → click when the arm says so → await → assertions. An unavailable hook
 * (no optional `downloads` permission, or an adapter without hooks) fails
 * the step with DOWNLOADS_UNAVAILABLE naming the permission — the pre-start
 * permission gate normally catches this earlier; this is the in-step defence.
 */
async function downloadExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'download') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `download executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const hooks = ctx.adapter.downloads
  if (hooks === null) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.DOWNLOADS_UNAVAILABLE,
      message: `Step "${step.id}" needs the optional "downloads" permission to save files, but the page adapter exposes no download hooks; approve the workflow again to request it.`,
    }
  }
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)

  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  // The target must resolve (and its match is logged, fallback warned) —
  // this is the click target for the acting methods and the anchor the
  // content side re-resolves for the fetch method.
  const resolution = await resolveTarget(ctx, session)
  if (!resolution.ok) return resolution.outcome

  // Task 7.5: the EXECUTOR interpolates saveAs with the run's vars+inputs
  // and passes the final name into the hook (the hook owns the constant
  // subfolder and the no-saveAs default).
  let saveName: string | undefined
  if (step.saveAs !== undefined) {
    const resolved = interpolateOr(step.saveAs, ctx.values)
    if (!resolved.ok) {
      return {
        kind: 'failed',
        code: resolved.error.code,
        message: `Step "${step.id}" has an unresolvable placeholder in its saveAs: ${resolved.error.message}`,
      }
    }
    saveName = resolved.value
  }

  const armOptions: DownloadArmOptions = {
    ...(saveName !== undefined ? { saveName } : {}),
    siteKey: downloadSiteKey(await session.currentUrl(), ctx.doc.permissions.domains),
    targetSignature: normalizeTargetSignature(step.target.locators[0] ?? ''),
    targetLocators: step.target.locators,
    // add-email-file-attachments (task 3.1): the hook keeps the captured
    // bytes for the attachment upload ONLY when an email output names this
    // step — derived here, from the document the engine already holds.
    ...(isAttachSource(ctx.doc, step.id) ? { attach: { stepId: step.id } } : {}),
    ...(ctx.loopFrame !== undefined ? { keepBoth: true as const } : {}),
  }
  const token = await hooks.armDownload(DOWNLOAD_METHOD_PREFERENCE, armOptions)

  // The fetch method transfers the href itself (requiresClick: false) — a
  // click would start a SECOND, unmanaged Chrome download. Everything else
  // is the design-11 shape: arm, click, take whichever fires. The `??`
  // first-declared locator covers the several-ask CONTINUE pass after a
  // scope ambiguity (add-readiness-check task 2.3) — see the acting
  // executor's dispatch for the full story.
  if (token.requiresClick !== false) {
    try {
      await session.dispatch(resolution.read.matchedLocator ?? step.target.locators[0] ?? '', { kind: 'click' })
    } catch (error) {
      await hooks.cancelDownload?.(token)
      throw error
    }
    // The click may have moved the tab (form post navigations); the site
    // boundary holds before any further read (task 3.9).
    const moved = await assertOnSite(ctx, session)
    if (moved !== null) {
      await hooks.cancelDownload?.(token)
      return moved
    }
  }

  const outcome = await hooks.awaitDownload(token, ctx.deadline)
  if (!outcome.ok) {
    // interrupted / cancelled / unfinished NEVER report a file (task 7.6).
    if (outcome.reason === 'deadline') {
      return {
        kind: 'failed',
        code: FAILURE_CODES.STEP_DEADLINE,
        message: `Step "${step.id}" did not produce its download within the step's time limit; no file is reported.`,
      }
    }
    return {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Step "${step.id}" download was ${outcome.reason}${outcome.message !== undefined ? `: ${outcome.message}` : ''}; no file is reported.`,
    }
  }

  // The method that worked, in the step log (task 7.4, engine-side record).
  ctx.logger.note(`download method: ${outcome.method}`)
  // add-soak-evidence-report (task 1.1): the method ALSO rides the outcome
  // structured (`entry.captureMethod`, mapped in runCurrentStep) so the
  // backend's per-site download-method table counts methods without parsing
  // the note text. The return below carries it past the remaining
  // expectations/assertions, which can still fail the step.

  // add-email-file-attachments (task 3.1, file-capture "a missing attachment
  // is explained"): an attach-source step records WHY no upload will follow —
  // the watch method sees metadata only (no bytes exist to keep), and bytes
  // over the cap are never stored. Byte methods within the cap stay silent:
  // the upload is the happy path. The note strings are the PINNED contract
  // the backend parses out of step_logs.warnings to explain the missing
  // file in the notice — do not reword them lightly. Non-attach steps and
  // failed downloads log nothing.
  if (outcome.ok && isAttachSource(ctx.doc, step.id)) {
    if (outcome.method === 'watch') {
      const saved = outcome.metadata?.filename ?? '(unknown)'
      ctx.logger.note(`attachment skipped: watch method — saved as ${saved}`)
    } else if ((outcome.bytes?.length ?? 0) > ATTACHMENT_MAX_BYTES) {
      const sizeMb = ((outcome.bytes?.length ?? 0) / 1e6).toFixed(1) // e.g. "12.0"
      const saved = outcome.metadata?.filename ?? '(unknown)'
      ctx.logger.note(`attachment skipped: too large (${sizeMb} MB) — saved as ${saved}`)
    }
  }

  // Declared page-level expectations still hold after the transfer.
  if (step.expect !== undefined) {
    const pageFailed = await checkDeclaredExpectations(ctx, session, step.expect)
    if (pageFailed !== null) return pageFailed
  }

  // The download-specific assertions (mime / minBytes / maxBytes).
  if (step.expect !== undefined) {
    const assertion = checkCaptureAssertions(step.expect, outcome, ctx.logger)
    if (assertion !== null) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.EXPECT_MISMATCH,
        message: `Step "${step.id}" download check failed: ${describeFailedCheck(assertion)}`,
      }
    }
  }
  return { kind: 'passed', downloadMethod: outcome.method }
}

registerExecutor('download', downloadExecutor)

// ---------------------------------------------------------------------------
// save_page step (task 7.7, design.md decision 11)
//
// The page IS the capture: the executor resolves the optional target (the
// schema's page-anchor locator — an honest ranked-locator presence check
// whose match is logged like on the acting steps), runs the declared
// page-level expectations, then asks the SESSION to capture the page. The
// adapter owns capture AND delivery to disk (the same chrome.downloads stack
// as the download hooks): a resolved outcome reports a file already on disk
// and the engine never sees the bytes. The snapshot kind comes from the
// step's additive `kind` knob (`html` default, `text` for plain text); mime /
// minBytes / maxBytes run through the same assertion path as the download
// step, naming the failed check.
//
// Registration is what un-refuses `save_page` documents: implementedStepTypes()
// gains 'save_page' and prechecks stop refusing them automatically.
// ---------------------------------------------------------------------------

/** The kind-appropriate extension of the derived default name. */
const SAVE_PAGE_EXTENSIONS: Record<PageCaptureKind, string> = { html: 'html', text: 'txt' }

/**
 * The default save name when the step declares no `saveAs` (task 7.7):
 * the page URL's basename — its last non-empty path segment, sanitized to a
 * safe file segment — else the constant `page`; plus the kind-appropriate
 * extension (html → `.html`, text → `.txt`). The page TITLE is deliberately
 * NOT consulted: the port exposes no title reader, so the URL basename is
 * the only honest engine-side derivation.
 */
async function deriveSavePageName(session: PageSession, kind: PageCaptureKind): Promise<string> {
  let basename = ''
  try {
    const url = new URL(await session.currentUrl())
    basename = url.pathname.split('/').filter((segment) => segment !== '').pop() ?? ''
  } catch {
    basename = '' // unparseable URL: the constant default below
  }
  const cleaned = basename.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)
  const stem = cleaned === '' || /^[._]+$/.test(cleaned) ? 'page' : cleaned
  return `${stem}.${SAVE_PAGE_EXTENSIONS[kind]}`
}

/**
 * save_page: downloads hook present → site boundary → optional target
 * resolution → saveAs interpolation (or documented derivation) → page-level
 * expectations → capturePage → mime/minBytes/maxBytes. An unavailable hook
 * (no optional `downloads` permission — the save primitive rides the
 * downloads stack, decision 11) fails the step with DOWNLOADS_UNAVAILABLE
 * naming the permission; interrupted/cancelled/deadline captures never
 * report a file (task 7.6's philosophy).
 */
async function savePageExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'save_page') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `save_page executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  if (ctx.adapter.downloads === null) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.DOWNLOADS_UNAVAILABLE,
      message: `Step "${step.id}" needs the optional "downloads" permission to save the page snapshot, but the page adapter exposes no download hooks; approve the workflow again to request it.`,
    }
  }
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)

  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  // The optional target marks WHICH page anchor anchors the snapshot; it is
  // resolved with the ranked-locator machinery (match logged, fallback
  // warned) but nothing is acted on — the capture stays page-level.
  if (step.target !== undefined) {
    const resolution = await resolveTarget(ctx, session)
    if (!resolution.ok) return resolution.outcome
  }

  const kind: PageCaptureKind = step.kind ?? 'html'

  // Task 7.5's interpolation shape: the EXECUTOR interpolates saveAs with
  // the run's vars+inputs; absent → the documented URL-basename derivation.
  let filename: string
  if (step.saveAs !== undefined) {
    const resolved = interpolateOr(step.saveAs, ctx.values)
    if (!resolved.ok) {
      return {
        kind: 'failed',
        code: resolved.error.code,
        message: `Step "${step.id}" has an unresolvable placeholder in its saveAs: ${resolved.error.message}`,
      }
    }
    filename = resolved.value
  } else {
    filename = await deriveSavePageName(session, kind)
    ctx.logger.note(`saveAs absent; derived the name "${filename}" from the page URL and the ${kind} kind`)
  }

  // The declared page-level expectations must hold BEFORE the snapshot: a
  // wrong page must fail the step instead of archiving the wrong content.
  if (step.expect !== undefined) {
    const pageFailed = await checkDeclaredExpectations(ctx, session, step.expect)
    if (pageFailed !== null) return pageFailed
  }

  const outcome = await session.capturePage({ kind, filename, deadline: ctx.deadline, ...(ctx.loopFrame !== undefined ? { keepBoth: true as const } : {}) })
  if (!outcome.ok) {
    // deadline / interrupted / cancelled NEVER report a file (task 7.6's rule).
    if (outcome.reason === 'deadline') {
      return {
        kind: 'failed',
        code: FAILURE_CODES.STEP_DEADLINE,
        message: `Step "${step.id}" did not produce its page snapshot within the step's time limit; no file is reported.`,
      }
    }
    return {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Step "${step.id}" page capture was ${outcome.reason}${outcome.message !== undefined ? `: ${outcome.message}` : ''}; no file is reported.`,
    }
  }

  // The save itself, in the step log (log-safe: the declared name, not the
  // absolute path Chrome reports). fix-save-page-visible-text (design
  // decision 4; file-capture "a text copy reports what it left out"): when
  // the outcome carries non-zero capture stats, the SAME note names them —
  // `page saved: <filename> — <parts joined with ', '>` — so the log
  // explains a size drop. Every assertion of this note (interpreter unit
  // tests AND the e2e suite) pins the FULL string including the suffix;
  // absent stats or all-zero counters leave the note exactly
  // `page saved: <filename>`.
  const stats = outcome.metadata.captureStats
  const scripts = stats?.scriptsRemoved ?? 0
  const hidden = stats?.hiddenSkipped ?? 0
  const frames = stats?.framesSkipped ?? 0
  const parts: string[] = []
  if (scripts > 0) parts.push(`${scripts} script/style element${scripts === 1 ? '' : 's'} removed`)
  if (hidden > 0) parts.push(`${hidden} hidden element${hidden === 1 ? '' : 's'} skipped`)
  if (frames > 0) parts.push(`${frames} frame${frames === 1 ? '' : 's'} skipped`)
  ctx.logger.note(parts.length > 0 ? `page saved: ${filename} — ${parts.join(', ')}` : `page saved: ${filename}`)

  // The save-specific assertions (mime / minBytes / maxBytes) against the
  // adapter-reported metadata.
  if (step.expect !== undefined) {
    const assertion = checkCaptureAssertions(step.expect, outcome, ctx.logger)
    if (assertion !== null) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.EXPECT_MISMATCH,
        message: `Step "${step.id}" save_page check failed: ${describeFailedCheck(assertion)}`,
      }
    }
  }
  return { kind: 'passed' }
}

registerExecutor('save_page', savePageExecutor)

// ---------------------------------------------------------------------------
// compare step (add-watch-workflows tasks 2.1–2.3; design decisions 1, 2, 4, 5)
//
// The watch comparison. The step reads the seen-items store (task 2.1's port,
// READ-ONLY — design decision 2: the host commits the run state's
// `watchCommit` in the same storage write as the `succeeded` terminal record,
// so a failed or interrupted run leaves the store untouched), re-reads the
// watched list/table from the page through the SOURCE EXTRACT's scoped target
// (the fingerprint covers that target — decision 4), classifies the items and
// writes the changes variable (named by the step's own id, like an extract
// without `set`): JSON of `{ baseline, added, removed }`, items carrying their
// text (list) or text + named fields (table) so the notice's changed lines
// render straight from it.
//
// Keys are SHA-256 hex of the normalised identity: whitespace collapsed, case
// kept (decision 1); a table with `key` hashes the named fields' values, a
// list (or a table without `key`) hashes the whole item text. The digest is
// Web Crypto's `subtle` (async, available in the service worker and Node) —
// the pure core computes it, the store only ever sees hex.
//
// Baseline (decision 4): store empty or fingerprint mismatch → report
// nothing, `keys`/`savedCopy` become the new baseline. Broken page
// (decision 5): container missing or an empty list without `allowEmpty`
// fails with BROKEN_PAGE through the `brokenPage` marker — the machine ends
// the run immediately (no retry, no `onFail` detour) with
// `pauseSchedule: true`, whatever the failure policy says.
//
// Registration is what un-refuses `compare` documents: implementedStepTypes()
// gains 'compare' and prechecks stop refusing them automatically.
// ---------------------------------------------------------------------------

/** Whitespace collapsed, case kept (design decision 1) — the text a key hashes. */
function normalizeItemText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** SHA-256 hex of the UTF-8 text — the key format the seen store holds. */
async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * An item's key MATERIAL before hashing (design decision 1): the declared
 * `key` fields' normalised values (table mode — the compare executor checked
 * the fields exist), else the whole normalised item text. JSON-joined so two
 * fields cannot blur into one identity.
 */
function compareKeyMaterial(item: CompareItem, keyFields: readonly string[] | undefined): string {
  if (keyFields !== undefined && item.fields !== undefined) {
    return JSON.stringify(keyFields.map((field) => normalizeItemText(item.fields?.[field] ?? '')))
  }
  return normalizeItemText(item.text)
}

/**
 * The shape of the changes variable (task 2.2): what the compare step writes
 * under its own id, JSON-serialised. Downstream documents interpolate it;
 * the run state carries the same classification structured (`WatchCompareResult`)
 * for the host.
 */
export interface WatchChanges {
  /** True when this check started a new baseline: nothing is reported. */
  baseline: boolean
  /** Items the store had not seen. */
  added: CompareItem[]
  /** Saved-copy items missing from the page; only for `report: new_and_removed`. */
  removed: CompareItem[]
}

/**
 * The broken-page failure outcome (decision 5): ends the run, pauses the
 * schedule. add-repair-flow (task 1.2): a broken Watch page IS the page
 * having changed — every outcome through this helper carries the
 * `pageChanged: 'list-missing'` classification, so the failure pipeline
 * waits for repair instead of failing (the forced schedule pause carries
 * over to the wait). Producers that must NOT be repairable (the sign-in
 * probe's broken-page report) build their outcome inline WITHOUT this
 * helper — the missing marker is what keeps them unclassified.
 */
function brokenPageOutcome(stepId: string, message: string): StepOutcome {
  return { kind: 'failed', code: FAILURE_CODES.BROKEN_PAGE, message, brokenPage: true, pageChanged: 'list-missing' }
}

async function compareExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'compare') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `compare executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const store = ctx.adapter.seenItems
  if (store === null) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.SEEN_ITEMS_UNAVAILABLE,
      message: `Step "${step.id}" compares this check with the workflow's saved items, but the page adapter exposes no seen-items store; a watch workflow cannot run without one.`,
    }
  }
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)

  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  // The source extract's scoped target IS the watched list/table (the
  // validator's COMPARE_INVALID guards this; re-checked as runtime defence).
  const source = resolveCompareSource(ctx.doc, step)
  if (source === null || source.step.target.within === undefined) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Step "${step.id}" reads source "${step.source}", which no earlier scoped extract step fills; the run stops instead of comparing the wrong thing.`,
    }
  }
  const within = source.step.target.within
  const tableMode = isTableSource(within)

  // Read the rows AGAIN (the extract filled its variable earlier; the
  // compared thing is the target itself — the fingerprint covers it). The
  // scope's containsText is interpolated here like on every other
  // placeholder surface: the adapter receives the resolved text.
  const scope = interpolateOr(within.containsText, ctx.values)
  if (!scope.ok) {
    return {
      kind: 'failed',
      code: scope.error.code,
      message: `Step "${step.id}" has an unresolvable placeholder in its source extract's within scope: ${scope.error.message}`,
    }
  }
  const read = await session.readRows({ ...source.step.target, within: { ...within, containsText: scope.value } })
  const scopeDesc = `within scope (role "${within.role}" containing ${JSON.stringify(scope.value)})`
  if (read.scope !== undefined) {
    if (read.scope.kind === 'ambiguous') {
      ctx.logger.warn(`${scopeDesc} matched ${read.scope.count} containers; no fall-through to the row locator`)
      return {
        kind: 'failed',
        code: FAILURE_CODES.AMBIGUOUS_MATCH,
        // add-repair-flow (task 1.2): an ambiguity is the page having
        // changed — repairable (classification site: the producer).
        pageChanged: 'ambiguous',
        message: `Step "${step.id}" ${scopeDesc} matches ${read.scope.count} visible containers; the step ends instead of guessing which one.`,
      }
    }
    // Broken page (decision 5): the watched list's container is GONE —
    // never "no changes".
    ctx.logger.warn(`${scopeDesc} matched no container; the run reports a broken page`)
    return brokenPageOutcome(
      step.id,
      `Step "${step.id}" ${scopeDesc} matches no visible container; the watched list is gone, so the run reports a broken page instead of "no changes".`,
    )
  }

  const items: CompareItem[] = read.rows.map((row) =>
    row.fields !== undefined ? { text: row.text, fields: row.fields } : { text: row.text },
  )

  // Whether each named key field exists is a property of the page (its
  // column headers), so the compare executor checks it at run time: the
  // FIRST row is the honest probe — a table's headers apply to every row.
  if (step.key !== undefined && items.length > 0) {
    const first = items[0]
    const missing = step.key.filter((field) => !(first?.fields !== undefined && field in first.fields))
    if (missing.length > 0) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Step "${step.id}" keys items by ${JSON.stringify(step.key)}, but the table's rows carry no field(s) ${JSON.stringify(missing)}${tableMode ? '' : ' (the source is a list; its items have no fields)'}; the page's columns drifted from what the workflow approved.`,
      }
    }
  }

  // Broken page (decision 5): an empty list is one unless `allowEmpty` —
  // an empty inbox is legitimate only when the workflow says so.
  if (items.length === 0 && step.allowEmpty !== true) {
    ctx.logger.warn(`the watched list is empty (${scopeDesc}); the run reports a broken page`)
    return brokenPageOutcome(
      step.id,
      `Step "${step.id}" found an empty list ${scopeDesc}; an empty list is a broken page unless the workflow declares allowEmpty, so the run reports one instead of "no changes".`,
    )
  }

  const fingerprint = compareFingerprint(ctx.doc)
  if (fingerprint === null) {
    // Unreachable: the document HAS a compare step, so the fingerprint
    // exists — a registry drift would have failed the executor lookup.
    return {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Step "${step.id}" has no fingerprint; the document lost its compare step mid-run.`,
    }
  }

  // The store is READ here (load + lookup) and NEVER written (decision 2).
  const snapshot = await store.load(ctx.workflowId)
  const baseline = snapshot.fingerprint === null || snapshot.fingerprint !== fingerprint
  const keyFields = step.key
  const keys = await Promise.all(items.map((item) => sha256Hex(compareKeyMaterial(item, keyFields))))

  if (baseline) {
    // Decision 4: report nothing; the current items BECOME the baseline.
    ctx.logger.note(`compare saved a baseline: ${items.length} item(s) under fingerprint ${fingerprint}`)
    const commit: WatchCompareResult = { fingerprint, baseline: true, added: [], removed: [], keys, savedCopy: items }
    return {
      kind: 'passed',
      setVars: { [step.id]: JSON.stringify({ baseline: true, added: [], removed: [] } satisfies WatchChanges) },
      watchCommit: commit,
    }
  }

  const seen = await store.lookup(ctx.workflowId, keys)
  const added = items.filter((item, index) => !seen.has(keys[index] ?? ''))
  let removed: CompareItem[] = []
  if ((step.report ?? 'new') === 'new_and_removed') {
    const currentKeys = new Set(keys)
    const savedKeys = await Promise.all(snapshot.items.map((item) => sha256Hex(compareKeyMaterial(item, keyFields))))
    removed = snapshot.items.filter((item, index) => !currentKeys.has(savedKeys[index] ?? ''))
  }
  ctx.logger.note(`compare found ${added.length} new and ${removed.length} removed item(s)`)
  const changes: WatchChanges = { baseline: false, added, removed }
  const commit: WatchCompareResult = { fingerprint, baseline: false, added, removed, keys, savedCopy: items }
  return {
    kind: 'passed',
    setVars: { [step.id]: JSON.stringify(changes) },
    watchCommit: commit,
  }
}

registerExecutor('compare', compareExecutor)

// ---------------------------------------------------------------------------
// Bundled executor: collect (add-workflow-memory tasks 2.2 and 2.3)
// ---------------------------------------------------------------------------

/**
 * `collect` reads rows (a list or table an earlier scoped `extract` names, or
 * one row of `values`) and ADDS them to the run state's `collectPending`; it
 * never writes anything itself. The host merges the rows with the stored
 * collection and writes the file when the run ends `succeeded`, in the same
 * storage write as the record (design decisions 5 and 6).
 *
 * The end of the data (design decision 9): a container that is missing is a
 * changed page (`list-missing`, repairable, schedule paused); one that is
 * found with no rows follows `onEmpty` — `stop` (default) fails with
 * `NO_MORE_ROWS` and pauses the schedule, `accept` passes with nothing added.
 * A declared column found in none of the rows is a changed page too
 * (`not-found`): the cells would all be empty, which is never "no data".
 */
async function collectExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'collect') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `collect executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const file = interpolateOr(step.saveAs, ctx.values)
  if (!file.ok) {
    return {
      kind: 'failed',
      code: file.error.code,
      message: `Step "${step.id}" has an unresolvable placeholder in its saveAs: ${file.error.message}`,
    }
  }
  const head = {
    stepId: step.id,
    file: file.value,
    mode: step.mode ?? 'append',
    separator: step.separator ?? 'comma',
    ...(step.key !== undefined ? { key: step.key } : {}),
  } as const

  // One row of named values per run.
  if (step.values !== undefined) {
    const record: Record<string, string> = {}
    // `{{page_url}}`: the address of the open page, without `#…`; only a row can use it.
    const uses = Object.values(step.values).some((template) => template.includes('page_url'))
    const withUrl =
      uses && ctx.session !== null ? { ...ctx.values, page_url: withoutFragment(await ctx.session.currentUrl()) } : ctx.values
    // `{{run_date}}`: the day the run started, the same for every row of the run.
    const withDate = ctx.runDate !== undefined ? { ...withUrl, run_date: ctx.runDate } : withUrl
    // A Sheet row may name a value a later step reads: it is empty now and arrives in its cell when it is read.
    const rowValues: Record<string, string> = { ...withDate }
    if (step.to === 'google_sheet') {
      const at = ctx.doc.steps.findIndex((candidate) => candidate.id === step.id)
      for (const later of ctx.doc.steps.slice(at + 1)) {
        const name = later.type === 'extract' ? (later.set ?? later.id) : later.type === 'transform' ? later.set : undefined
        if (name !== undefined && rowValues[name] === undefined) rowValues[name] = ''
      }
    }
    for (const [column, template] of Object.entries(step.values)) {
      const value = interpolateOr(template, rowValues)
      if (!value.ok) {
        return {
          kind: 'failed',
          code: value.error.code,
          message: `Step "${step.id}" has an unresolvable placeholder in its "${column}" value: ${value.error.message}`,
        }
      }
      record[column] = value.value
    }
    ctx.logger.note('collect made 1 row from values')
    return { kind: 'passed', collect: { ...head, columns: Object.keys(record), rows: [record] } }
  }

  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)
  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  const source = resolveCollectSource(ctx.doc, step)
  if (source === null || source.target.within === undefined) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Step "${step.id}" reads source "${step.source}", which no earlier scoped extract step fills; the run stops instead of collecting the wrong thing.`,
    }
  }
  const within = source.target.within
  const scope = interpolateOr(within.containsText, ctx.values)
  if (!scope.ok) {
    return {
      kind: 'failed',
      code: scope.error.code,
      message: `Step "${step.id}" has an unresolvable placeholder in its source extract's within scope: ${scope.error.message}`,
    }
  }
  const wanted: RowColumn[] | undefined =
    step.columns === undefined
      ? undefined
      : step.columns.map((column) => ({
          name: column.name,
          ...(column.field !== undefined ? { field: column.field } : {}),
          ...(column.locators !== undefined ? { locators: column.locators } : {}),
          ...(column.read !== undefined ? { read: column.read } : {}),
        }))
  const read = await session.readRows({ ...source.target, within: { ...within, containsText: scope.value } }, wanted)
  const scopeDesc = `within scope (role "${within.role}" containing ${JSON.stringify(scope.value)})`
  if (read.scope !== undefined) {
    if (read.scope.kind === 'ambiguous') {
      ctx.logger.warn(`${scopeDesc} matched ${read.scope.count} containers; no fall-through to the row locator`)
      return {
        kind: 'failed',
        code: FAILURE_CODES.AMBIGUOUS_MATCH,
        pageChanged: 'ambiguous',
        message: `Step "${step.id}" ${scopeDesc} matches ${read.scope.count} visible containers; the step ends instead of guessing which one.`,
      }
    }
    ctx.logger.warn(`${scopeDesc} matched no container; the run reports a changed page`)
    return brokenPageOutcome(
      step.id,
      `Step "${step.id}" ${scopeDesc} matches no visible container; the list to collect is gone, so the run reports a changed page instead of an empty list.`,
    )
  }

  if (read.rows.length === 0) {
    if (step.onEmpty === 'accept') {
      ctx.logger.note('collect found an empty list; accepted (onEmpty: accept)')
      return { kind: 'passed', collect: { ...head, columns: step.columns?.map((column) => column.name) ?? [], rows: [] } }
    }
    ctx.logger.warn('collect found an empty list; the data has ended')
    return {
      kind: 'failed',
      code: FAILURE_CODES.NO_MORE_ROWS,
      pauseSchedule: true,
      message: `Step "${step.id}" found no more rows ${scopeDesc}; the schedule is paused. If the workflow should wait for new rows instead, declare onEmpty "accept".`,
    }
  }

  // Columns: the declared ones, or every header of a table.
  let columns: string[]
  if (step.columns !== undefined) {
    columns = step.columns.map((column) => column.name)
  } else {
    columns = []
    for (const row of read.rows) {
      for (const header of Object.keys(row.fields ?? {})) if (!columns.includes(header)) columns.push(header)
    }
    if (columns.length === 0) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Step "${step.id}" keeps every column of its source, but the rows carry no named fields ${scopeDesc}; a list must declare its columns.`,
      }
    }
    const missingKey = (step.key ?? []).filter((name) => !columns.includes(name))
    if (missingKey.length > 0) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Step "${step.id}" keys rows by ${JSON.stringify(missingKey)}, but the table has no such column(s); the page's columns drifted from what the workflow approved.`,
      }
    }
  }

  const cellOf = (row: (typeof read.rows)[number], column: string): string | undefined => {
    const declared = step.columns?.find((candidate) => candidate.name === column)
    if (declared?.field !== undefined) return row.fields?.[declared.field]
    if (declared !== undefined) return row.cells?.[column]
    return row.fields?.[column]
  }

  // Several matches inside one row: the ambiguity rule of other targets.
  const ambiguous = columns.find((column) => read.rows.some((row) => row.ambiguous?.includes(column) === true))
  if (ambiguous !== undefined) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.AMBIGUOUS_MATCH,
      pageChanged: 'ambiguous',
      message: `Step "${step.id}" column "${ambiguous}" matches several elements inside a row; the step ends instead of guessing which one.`,
    }
  }
  // A declared column found in no row at all is a changed page, not an empty one.
  const absent = step.columns === undefined ? undefined : columns.find((column) => read.rows.every((row) => cellOf(row, column) === undefined))
  if (absent !== undefined) {
    ctx.logger.warn(`collect found no "${absent}" cell in any of ${read.rows.length} row(s)`)
    return {
      kind: 'failed',
      code: FAILURE_CODES.LOCATOR_MISS,
      pageChanged: 'not-found',
      message: `Step "${step.id}" found the column "${absent}" in none of the ${read.rows.length} rows ${scopeDesc}; the page changed, so no rows are saved.`,
    }
  }

  const rows = read.rows.map((row) => {
    const record: Record<string, string> = {}
    for (const column of columns) record[column] = cellOf(row, column) ?? ''
    return record
  })
  ctx.logger.note(`collect read ${rows.length} row(s)`)
  return { kind: 'passed', collect: { ...head, columns, rows } }
}

registerExecutor('collect', collectExecutor)

/** Adds one `collect` step's rows to the pending list; the same step (a loop) adds up under its id. */
export function addCollected(pending: CollectedRows[] | undefined, added: CollectedRows): CollectedRows[] {
  const list = pending ?? []
  const existing = list.find((entry) => entry.stepId === added.stepId)
  if (existing === undefined) return [...list, added]
  const columns = [...existing.columns, ...added.columns.filter((column) => !existing.columns.includes(column))]
  return list.map((entry) => (entry === existing ? { ...entry, file: added.file, columns, rows: [...entry.rows, ...added.rows] } : entry))
}

// ---------------------------------------------------------------------------
// Bundled executors: control flow, output, questions (tasks 3.6, 3.7)
// ---------------------------------------------------------------------------

/** The comparison vocabulary of `loop.while` (no expression language); `branch` uses `evaluateComparison` too. */
function evalCompare(left: string, right: string, op: BranchOp): boolean {
  return evaluateComparison(left, right, { op }).met
}

function interpolatedOperand(ctx: StepContext, side: 'left' | 'right', raw: string): { ok: true; value: string } | { ok: false; outcome: StepOutcome } {
  const resolved = interpolateOr(raw, ctx.values)
  if (!resolved.ok) {
    return {
      ok: false,
      outcome: {
        kind: 'failed',
        code: resolved.error.code,
        message: `Step "${ctx.step.id}" has an unresolvable placeholder in its ${side} operand: ${resolved.error.message}`,
      },
    }
  }
  return { ok: true, value: resolved.value }
}

/**
 * branch: compare left/right (literals or `{{var}}`) and jump to
 * `thenStep` / `elseStep`; with a false condition and no `elseStep` the run
 * falls through to the next step.
 */
async function branchExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'branch') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `branch executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const comparisons: Comparison[] = [
    { left: step.left, op: step.op, right: step.right, ignoreCase: step.ignoreCase, as: step.as, decimal: step.decimal },
    ...(step.all ?? step.any ?? []),
  ]
  const results: boolean[] = []
  for (const [position, comparison] of comparisons.entries()) {
    const left = interpolatedOperand(ctx, 'left', comparison.left)
    if (!left.ok) return left.outcome
    const right = interpolatedOperand(ctx, 'right', comparison.right)
    if (!right.ok) return right.outcome
    const result = evaluateComparison(left.value, right.value, comparison)
    if (result.unreadable !== undefined) {
      // Name the comparison and the side, never the value.
      const which = comparisons.length > 1 ? ` ${position + 1}` : ''
      ctx.logger.note(
        `branch comparison${which}: the ${result.unreadable} side has ${result.reason === 'several' ? 'more than one number' : result.reason === 'unclear' ? 'a number that cannot be read' : 'no number'}, so it is not met`,
      )
    }
    results.push(result.met)
  }
  const condition = step.any !== undefined ? results.some(Boolean) : results.every(Boolean)
  ctx.logger.note(`branch evaluated to ${condition ? 'then' : 'else'}`)
  if (condition) return { kind: 'jump', stepId: step.thenStep }
  if (step.elseStep !== undefined) return { kind: 'jump', stepId: step.elseStep }
  return { kind: 'passed' }
}

registerExecutor('branch', branchExecutor)

/** Parses a `loop.over` variable: a JSON array of primitive values. */
function parseItems(stepId: string, name: string, raw: string): { ok: true; items: string[] } | { ok: false; outcome: StepOutcome } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      ok: false,
      outcome: {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Loop step "${stepId}" iterates over "${name}", whose value is not valid JSON.`,
      },
    }
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      outcome: {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Loop step "${stepId}" iterates over "${name}", whose value is not an array.`,
      },
    }
  }
  const items: string[] = []
  for (const item of parsed) {
    if (typeof item === 'string') items.push(item)
    else if (typeof item === 'number' || typeof item === 'boolean') items.push(String(item))
    else {
      return {
        ok: false,
        outcome: {
          kind: 'failed',
          code: FAILURE_CODES.STEP_FAILED,
          message: `Loop step "${stepId}" iterates over "${name}", which contains a non-primitive item; v1 loops over strings, numbers and booleans only.`,
        },
      }
    }
  }
  return { ok: true, items }
}

/**
 * loop: the body's step ids are executed BY THE MACHINE (flat routing via
 * the run state's `loop` frame) — never recursively. Every time control
 * comes back to this step (initial entry or an iteration boundary), the
 * executor only evaluates the loop's condition:
 * - `over` names a variable holding a JSON array; the current item lands in
 *   `vars` under `<loop step id>_item` for the body to interpolate.
 * - `while` re-evaluates left/op/right each iteration.
 * - neither declared: the body runs exactly once.
 * A condition still true beyond `maxIterations` fails the step with
 * `ITERATION_CAP` — the cap is a safety boundary, not a truncation.
 * - `each` names a list on the page; the body reaches the current item
 *   through `nth={{<loop step id>_item}}|…`. See `eachItemExecutor`.
 */
/** How long an `each` loop waits for one more item before it takes the list as complete (ms). */
const MORE_ITEMS_WAIT_MS = 2_000

/**
 * loop over the items of a page list (`each`). The list page is open every
 * time control comes back here (the body ends by going back to it), so the
 * items are counted again each time: a list that fills in slowly, or grows,
 * is followed to its end. Past `maxIterations` (or the host's limit) the rest
 * is left out, with a warning in the log.
 */
function withoutFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash < 0 ? url : url.slice(0, hash)
}

/** Items that must have been done before a value missing on all of them is called a changed page. */
const OPTIONAL_MISSING_MIN_ITEMS = 3

/** The variables the repeated steps fill: cleared for each item, so an item never reads the one before. */
function bodyVariables(ctx: StepContext, step: Extract<WorkflowStep, { type: 'loop' }>): string[] {
  const names: string[] = []
  for (const id of step.steps) {
    const body = ctx.doc.steps.find((candidate) => candidate.id === id)
    if (body?.type === 'extract') names.push(body.set ?? body.id)
    else if (body?.type === 'transform') names.push(body.set)
  }
  return names
}

/**
 * After the last item of a result page: open the next page and start again at
 * its first item, or end the repeat. The next page is found only through a
 * visible control; the head's `rel="next"` is never used.
 */
async function nextResultPage(
  ctx: StepContext,
  step: Extract<WorkflowStep, { type: 'loop' }>,
  session: PageSession,
  frame: LoopFrame | undefined,
  itemsOnPage: number,
): Promise<StepOutcome> {
  const pages = step.pages
  if (pages === undefined) return { kind: 'passed' }
  const spec: NextPageSpec = { by: pages.by, target: pages.target }
  const page = frame?.page ?? 1
  const itemsDone = (frame?.itemsBefore ?? 0) + itemsOnPage
  const mostPages = Math.min(pages.max ?? 2, ctx.eachLimit !== undefined ? 2 : 10_000)
  const finish = (warning?: string): StepOutcome => {
    ctx.logger.note(`did ${itemsDone} item${itemsDone === 1 ? '' : 's'} on ${page} result page${page === 1 ? '' : 's'}`)
    if (warning !== undefined) ctx.logger.warn(warning)
    return { kind: 'passed' }
  }

  const here = withoutFragment(await session.currentUrl())
  const probe = await session.probeNextPage(spec, page)
  // Only a pager with its own container can be seen to disappear; a next link
  // cannot tell "last page" from "gone".
  const pagerSeen = pages.by === 'number' && probe.pagerSeen
  if (!probe.nextFound) {
    if (pages.by === 'number' && !probe.pagerSeen && frame?.sawPager === true) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.LOCATOR_MISS,
        pageChanged: 'not-found',
        message: `Step "${step.id}" saw the pager on an earlier result page, but result page ${page} has none; the run stops instead of leaving pages out.`,
      }
    }
    return finish()
  }
  if (page >= mostPages) return finish(`stopped after ${page} result pages, the most this run opens; the site has more`)

  const waiting = pauseOutcome(ctx, step, 'pages', `page:${page}`)
  if (waiting !== null) return waiting
  await session.openNextPage(spec, page)
  const there = withoutFragment(await session.currentUrl())
  const visited = frame?.visited ?? [here]
  if (there === here || visited.includes(there)) {
    return finish(`${there === here ? 'the next page did not open (the address stayed the same)' : 'the next page leads to a result page that was already done'}; stopped after ${page} result page${page === 1 ? '' : 's'}`)
  }
  ctx.logger.note(`result page ${page + 1} opened`)
  return {
    kind: 'jump',
    stepId: step.id,
    pause: null,
    loop: {
      loopStepId: step.id,
      iteration: 0,
      bodyIds: [...step.steps],
      bodyPos: 0,
      items: [],
      overVar: null,
      page: page + 1,
      itemsBefore: itemsDone,
      visited: [...visited, there],
      sawPager: frame?.sawPager === true || pagerSeen,
      ...(frame?.optionalReads !== undefined ? { optionalReads: frame.optionalReads } : {}),
    },
  }
}

/** The loop's end: first the set-aside items get one more try, then what still failed is left out. */
function endOfList(ctx: StepContext, step: Extract<WorkflowStep, { type: 'loop' }>, progress: ItemProgress | undefined): StepOutcome {
  if (progress === undefined) return { kind: 'passed' }
  if (progress.aside.some((item) => item.retried !== true) && progress.retrying !== true) {
    ctx.logger.note(`${progress.aside.length} item${progress.aside.length === 1 ? '' : 's'} set aside; trying ${progress.aside.length === 1 ? 'it' : 'them'} once more`)
    return { kind: 'jump', stepId: step.id, loop: null, progress: { ...progress, retrying: true } }
  }
  const leftOut = progress.leftOut.length + progress.aside.length
  const finished: ItemProgress = { ...progress, leftOut: [...progress.leftOut, ...progress.aside], aside: [], retrying: false }
  if (leftOut > 0) ctx.logger.warn(`${leftOut} item${leftOut === 1 ? ' was' : 's were'} left out: ${leftOut === 1 ? 'it' : 'they'} failed again when tried once more at the end`)
  ctx.logger.note(`${progress.done.length} item${progress.done.length === 1 ? '' : 's'} done${progress.skipped > 0 ? `, ${progress.skipped} passed over as done earlier` : ''}`)
  return { kind: 'passed', progress: finished }
}

/**
 * The end-of-job pass: opens the result page a set-aside item was on, finds
 * the item there by what it is, and does ALL its steps again, checks included.
 * An item that is no longer there is left out.
 */
async function retryAsideExecutor(ctx: StepContext, step: Extract<WorkflowStep, { type: 'loop' }>, each: string[], progress: ItemProgress): Promise<StepOutcome> {
  const next = progress.aside.find((item) => item.retried !== true)
  if (next === undefined) return endOfList(ctx, step, { ...progress, retrying: true })
  const leave = (item: AsideItem): StepOutcome => ({
    kind: 'jump',
    stepId: step.id,
    loop: null,
    progress: { ...progress, aside: progress.aside.filter((candidate) => candidate !== item), leftOut: [...progress.leftOut, { ...item, retried: true }] },
  })
  const allowed = checkUrlAllowed(next.pageUrl, ctx.doc.permissions.domains)
  if (!allowed.allowed) return leave(next)
  let opened: PageSession
  try {
    opened = await ctx.adapter.openPage(next.pageUrl, { load: true })
  } catch {
    return leave(next)
  }
  if (!assertWithinSites(await opened.currentUrl(), ctx.doc.permissions.domains).ok) return leave(next)
  const read = await opened.readItemIdentities(each).catch(() => null)
  const found = read !== null && read.matched ? identitiesFor(ctx, read) : []
  const index = found.findIndex((candidate) => candidate.id === next.id)
  if (index < 0) return leave(next)
  const cleared: Record<string, string> = {}
  for (const name of bodyVariables(ctx, step)) cleared[name] = ''
  ctx.logger.note('trying a set-aside item once more')
  return {
    kind: 'jump',
    stepId: step.steps[0] ?? '',
    loop: {
      loopStepId: step.id,
      iteration: index,
      bodyIds: [...step.steps],
      bodyPos: 0,
      items: Array.from({ length: found.length }, (_, position) => String(position + 1)),
      overVar: null,
      currentId: next.id,
      ...(next.link !== undefined ? { currentLink: next.link } : {}),
      retryOf: next.id,
      rowMarks: ctx.rowCounts ?? {},
      ...(ctx.doneCount !== undefined && ctx.doneCount > 0 ? { doneMark: ctx.doneCount } : {}),
      page: 1,
      visited: [next.pageUrl],
    },
    setVars: { ...cleared, [`${step.id}_item`]: String(index + 1), [`${step.id}_page_url`]: withoutFragment(next.pageUrl) },
    progress,
  }
}

/** The identities of the items a read found; inside another repeat an item is told apart together with the outer item. */
function identitiesFor(ctx: StepContext, read: Parameters<typeof identitiesOf>[0]): Array<{ id: string; link?: string }> {
  const found = identitiesOf(read)
  if (ctx.parentId === undefined) return found
  return found.map((item) => ({ ...item, id: hashIdentity(`${ctx.parentId}|${item.id}`) }))
}

/** A pause before an item or a result page: starts one, or waits for the one that runs, or lets the repeat go on. */
function pauseOutcome(ctx: StepContext, step: Extract<WorkflowStep, { type: 'loop' }>, which: 'items' | 'pages', key: string): StepOutcome | null {
  const decision = decidePause({ step, which, key, served: ctx.pause, now: ctx.now(), random: ctx.random, diagnostic: ctx.diagnostic === true })
  if (decision.kind === 'go-on') return null
  if (decision.note !== undefined) ctx.logger.note(decision.note)
  return { kind: 'jump', stepId: step.id, stay: true, pause: decision.record }
}

async function eachItemExecutor(ctx: StepContext, step: Extract<WorkflowStep, { type: 'loop' }>, each: string[], maxIterations: number): Promise<StepOutcome> {
  const session = ctx.session
  if (session === null) return noSessionOutcome(step.id, step.type)
  const offSite = await assertOnSite(ctx, session)
  if (offSite !== null) return offSite

  // Trials and replays keep no progress and take none over.
  const tracked = ctx.eachLimit === undefined
  let progress: ItemProgress | undefined = tracked
    ? ctx.progress?.loopStepId === step.id && ctx.progress.parentId === ctx.parentId
      ? ctx.progress
      : { ...emptyProgress(step.id), ...(ctx.parentId !== undefined ? { parentId: ctx.parentId } : {}) }
    : undefined
  if (progress?.retrying === true) return retryAsideExecutor(ctx, step, each, progress)

  const frame = ctx.loopFrame !== undefined && ctx.loopFrame.loopStepId === step.id ? ctx.loopFrame : undefined

  // A run that starts again with saved progress (after a restart, or taking a stopped job over): open the
  // result page before the one where it stopped — items may have moved there — and skip what is done.
  if (progress !== undefined && frame === undefined && progress.pageUrls.length > 1) {
    const saved = progress.pageUrls
    const index = Math.max(0, saved.length - 2)
    const target = saved[index] ?? ''
    const allowed = checkUrlAllowed(target, ctx.doc.permissions.domains)
    let there: PageSession | null = null
    if (allowed.allowed) {
      try {
        there = await ctx.adapter.openPage(target, { load: true })
      } catch {
        there = null
      }
    }
    const shows = there !== null && (await there.read({ locators: each })).matched
    if (there === null || !shows) {
      ctx.logger.note('the saved result page no longer shows the list; starting on the first page')
      progress = { ...progress, pageUrls: [] }
    } else {
      ctx.logger.note(`went on from result page ${index + 1}`)
      return {
        kind: 'jump',
        stepId: step.id,
        loop: {
          loopStepId: step.id,
          iteration: 0,
          bodyIds: [...step.steps],
          bodyPos: 0,
          items: [],
          overVar: null,
          page: index + 1,
          itemsBefore: 0,
          visited: saved.slice(0, index + 1).map(withoutFragment),
          sawPager: index > 0,
        },
        progress: { ...progress, pageUrls: saved.slice(0, index + 1) },
      }
    }
  }

  const iteration = frame !== undefined ? frame.iteration : 0
  const page = frame?.page ?? 1
  const itemsDone = (frame?.itemsBefore ?? 0) + iteration

  // A value that was missing on EVERY item is the site renaming its field, not
  // ads without one: a changed page, never a success with no rows.
  if (itemsDone >= OPTIONAL_MISSING_MIN_ITEMS) {
    for (const [stepId, seen] of Object.entries(frame?.optionalReads ?? {})) {
      if (seen.present === 0 && seen.missing >= OPTIONAL_MISSING_MIN_ITEMS) {
        return {
          kind: 'failed',
          code: FAILURE_CODES.LOCATOR_MISS,
          pageChanged: 'not-found',
          message: `Step "${stepId}" found no value on any of the ${seen.missing} items done so far; the site has probably changed, so the run stops instead of reporting success with no rows.`,
        }
      }
    }
  }

  const countItems = async (): Promise<{ count: number; locator: string }> => {
    const read = await session.read({ locators: each })
    return { count: read.matched ? (read.matchCount ?? 1) : 0, locator: read.matchedLocator ?? each[0] ?? '' }
  }
  const present = (locator: string, position: number, deadline: Date) => session.waitFor({ elementPresent: `nth=${position}|${locator}` }, deadline)

  let list = await countItems()
  // Not there yet: the page may still be filling in. An item known from an
  // earlier turn is worth the step's whole time limit.
  if (list.count <= iteration) {
    const known = frame?.items?.length ?? 0
    const deadline = iteration === 0 || iteration < known ? ctx.deadline : new Date(Math.min(ctx.deadline.getTime(), ctx.now().getTime() + MORE_ITEMS_WAIT_MS))
    if ((await present(list.locator, iteration + 1, deadline)).met) list = await countItems()
    if (list.count <= iteration && iteration > 0 && iteration < known) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.LOCATOR_MISS,
        pageChanged: 'not-found',
        message: `Step "${step.id}" was at item ${iteration + 1} of ${known}, but the list shows only ${list.count} now; the run stops instead of leaving items out.`,
      }
    }
  }

  if (list.count === 0) {
    const what = JSON.stringify(each[0] ?? '')
    if (page > 1) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.LOCATOR_MISS,
        pageChanged: 'not-found',
        message: `Step "${step.id}" found no items for ${what} on result page ${page}; the run stops instead of leaving pages out.`,
      }
    }
    const answer = ctx.doc.cases?.nothingFound
    if (answer === 'succeed_empty') return nothingFoundOutcome(ctx, `Step "${step.id}" found no items for ${what};`)
    if (answer === 'ask') return casesPauseOutcome(nothingFoundAskQuestion(what))
    return {
      kind: 'failed',
      code: FAILURE_CODES.LOCATOR_MISS,
      pageChanged: 'not-found',
      message: `Step "${step.id}" found no items for ${what}; the run stops for repair instead of guessing.`,
    }
  }

  const limit = Math.min(maxIterations, ctx.eachLimit ?? maxIterations)
  // Items an earlier successful run did. A test run, trial or replay does not look: it does every item.
  let known: ReadonlySet<string> | undefined
  if (step.skipKnown === true && ctx.diagnostic !== true && ctx.eachLimit === undefined) {
    const memory = ctx.adapter.doneItems
    if (memory === undefined || memory === null) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.SEEN_ITEMS_UNAVAILABLE,
        message: `Step "${step.id}" skips items done before, but this device keeps no memory of them; the run cannot continue.`,
      }
    }
    known = await memory.load(ctx.workflowId)
  }

  // Items done earlier are passed over by what they are, not where they stand.
  let at = iteration
  let identities: Array<{ id: string; link?: string }> | undefined
  while (progress !== undefined) {
    const read = await session.readItemIdentities(each).catch(() => null)
    const found = read !== null && read.matched ? identitiesFor(ctx, read) : undefined
    identities = found !== undefined && found.length === list.count ? found : undefined
    if (identities === undefined) {
      if (known !== undefined) ctx.logger.warn('the items could not be told apart, so none was skipped as done before')
      break
    }
    const done = new Set(progress.done)
    const from = at
    let remembered = 0
    while (at < list.count && identities[at] !== undefined) {
      const id = (identities[at] as { id: string }).id
      if (!done.has(id)) {
        if (known?.has(id) !== true) break
        remembered += 1
      }
      at += 1
    }
    if (at > from) progress = { ...progress, skipped: progress.skipped + (at - from) }
    // Only items done before so far: a list that fills in slowly may still hold new ones below them.
    if (remembered === 0 || at < list.count || at >= limit) break
    const later = new Date(Math.min(ctx.deadline.getTime(), ctx.now().getTime() + MORE_ITEMS_WAIT_MS))
    if (!(await present(list.locator, list.count + 1, later)).met) break
    const grown = await countItems()
    if (grown.count <= list.count) break
    list = grown
  }

  if (at >= list.count) {
    if (step.pages === undefined) {
      ctx.logger.note(`did ${at} item${at === 1 ? '' : 's'} of the list`)
      return endOfList(ctx, step, progress)
    }
    return withProgress(await nextResultPage(ctx, step, session, frame, at), progress, ctx, step)
  }
  if (at >= limit) {
    ctx.logger.warn(`stopped after ${at} item${at === 1 ? '' : 's'}${page > 1 ? ' on this result page' : ''}, the most this run does; the list has ${list.count}`)
    if (step.pages === undefined) return endOfList(ctx, step, progress)
    return withProgress(await nextResultPage(ctx, step, session, frame, at), progress, ctx, step)
  }
  // Between items: not before the first one of this level, not right after a page turn, not before a retry that waited already.
  if (frame !== undefined && frame.abort !== 'redo' && !(at === 0 && page > 1)) {
    const waiting = pauseOutcome(ctx, step, 'items', `item:${page}:${at}`)
    if (waiting !== null) return waiting
  }
  ctx.logger.note(`item ${at + 1} of ${list.count}${page > 1 ? ` on result page ${page}` : ''}`)
  const pageUrl = withoutFragment(await session.currentUrl())
  // Nothing an item read may reach the next one: the repeated steps' variables start empty.
  const cleared: Record<string, string> = {}
  for (const name of bodyVariables(ctx, step)) cleared[name] = ''
  const keepPages = step.pages !== undefined || (frame?.page ?? 1) > 1
  const visited = keepPages ? (frame?.visited ?? [pageUrl]) : [pageUrl]
  const current = identities?.[at]
  const again = frame?.abort === 'redo'
  return {
    kind: 'jump',
    stepId: step.steps[0] ?? '',
    loop: {
      loopStepId: step.id,
      iteration: at,
      bodyIds: [...step.steps],
      bodyPos: 0,
      items: Array.from({ length: list.count }, (_, index) => String(index + 1)),
      overVar: null,
      ...(frame?.optionalReads !== undefined ? { optionalReads: frame.optionalReads } : {}),
      ...(keepPages ? { page, itemsBefore: frame?.itemsBefore ?? 0, visited, sawPager: frame?.sawPager === true } : {}),
      ...(progress !== undefined && current !== undefined
        ? {
            currentId: current.id,
            ...(current.link !== undefined ? { currentLink: current.link } : {}),
            attempt: again ? (frame?.attempt ?? 0) : 0,
            rowMarks: ctx.rowCounts ?? {},
            ...(ctx.doneCount !== undefined && ctx.doneCount > 0 ? { doneMark: ctx.doneCount } : {}),
          }
        : {}),
    },
    setVars: { ...cleared, [`${step.id}_item`]: String(at + 1), [`${step.id}_page_url`]: pageUrl },
    pause: null,
    openedItem: true,
    ...(progress !== undefined ? { progress: { ...progress, pageUrls: visited.map(withoutFragment), retryAt: undefined } } : {}),
  }
}

/** Carries the progress through the page turn: the pages known, the passed-over items, and the end of the list. */
function withProgress(outcome: StepOutcome, progress: ItemProgress | undefined, ctx: StepContext, step: Extract<WorkflowStep, { type: 'loop' }>): StepOutcome {
  if (progress === undefined) return outcome
  if (outcome.kind === 'passed') return endOfList(ctx, step, progress)
  if (outcome.kind === 'jump') return { ...outcome, progress: { ...progress, pageUrls: outcome.loop?.visited ?? progress.pageUrls } }
  return outcome
}

async function loopExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'loop') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `loop executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  const maxIterations = step.maxIterations
  if (maxIterations === undefined) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Loop step "${step.id}" declares no maxIterations cap; an unbounded loop must not run.`,
    }
  }
  const bodyId = step.steps[0]
  if (bodyId === undefined) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Loop step "${step.id}" declares an empty body.`,
    }
  }

  if (step.each !== undefined) return eachItemExecutor(ctx, step, step.each, maxIterations)

  const frame = ctx.loopFrame
  const mine = frame !== undefined && frame.loopStepId === step.id
  const iteration = mine ? frame.iteration : 0

  let items: string[] | null = null
  let condition: boolean
  if (step.over !== undefined) {
    if (mine && frame.items !== null) {
      items = frame.items
      condition = iteration < items.length
    } else {
      const raw = ctx.values[step.over]
      if (raw === undefined) {
        return {
          kind: 'failed',
          code: FAILURE_CODES.STEP_FAILED,
          message: `Loop step "${step.id}" iterates over "${step.over}", which has no value at this point in the run.`,
        }
      }
      const parsed = parseItems(step.id, step.over, raw)
      if (!parsed.ok) return parsed.outcome
      items = parsed.items
      condition = iteration < items.length
    }
  } else if (step.while !== undefined) {
    const left = interpolatedOperand(ctx, 'left', step.while.left)
    if (!left.ok) return left.outcome
    const right = interpolatedOperand(ctx, 'right', step.while.right)
    if (!right.ok) return right.outcome
    condition = evalCompare(left.value, right.value, step.while.op)
  } else {
    condition = iteration < 1
  }

  if (!condition) {
    ctx.logger.note(`loop finished after ${iteration} iteration${iteration === 1 ? '' : 's'}`)
    return { kind: 'passed' }
  }
  if (iteration >= maxIterations) {
    return {
      kind: 'failed',
      code: FAILURE_CODES.ITERATION_CAP,
      message: `Loop step "${step.id}" wanted iteration ${iteration + 1} beyond its maxIterations cap of ${maxIterations}; the run stops instead of looping without end.`,
    }
  }

  const nextFrame: LoopFrame = {
    loopStepId: step.id,
    iteration,
    bodyIds: [...step.steps],
    bodyPos: 0,
    items,
    overVar: step.over ?? null,
  }
  const setVars = items !== null ? { [`${step.id}_item`]: items[iteration] ?? '' } : undefined
  return { kind: 'jump', stepId: bodyId, loop: nextFrame, setVars }
}

registerExecutor('loop', loopExecutor)

/**
 * output: produce a record in the run state's `outputs`. The real file
 * saver (local_file) and the notice delivery (email_notice) are the
 * extension's job (task group 7); here the step only records WHAT to
 * deliver, with interpolated path/subject.
 */
async function outputExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'output') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `output executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  let path: string | undefined
  let subject: string | undefined
  if (step.kind === 'local_file') {
    if (step.path === undefined) {
      return {
        kind: 'failed',
        code: FAILURE_CODES.STEP_FAILED,
        message: `Step "${step.id}" produces a local file but declares no path.`,
      }
    }
    const resolved = interpolateOr(step.path, ctx.values)
    if (!resolved.ok) {
      return {
        kind: 'failed',
        code: resolved.error.code,
        message: `Step "${step.id}" has an unresolvable placeholder in its path: ${resolved.error.message}`,
      }
    }
    path = resolved.value
  } else if (step.subject !== undefined) {
    const resolved = interpolateOr(step.subject, ctx.values)
    if (!resolved.ok) {
      return {
        kind: 'failed',
        code: resolved.error.code,
        message: `Step "${step.id}" has an unresolvable placeholder in its subject: ${resolved.error.message}`,
      }
    }
    subject = resolved.value
  }

  const record: RunOutput = { stepId: step.id, kind: step.kind, createdAtIso: ctx.now().toISOString() }
  if (path !== undefined) record.path = path
  if (subject !== undefined) record.subject = subject
  ctx.logger.note(`output recorded (${step.kind})`)
  return { kind: 'passed', output: record }
}

registerExecutor('output', outputExecutor)

/**
 * ask_human: pause the run as `ask-human` with the question recorded on
 * `waiting` for the side panel. Resuming past this step is the HOST's move
 * (it records the user's answer, advances `stepIndex` and delivers
 * `resume` — the machine re-executes whatever step is next).
 */
async function askHumanExecutor(ctx: StepContext): Promise<StepOutcome> {
  const step = ctx.step
  if (step.type !== 'ask_human') {
    return { kind: 'failed', code: FAILURE_CODES.STEP_FAILED, message: `ask_human executor invoked for step "${step.id}" of type "${step.type}"` }
  }
  return { kind: 'pause', reason: 'question', message: step.question, waitingMessage: step.question }
}

registerExecutor('ask_human', askHumanExecutor)

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

export interface MachineOptions {
  /** Injected clock — the engine has no time source of its own. */
  now: () => Date
  /**
   * add-repair-flow fix (regression 1): true on DIAGNOSTIC runs — the
   * extension's recording/case-gate replays, drafting self-tests and
   * readiness trials. Those runs deliberately execute a BROKEN version to
   * produce a failing verdict, so a page-changed-classified failure there
   * must take the OLD pipeline path exactly (applyFailure →
   * failed-and-notified per onFailure; `brokenPage` → the immediate
   * failRun-with-pause) and NEVER the repair wait — a diagnostic run waiting
   * as `ask-human`/`page-changed` would pend its verdict forever (a gate
   * replay's verdict, a self-test's report) and pin the approval screen's
   * Approve button shut. Absent/false: the repair wait applies as usual.
   */
  diagnostic?: boolean
  /**
   * True while the computer has no connection. A pause for a page that did
   * not load then waits for it to come back and counts no attempt. Injected
   * by the host: the engine reads no browser state.
   */
  isOffline?: () => boolean
  /** Random numbers in [0, 1) for the length of a pause (default: Math.random). */
  random?: () => number
}

function assertTransition(from: RunState['status'], to: RunState['status'], what: string): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal run-state transition ${from} → ${to} (${what}); the host drove the machine wrongly.`)
  }
}

function failRun(state: RunState, failure: { code: string; stepId?: string; message: string }, opts?: { pauseSchedule?: boolean }): RunState {
  assertTransition(state.status, 'failed-and-notified', `failure ${failure.code}`)
  return {
    ...state,
    status: 'failed-and-notified',
    failure,
    waiting: undefined,
    // Task 2.4: the flag rides ONLY the step-failure-after-retry path (see
    // `applyFailure`); the watchdog, refusals and interruptions finalize
    // through the two-argument form and never set it.
    ...(opts?.pauseSchedule === true ? { pauseSchedule: true as const } : {}),
  }
}

/**
 * Moves the run into a waiting status. `message` carries the question or
 * failure context for the side panel; `flags.severalAsk` marks the item
 * step's `several: "ask"` pause (add-readiness-check task 2.3) — the resume
 * reads it to continue on the user's activated element. `origin` (add-soak-
 * evidence-report task 1.1) is the waiting page's scheme + host, resolved by
 * the CALLER (which holds the session) and undefined when no page could be
 * read — the backend stores the wait without a site in that case.
 */
function waitForUser(state: RunState, reason: WaitingReason, stepId: string, now: () => Date, message?: string, flags?: { severalAsk?: true }, origin?: string): RunState {
  const to: RunState['status'] = reason === 'sign-in' ? 'sign-in-requested' : 'ask-human'
  assertTransition(state.status, to, `pause ${reason}`)
  return {
    ...state,
    status: to,
    waiting: {
      reason,
      stepId,
      sinceIso: now().toISOString(),
      ...(message !== undefined ? { message } : {}),
      ...(flags !== undefined ? flags : {}),
      ...(origin !== undefined ? { origin } : {}),
    },
  }
}

/**
 * The waiting entry's site origin (add-soak-evidence-report task 1.1,
 * design decision 2): scheme + host of the page the step waited on — the
 * SAME page the step-log entries describe. Never a path, query or content.
 * Reads the executor's session (or the adapter's live one for the navigate
 * case, exactly like `detectSignInSignal`); undefined when nothing could be
 * read, so an unobservable page can never invent an origin.
 */
async function waitingOriginOf(ctx: StepContext): Promise<string | undefined> {
  let session = ctx.session
  if (session === null) {
    try {
      session = await ctx.adapter.currentSession()
    } catch {
      session = null
    }
  }
  if (session === null) return undefined
  try {
    const url = new URL(await session.currentUrl())
    return `${url.protocol}//${url.host}`
  } catch {
    return undefined
  }
}

function currentStep(doc: WorkflowDocument, state: RunState): WorkflowStep | undefined {
  return doc.steps[state.stepIndex]
}

/**
 * Appends a warning to the run log's LAST entry (the failed step) without
 * changing its `failed` status — the check did fail. Used to record the
 * sign-in signal that justified a waiting transition (task 6.1).
 */
function appendLogWarning(state: RunState, message: string): RunState {
  if (state.log.length === 0) return state
  const log = [...state.log]
  const last = log[log.length - 1]
  if (last === undefined) return state
  log[log.length - 1] = { ...last, warnings: [...(last.warnings ?? []), message] }
  return { ...state, log }
}

/**
 * The sign-in signal of the failed step's page (task 6.1, design.md
 * decision 10). Two signals count:
 *
 * 1. THE TAB LEFT THE WORKFLOW'S SITES (computed here, engine-side): the
 *    failed check's current URL sits outside the doc's declared domains —
 *    the SSO-redirect case. The signal is present even without a form,
 *    naming the left-to host. Reuses the boundary helpers (no host matching
 *    re-implemented). An unparseable URL is NOT treated as left-sites (it is
 *    a broken situation, reported as such), and a probe failure reports
 *    absent — the honest answer when nothing could be observed.
 * 2. THE FORM SIGNAL: the session's own probe (password field, autocomplete
 *    hints — adapters implement the heuristic; soak-tunable).
 */
async function detectSignInSignal(ctx: StepContext, doc: WorkflowDocument): Promise<SignInSignal> {
  // The session may not be handed to the executor (navigate opens its own):
  // the just-opened session is the adapter's live one either way.
  let session = ctx.session
  if (session === null) {
    try {
      session = await ctx.adapter.currentSession()
    } catch {
      session = null
    }
  }
  if (session === null) return { present: false, detail: 'no open page to probe' }
  try {
    const url = await session.currentUrl()
    const allowed = checkUrlAllowed(url, doc.permissions.domains)
    if (!allowed.allowed && allowed.host !== '') {
      return { present: true, detail: `the tab left the workflow's sites for "${allowed.host}"` }
    }
  } catch {
    return { present: false, detail: 'the page URL could not be read' }
  }
  try {
    return await session.hasSignInSignal()
  } catch {
    return { present: false, detail: 'the sign-in signal probe failed' }
  }
}

/**
 * Applies a step failure through the `onFail` hook. `request_sign_in` and
 * `ask_human` turn the failure into a waiting state (the sign-in flow, task
 * group 6, or a side-panel question takes over); everything else ends the
 * run as failed-and-notified naming the step. Called only when the retry
 * policy (see `retryEligible`) is spent or not applicable.
 *
 * The sign-in branch is SIGNAL-GATED (task 6.1): a present sign-in signal
 * (form on the page, or the tab having left the workflow's sites) pauses the
 * run as `sign-in-requested` with the signal recorded in the log; WITHOUT a
 * signal the run ends `failed-and-notified` with `BROKEN_PAGE` — a broken
 * page must not raise a sign-in request.
 *
 * Failure policy (task 2.4, design decision 7): THIS is the
 * step-failure-after-`onFail`-and-retry path, so a run finalized here
 * carries `pauseSchedule: true` when the workflow declares
 * `onFailure.then: "pause_and_notify"` (`stop` / absent leave it unset).
 * The interpreter only surfaces the flag — pausing the schedule is the
 * host's move.
 */
async function applyFailure(
  state: RunState,
  doc: WorkflowDocument,
  outcome: { code: string; message: string },
  now: () => Date,
  ctx: StepContext,
): Promise<RunState> {
  const step = currentStep(doc, state)
  const onFail = step !== undefined && 'onFail' in step ? step.onFail : undefined
  const stepId = step?.id
  const pauseSchedule = doc.onFailure?.then === 'pause_and_notify'
  if (onFail === 'request_sign_in') {
    const signal = await detectSignInSignal(ctx, doc)
    if (signal.present) {
      const origin = await waitingOriginOf(ctx)
      const waited = waitForUser(state, 'sign-in', stepId ?? '', now, undefined, undefined, origin)
      return appendLogWarning(waited, `sign-in signal detected: ${signal.detail ?? 'a sign-in form'}`)
    }
    return failRun(state, {
      code: FAILURE_CODES.BROKEN_PAGE,
      stepId,
      message: `${outcome.message}; the page shows no sign-in form either, so the run reports a broken page instead of asking the user to sign in.`,
    }, { pauseSchedule })
  }
  if (onFail === 'ask_human') {
    return waitForUser(state, 'question', stepId ?? '', now, outcome.message, undefined, await waitingOriginOf(ctx))
  }
  return failRun(state, { code: outcome.code, stepId, message: outcome.message }, { pauseSchedule })
}

// ---------------------------------------------------------------------------
// Retry policy (task 3.7)
// ---------------------------------------------------------------------------

/**
 * Failure kinds a retry may answer: a locator that stopped matching, an
 * expected result that did not hold (the in-page wait timeout included).
 * Refusals, watchdog deadlines and interruptions are NOT retryable — the
 * problem is not the page, so running the step again cannot help.
 */
const RETRYABLE_FAILURE_CODES: ReadonlySet<string> = new Set([
  FAILURE_CODES.LOCATOR_MISS,
  FAILURE_CODES.EXPECT_MISMATCH,
])

/** True when `step` is read-only in the retry sense: non-acting types, or acting types with `effect: "read"`. */
function isReadOnlyStep(step: WorkflowStep): boolean {
  if (!(ACTING_STEP_TYPES as readonly string[]).includes(step.type)) return true
  return 'effect' in step && step.effect === 'read'
}

/**
 * True when a failed step must re-run instead of failing the run: the
 * workflow declares retries, the failure kind is retryable, the step is
 * read-only, and the per-step retry budget is not spent. `state.stepRetry`
 * counts the retries already made for the CURRENT step.
 */
function retryEligible(state: RunState, doc: WorkflowDocument, failedCode: string): boolean {
  const policy = doc.onFailure?.retry ?? 0
  if (policy <= 0) return false
  if (!RETRYABLE_FAILURE_CODES.has(failedCode)) return false
  const step = currentStep(doc, state)
  if (step === undefined || !isReadOnlyStep(step)) return false
  const attempts = state.stepRetry?.stepId === step.id ? state.stepRetry.attempt : 0
  return attempts < policy
}

/** Appends the step's log entry; warnings upgrade a pass to `warned`. */
function withLogEntry(state: RunState, entry: RunState['log'][number]): RunState {
  return { ...state, log: [...state.log, entry] }
}

class LoggerRecorder implements StepLogger {
  readonly checks: CheckResult[] = []
  readonly warnings: string[] = []
  readonly notes: string[] = []
  locator: string | undefined
  /** add-repair-flow (task 1.1): the matched element's semantic identity, when reported. Regression-2 fix: each half independent. */
  matched: { role?: string; name?: string } | undefined
  check(result: CheckResult): void {
    this.checks.push(result)
  }
  warn(message: string): void {
    this.warnings.push(message)
  }
  note(message: string): void {
    this.notes.push(message)
  }
  matchedLocator(locator: string, matched?: { role?: string; name?: string }): void {
    this.locator = locator
    this.matched = matched
  }
}

/**
 * add-repair-flow (task 1.2): the page-changed WAIT — a classified failure
 * pauses the run `ask-human` with reason `page-changed` instead of ending it
 * failed-and-notified, so the side panel can offer a repair on the kept-open
 * automation tab. Takes precedence over the step's `onFail` and the
 * workflow's `onFailure.then` policies (a not-found beats a
 * pause_and_notify failure policy — the repair offer REPLACES the failure
 * notice). The failure context rides the WAITING state's `failure` with
 * `pageChanged` naming the kind — device-side only (the wire mapping never
 * serializes `failure`), so the host and panel know what to offer.
 * `list-missing` keeps decision 5's forced schedule pause ON THE WAIT (the
 * watch baseline requires "pause for repair"; the host pauses through the
 * same path a broken-page FAIL used). `origin` is the waiting page's
 * scheme + host (add-soak-evidence-report task 1.1), resolved by the caller.
 */
function waitForPageChangedRepair(
  state: RunState,
  stepId: string,
  outcome: { code: string; message: string; pageChanged: 'not-found' | 'ambiguous' | 'list-missing' },
  now: () => Date,
  origin?: string,
): RunState {
  const waited = waitForUser(state, 'page-changed', stepId, now, outcome.message, undefined, origin)
  return {
    ...waited,
    failure: { code: outcome.code, stepId, message: outcome.message, pageChanged: outcome.pageChanged },
    ...(outcome.pageChanged === 'list-missing' ? { pauseSchedule: true as const } : {}),
  }
}

/** Budget of consecutive executor-returned jumps before a pure branch cycle ends the run. */
const MAX_CONSECUTIVE_JUMPS = 1000

/** The step with `nth={{…}}|…` targets naming the current item's number; every other target as it is. */
function withCurrentItem(step: WorkflowStep, values: Record<string, string>): WorkflowStep {
  if (!('target' in step) || step.target === undefined) return step
  const locators = step.target.locators.map((locator) => {
    const item = parseItemLocator(locator)
    if (item === null) return locator
    const position = interpolateOr(item.position, values)
    return position.ok ? `nth=${position.value}|${item.list}` : locator
  })
  return { ...step, target: { ...step.target, locators } } as WorkflowStep
}

/**
 * Executes the step at `state.stepIndex` and returns the advanced state:
 * stepIndex+1 with the outcome applied, a jump to another step, a waiting
 * status, a terminal failure, a retry of the same step, `succeeded`
 * when the last step passed — or `succeeded` early with
 * `nothingFound: true` when the item step found nothing under
 * `cases.nothingFound: "succeed_empty"` (add-readiness-check task 2.2).
 * `opts.continueAfterAsk` re-enters a step whose `several: "ask"` pause the
 * user answered (task 2.3).
 */
/**
 * A step failed inside one item of a long repeat. A short problem waits and
 * tries the same item again (30 s, 2 min, 10 min; offline waits without
 * counting); something not found or a failed check sets the item aside; the
 * rest (and too many failures) end the run as before. Null: not for here.
 */
function handleItemFailure(
  state: RunState,
  doc: WorkflowDocument,
  step: WorkflowStep,
  outcome: Extract<StepOutcome, { kind: 'failed' }>,
  now: () => Date,
  isOffline: (() => boolean) | undefined,
  origin: string | undefined,
): RunState | null {
  const frame = state.loop
  const progress = frame === undefined ? undefined : progressOf(state, frame.loopStepId)
  // A test run keeps no progress, but an item that leads off the sites is no fault of the workflow there either.
  if (state.eachLimit !== undefined) return outcome.itemOnly === true ? skipInTestRun(state, doc, step) : null
  if (frame === undefined || frame.currentId === undefined || progress === undefined) return null
  // The progress of THIS repeat goes back where it belongs (an inner repeat keeps its own).
  const put = (base: RunState, level: ItemProgress): RunState => withProgressOf(doc, base, level)
  if (!frame.bodyIds.includes(step.id)) return null
  // Opening an item's address is a page load: a failed check there is tried again, as after `navigate`.
  const stepType = step.type === 'click' && step.open === 'address' ? 'navigate' : step.type
  const kind = outcome.itemOnly === true ? 'aside' : classifyItemFailure({ code: outcome.code, stepType, ...(outcome.pauseSchedule === true ? { pauseSchedule: true } : {}) })
  if (kind === 'ends-run') return null
  const loopIndex = stepIndexById(doc, frame.loopStepId)
  if (loopIndex === undefined) return null
  const lastId = frame.bodyIds[frame.bodyIds.length - 1] ?? ''
  const lastIndex = stepIndexById(doc, lastId)
  const lastStep = lastIndex === undefined ? undefined : doc.steps[lastIndex]
  const isBack = step.id === lastId
  const retrying = frame.retryOf !== undefined
  const attempt = frame.attempt ?? 0
  const rows = trimRows(state.collectPending, frame.rowMarks)
  // Likewise the inner items it finished: they are not remembered without it.
  const items = state.donePending?.slice(0, frame.doneMark ?? 0)
  // Back to the list (when the steps end by going there), then on with the next item or this one again.
  const leave = (mode: 'redo' | 'aside', next: { progress: ItemProgress; attempt: number }): RunState => {
    if (lastStep?.type === 'navigate' && lastIndex !== undefined && !isBack) {
      return { ...put(state, next.progress), collectPending: rows, donePending: items, stepIndex: lastIndex, loop: { ...frame, bodyPos: frame.bodyIds.length - 1, abort: mode, attempt: next.attempt } }
    }
    return {
      ...put(state, next.progress),
      collectPending: rows,
      donePending: items,
      stepIndex: loopIndex,
      loop: { ...frame, iteration: mode === 'aside' ? frame.iteration + 1 : frame.iteration, bodyPos: 0, abort: mode, attempt: next.attempt },
    }
  }

  if (kind === 'transient' && !retrying && attempt < ITEM_RETRY_PAUSES_MS.length) {
    const offline = isOffline?.() === true
    const pause = offline ? 60_000 : (ITEM_RETRY_PAUSES_MS[attempt] ?? 600_000)
    const waiting: ItemProgress = {
      ...progress,
      retryAt: new Date(now().getTime() + pause).toISOString(),
      ...(offline ? { waitingOnline: true as const } : { waitingOnline: undefined }),
    }
    const nextAttempt = offline ? attempt : attempt + 1
    // The way back itself failed: it is the step tried again.
    if (isBack) return { ...put(state, waiting), loop: { ...frame, attempt: nextAttempt } }
    return leave('redo', { progress: waiting, attempt: nextAttempt })
  }
  // The way back cannot be skipped: without it the list is not there for the next item.
  if (isBack) return null

  const item: AsideItem = {
    id: frame.currentId,
    ...(frame.currentLink !== undefined ? { link: frame.currentLink } : {}),
    reason: outcome.message.slice(0, 300),
    reasonKind: kind === 'transient' ? 'transient' : 'aside',
    attempts: attempt,
    pageUrl: progress.pageUrls[progress.pageUrls.length - 1] ?? '',
    ...(retrying ? { retried: true as const } : {}),
  }
  if (retrying) {
    const after: ItemProgress = { ...progress, aside: progress.aside.filter((candidate) => candidate.id !== item.id), leftOut: [...progress.leftOut, item], retryAt: undefined }
    // Back to the loop step: the next set-aside item, or the end.
    return { ...put(state, after), collectPending: rows, donePending: items, stepIndex: loopIndex, loop: undefined }
  }
  const failedProgress: ItemProgress = {
    ...progress,
    aside: [...progress.aside, item],
    tried: progress.tried + 1,
    failed: progress.failed + 1,
    failStreak: progress.failStreak + 1,
    retryAt: undefined,
    waitingOnline: undefined,
  }
  if (tooManyFailures(failedProgress)) {
    // The items of that last row of failures are not "set aside": a continued or repaired job does them.
    const streak = failedProgress.failStreak >= 5 ? failedProgress.failStreak : Math.min(failedProgress.failStreak, failedProgress.aside.length)
    const stopped: ItemProgress = { ...failedProgress, aside: failedProgress.aside.slice(0, Math.max(0, failedProgress.aside.length - streak)) }
    const stoppedState: RunState = { ...put(state, stopped), collectPending: rows, donePending: items, loop: undefined, outerLoops: undefined }
    const doneCount = stopped.done.length
    if (kind === 'aside' && outcome.itemOnly !== true) {
      return waitForPageChangedRepair(stoppedState, step.id, {
        code: outcome.code,
        message: `${streak} items in a row failed because "${step.id}" found nothing it needs; the site has probably changed. ${doneCount} items are done and the job can be continued after the repair.`,
        pageChanged: outcome.pageChanged ?? 'not-found',
      }, now, origin)
    }
    return failRun(stoppedState, {
      code: FAILURE_CODES.ITEMS_FAILING,
      stepId: step.id,
      message: `${failedProgress.failed} of ${failedProgress.tried} items failed, ${streak} in a row (${outcome.itemOnly === true ? 'their addresses are outside the declared sites' : 'the page did not load or did not answer'}); ${doneCount} items are done and the job can be continued.`,
    })
  }
  return leave('aside', { progress: failedProgress, attempt: 0 })
}

/** Leaves the item of a test run and goes on with the next one; the log says why, without failing the test. */
function skipInTestRun(state: RunState, doc: WorkflowDocument, step: WorkflowStep): RunState | null {
  const frame = state.loop
  if (frame === undefined || !frame.bodyIds.includes(step.id)) return null
  const lastId = frame.bodyIds[frame.bodyIds.length - 1] ?? ''
  const lastIndex = stepIndexById(doc, lastId)
  const loopIndex = stepIndexById(doc, frame.loopStepId)
  if (lastIndex === undefined || loopIndex === undefined || step.id === lastId) return null
  const failed = state.log[state.log.length - 1]
  const log = failed === undefined ? state.log : [...state.log.slice(0, -1), { ...failed, status: 'warned' as const, warnings: [...(failed.warnings ?? []), 'this item leads outside the declared sites, so it was skipped'] }]
  // The steps end by going back to the list: do that first.
  if (doc.steps[lastIndex]?.type === 'navigate') return { ...state, log, stepIndex: lastIndex, loop: { ...frame, bodyPos: frame.bodyIds.length - 1, abort: 'aside' } }
  return { ...state, log, stepIndex: loopIndex, loop: { ...frame, iteration: frame.iteration + 1, bodyPos: 0, abort: 'aside' } }
}

async function runCurrentStep(
  state: RunState,
  doc: WorkflowDocument,
  adapter: PageAdapter,
  now: () => Date,
  opts?: { continueAfterAsk?: boolean; diagnostic?: boolean; isOffline?: () => boolean; random?: () => number },
): Promise<RunState> {
  const step = currentStep(doc, state)
  if (step === undefined) {
    // Steps exhausted without the eager flip (host kept driving); the run
    // is done.
    assertTransition(state.status, 'succeeded', 'end of steps')
    return { ...state, status: 'succeeded' }
  }

  const executor = getExecutor(step.type)
  if (executor === undefined) {
    // Prechecks refuse unimplemented types before the first step; reaching
    // here means the registry and prechecks disagree.
    return failRun(state, {
      code: FAILURE_CODES.EXECUTOR_MISSING,
      stepId: step.id,
      message: `Step "${step.id}" (${step.type}) has no executor registered; the run cannot continue.`,
    })
  }

  const startedAt = now().toISOString()
  const deadline = new Date(now().getTime() + stepTimeoutMs(step))
  const logger = new LoggerRecorder()
  // A restarted worker has a new adapter: bring the run's tab back to the front of it.
  if (state.activeTab !== undefined && state.activeTab !== MAIN_TAB && step.type !== 'tab') {
    const there = await adapter.switchTab(state.activeTab)
    if (there === null) {
      return failRun(state, {
        code: FAILURE_CODES.TAB_LOST,
        stepId: step.id,
        message: `Step "${step.id}" needs the tab "${state.activeTab}", which is not open.`,
      })
    }
  }
  const ctx: StepContext = {
    doc,
    step: withCurrentItem(step, { ...state.resolvedInputs, ...state.vars }),
    stepIndex: state.stepIndex,
    session: step.type === 'navigate' ? null : await adapter.currentSession(),
    values: { ...state.resolvedInputs, ...state.vars },
    resolvedInputs: state.resolvedInputs,
    deadline,
    adapter,
    logger,
    now,
    workflowId: state.workflowId,
    ...(state.activeTab !== undefined ? { activeTab: state.activeTab } : {}),
    loopFrame: state.loop,
    random: opts?.random ?? Math.random,
    ...(opts?.diagnostic === true || state.eachLimit !== undefined ? { diagnostic: true } : {}),
    ...(state.pause !== undefined ? { pause: state.pause } : {}),
    ...(step.type === 'loop' && enclosingOf(state, step.id)?.frame.currentId !== undefined ? { parentId: enclosingOf(state, step.id)?.frame.currentId } : {}),
    ...(state.eachLimit !== undefined ? { eachLimit: state.eachLimit } : {}),
    ...(state.eachLimit === undefined ? ((): { progress?: ItemProgress } => {
      const mine = step.type === 'loop' ? progressOf(state, step.id) : state.progress
      return mine !== undefined ? { progress: mine } : {}
    })() : {}),
    rowCounts: rowMarksOf(state.collectPending),
    doneCount: state.donePending?.length ?? 0,
    ...(state.openingAddress?.stepId === step.id ? { openingAddress: state.openingAddress.url } : {}),
    ...(state.runDate !== undefined ? { runDate: state.runDate } : {}),
    freshVisit: state.log.length > 0 && state.log[state.log.length - 1]?.stepId !== step.id,
    ...(opts?.continueAfterAsk === true ? { continueAfterAsk: true } : {}),
  }

  let outcome: StepOutcome
  try {
    outcome = await executor(ctx)
  } catch (e) {
    outcome = e instanceof PaymentButtonError ? {
      kind: 'failed',
      code: FAILURE_CODES.PAYMENT_BUTTON,
      message: `Step "${step.id}" would press “${e.buttonName}”, which is a payment button. WebChores never presses payment buttons, so nothing was clicked and the run stopped.`,
    } : {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Step "${step.id}" threw: ${e instanceof Error ? e.message : String(e)}`,
    }
  }

  // Only the last attempt's address is kept: any other step that ran forgets it.
  const opening = outcome.kind === 'failed' || outcome.kind === 'pause' ? outcome.opening : undefined
  if (opening !== undefined || state.openingAddress !== undefined) {
    state = { ...state, openingAddress: opening === undefined ? undefined : { stepId: step.id, url: opening } }
  }

  const endedAt = now().toISOString()
  const entry: RunState['log'][number] = {
    stepId: step.id,
    type: step.type,
    status: 'passed',
    startedAt,
    endedAt,
  }
  if (logger.locator !== undefined) entry.locatorMatched = logger.locator
  // add-repair-flow (task 1.1): the matched element's role + accessible name
  // ride the entry next to the locator string — semantic identity only,
  // never page content (the repair flow's self-apply compares them).
  // Regression-2 fix: the halves are independent — a matched row logs its
  // role (`row`) and NO name; a control logs both.
  if (logger.matched?.role !== undefined) entry.matchedRole = logger.matched.role
  if (logger.matched?.name !== undefined) entry.matchedName = logger.matched.name
  if (logger.checks.length > 0) entry.checkResults = logger.checks
  if (logger.warnings.length > 0) {
    entry.warnings = logger.warnings
    entry.status = 'warned'
  }
  if (logger.notes.length > 0) entry.warnings = [...(entry.warnings ?? []), ...logger.notes]
  // add-soak-evidence-report (task 1.1): a download's structured capture
  // method rides the entry next to its "download method: …" note — the
  // backend's step_logs column and the per-site method table read THIS, not
  // the note text.
  if (outcome.kind === 'passed' && outcome.downloadMethod !== undefined) entry.captureMethod = outcome.downloadMethod
  // A retried attempt is annotated so the log shows per-attempt entries.
  const retriedAttempt = state.stepRetry?.stepId === step.id ? state.stepRetry.attempt : 0
  if (retriedAttempt > 0) {
    const policy = doc.onFailure?.retry ?? 0
    entry.warnings = [...(entry.warnings ?? []), `retry attempt ${retriedAttempt} of ${policy} after a retryable failure`]
    if (entry.status === 'passed') entry.status = 'warned'
  }

  // Nothing to fetch for ONE item of a list: the others still have theirs.
  if (outcome.kind === 'nothing-found' && state.loop !== undefined && step.type !== 'loop') {
    entry.outcome = 'nothing-found'
    outcome = { kind: 'passed' }
  }

  if (outcome.kind === 'passed') {
    assertTransition(state.status, 'running', `step "${step.id}" passed`)
    // Loop-body routing (task 3.6): while a frame is active, a body step
    // hands control to the next body id, or — at the end of the body — back
    // to the loop step for the next condition evaluation. Anything else
    // leaves the declared body, so the loop exits.
    let frame = state.loop
    let outerStack = state.outerLoops
    // A repeat inside another one has ended: the outer item goes on behind it, as if its last step had passed.
    let bodyStepId = step.id
    let innerEnded = false
    if (step.type === 'loop') {
      const around = enclosingOf(state, step.id)
      if (around !== undefined) {
        innerEnded = true
        frame = { ...around.frame, bodyPos: around.frame.bodyIds.indexOf(step.id) + step.steps.length }
        bodyStepId = frame.bodyIds[frame.bodyPos] ?? step.id
        if (around.pushed) outerStack = (state.outerLoops ?? []).slice(0, -1)
      }
    }
    let nextLoop: LoopFrame | undefined = undefined
    let nextIndex = state.stepIndex + 1
    // The progress of the repeat whose item this step belongs to.
    const baseState: RunState = innerEnded ? withoutProgressOf(state, step.id) : state
    let itemProgress: ItemProgress | undefined =
      !innerEnded && step.type === 'loop' && outcome.progress !== undefined
        ? outcome.progress
        : frame !== undefined
          ? progressOf(baseState, frame.loopStepId) ?? baseState.progress
          : (outcome.progress ?? state.progress)
    let restartCount = state.restartCount
    let donePending = state.donePending
    // A finished loop goes on AFTER its body: the steps right behind it have run.
    if (step.type === 'loop') {
      while (step.steps.includes(doc.steps[nextIndex]?.id ?? '')) nextIndex += 1
    }
    // Paths (design decision 3 of add-condition-paths-tabs-and-google-files):
    // after the first path, or a condition with no other path, the run goes on
    // behind both. Computed from the document, so a resumed run needs no state.
    const flatNext = nextIndex
    nextIndex = stepAfterPath(doc, state.stepIndex, nextIndex)
    if (frame !== undefined && bodyStepId === frame.bodyIds[frame.bodyPos]) {
      let nextPos = frame.bodyPos + 1
      if (nextIndex !== flatNext) {
        const exitId = doc.steps[nextIndex]?.id
        const exitPos = exitId === undefined ? -1 : frame.bodyIds.indexOf(exitId)
        // Behind both paths: the next body step, or the end of the item when none is left.
        nextPos = exitPos >= 0 ? exitPos : frame.bodyIds.length
      }
      if (nextPos < frame.bodyIds.length) {
        const target = stepIndexById(doc, frame.bodyIds[nextPos] ?? '')
        if (target !== undefined) {
          nextLoop = { ...frame, bodyPos: nextPos }
          nextIndex = target
        }
      } else {
        const target = stepIndexById(doc, frame.loopStepId)
        if (target !== undefined) {
          // An item that is not given up on is done: it and its rows are kept together.
          if (frame.currentId !== undefined && itemProgress !== undefined && state.eachLimit === undefined && frame.abort === undefined) {
            const retried = frame.retryOf !== undefined
            itemProgress = {
              ...itemProgress,
              done: [...itemProgress.done, frame.currentId],
              aside: retried ? itemProgress.aside.filter((item) => item.id !== frame.retryOf) : itemProgress.aside,
              tried: retried ? itemProgress.tried : itemProgress.tried + 1,
              failStreak: 0,
              lastFinishedAt: now().toISOString(),
              retryAt: undefined,
              waitingOnline: undefined,
            }
            restartCount = 0
            const repeat = doc.steps.find((candidate) => candidate.id === frame.loopStepId)
            if (repeat?.type === 'loop' && repeat.skipKnown === true && opts?.diagnostic !== true) {
              donePending = [...(donePending ?? []), frame.currentId]
            }
          }
          nextLoop = {
            ...frame,
            iteration: frame.abort === 'redo' ? frame.iteration : frame.iteration + 1,
            bodyPos: 0,
            // What is kept now is what a restart must not take back.
            ...(frame.currentId !== undefined && frame.abort === undefined ? { rowMarks: rowMarksOf(state.collectPending) } : {}),
            ...(frame.currentId !== undefined && frame.abort === undefined && donePending !== undefined ? { doneMark: donePending.length } : {}),
          }
          nextIndex = target
        }
      }
    }
    if (outcome.optionalRead !== undefined && (nextLoop ?? frame) !== undefined) {
      const carried = (nextLoop ?? frame) as LoopFrame
      const seen = carried.optionalReads?.[outcome.optionalRead.stepId] ?? { present: 0, missing: 0 }
      nextLoop = {
        ...carried,
        optionalReads: {
          ...carried.optionalReads,
          [outcome.optionalRead.stepId]: outcome.optionalRead.missing
            ? { present: seen.present, missing: seen.missing + 1 }
            : { present: seen.present + 1, missing: seen.missing },
        },
      }
    }
    const vars = outcome.setVars !== undefined ? { ...state.vars, ...outcome.setVars } : state.vars
    const outputs = outcome.output !== undefined ? [...(state.outputs ?? []), outcome.output] : state.outputs
    const advanced: RunState = {
      ...baseState,
      stepIndex: nextIndex,
      vars,
      outputs,
      ...(outcome.activeTab !== undefined ? { activeTab: outcome.activeTab } : {}),
      loop: nextLoop,
      outerLoops: outerStack !== undefined && outerStack.length > 0 ? outerStack : undefined,
      pause: undefined,
      jumpCount: 0,
      stepRetry: undefined,
      restartCount,
      // The compare result rides the state until the run ends (design
      // decision 2): the host commits it only on the `succeeded` record.
      watchCommit: outcome.watchCommit ?? state.watchCommit,
      ...(donePending !== undefined ? { donePending } : {}),
      collectPending: outcome.collect !== undefined ? addCollected(state.collectPending, outcome.collect) : state.collectPending,
      log: [...state.log, entry],
    }
    // Values for a Google Sheet leave while the run goes on; a test run, a trial or a replay hands over none.
    const live = state.eachLimit === undefined && opts?.diagnostic !== true ? cellsFor(doc, step, outcome.setVars, outcome.collect, frame?.currentId ?? '') : []
    const withCells: RunState = live.length > 0 ? { ...advanced, cellsPending: [...(advanced.cellsPending ?? []), ...live] } : advanced
    const next = itemProgress !== undefined ? withProgressOf(doc, withCells, itemProgress) : withCells
    if (nextIndex >= doc.steps.length) {
      assertTransition('running', 'succeeded', 'end of steps')
      return { ...next, status: 'succeeded' }
    }
    return next
  }

  if (outcome.kind === 'jump') {
    const target = stepIndexById(doc, outcome.stepId)
    if (target === undefined) {
      entry.status = 'failed'
      return await applyFailure({ ...state, log: [...state.log, entry] }, doc, {
        code: FAILURE_CODES.STEP_FAILED,
        message: `Step "${step.id}" jumped to unknown step "${outcome.stepId}".`,
      }, now, ctx)
    }
    const jumps = (state.jumpCount ?? 0) + 1
    if (jumps > MAX_CONSECUTIVE_JUMPS) {
      entry.status = 'failed'
      return await applyFailure({ ...state, log: [...state.log, entry] }, doc, {
        code: FAILURE_CODES.BRANCH_CYCLE,
        message: `${MAX_CONSECUTIVE_JUMPS} consecutive jumps passed without a step executing; the run stops instead of cycling forever.`,
      }, now, ctx)
    }
    assertTransition(state.status, 'running', `step "${step.id}" jumped`)
    // Frame bookkeeping for the jump: an explicit frame wins; otherwise a
    // branch jumping to another body step repositions the frame, and a jump
    // outside the body exits the loop.
    let loop = state.loop
    let outerLoops = state.outerLoops
    if (outcome.stay === true) {
      // A pause: every frame stays as it is.
    } else if (outcome.loop !== undefined) {
      // A repeat inside another one starts: the frame around it goes on the stack.
      const around = step.type === 'loop' ? enclosingOf(state, step.id) : undefined
      if (around !== undefined && !around.pushed) outerLoops = [...(outerLoops ?? []), around.frame]
      loop = outcome.loop ?? undefined
    } else if (loop !== undefined) {
      const pos = loop.bodyIds.indexOf(outcome.stepId)
      loop = pos >= 0 ? { ...loop, bodyPos: pos } : undefined
    }
    const vars = outcome.setVars !== undefined ? { ...state.vars, ...outcome.setVars } : state.vars
    const opened = (state.itemsOpened ?? 0) + (outcome.openedItem === true ? 1 : 0)
    if (opened > MAX_ITEMS_OPENED) {
      entry.status = 'failed'
      const levels = [state.progress, ...(state.innerProgress ?? [])].filter((level): level is ItemProgress => level !== undefined)
      return await applyFailure({ ...state, log: [...state.log, entry] }, doc, {
        code: FAILURE_CODES.ITERATION_CAP,
        message: `The run opened more than ${MAX_ITEMS_OPENED} items in all its repeats (${levels.map((level) => `"${level.loopStepId}": ${level.done.length} done`).join(', ') || 'none done yet'}); it stops instead of going on without end.`,
      }, now, ctx)
    }
    const moved: RunState = {
      ...state,
      status: 'running',
      stepIndex: target,
      vars,
      loop,
      outerLoops: outerLoops !== undefined && outerLoops.length > 0 ? outerLoops : undefined,
      jumpCount: jumps,
      stepRetry: undefined,
      ...(outcome.pause !== undefined ? { pause: outcome.pause ?? undefined } : {}),
      ...(outcome.openedItem === true ? { itemsOpened: opened } : {}),
      log: [...state.log, entry],
    }
    return outcome.progress !== undefined && step.type === 'loop' ? withProgressOf(doc, moved, outcome.progress) : outcome.progress !== undefined ? { ...moved, progress: outcome.progress } : moved
  }

  if (outcome.kind === 'pause') {
    entry.status = 'skipped'
    const origin = await waitingOriginOf(ctx)
    const paused = waitForUser(state, outcome.reason, step.id, now, outcome.waitingMessage, outcome.severalAsk === true ? { severalAsk: true } : undefined, origin)
    return withLogEntry(paused, entry)
  }

  if (outcome.kind === 'nothing-found') {
    // add-readiness-check (task 2.2, design decision 2): `succeed_empty` is
    // a success WITH A NOTE, not a new terminal state — the run ends
    // `succeeded`, the step log entry carries `outcome: 'nothing-found'`
    // plus the pinned "Nothing to fetch this time" note (logged by the
    // executor path), no file was saved (the download never armed), and
    // `nothingFound: true` tells the host NOT to record the idempotency
    // key. Remaining steps do not run.
    entry.status = 'passed'
    entry.outcome = 'nothing-found'
    assertTransition(state.status, 'succeeded', 'nothing found (cases.nothingFound: succeed_empty)')
    return {
      ...state,
      status: 'succeeded',
      waiting: undefined,
      jumpCount: 0,
      stepRetry: undefined,
      log: [...state.log, entry],
      nothingFound: true,
    }
  }

  entry.status = 'failed'
  // add-repair-flow (task 1.2): a classified failure marks its step-log
  // entry `outcome: 'page-changed'` (the free-string field the backend
  // schema already accepts, same discipline as `outcome: 'nothing-found'`).
  // `status` stays 'failed' and the message rides state.failure /
  // waiting.message exactly like any failure — no page content in the entry.
  // Diagnostic runs (regression-1 fix) keep the marker too: the classification
  // field describes the step outcome, and the run below simply does not WAIT
  // on it — the minimal change that leaves non-diagnostic logs untouched.
  if (outcome.kind === 'failed' && outcome.pageChanged !== undefined) entry.outcome = 'page-changed'
  const failedState: RunState = { ...state, log: [...state.log, entry] }
  // One item of a long repeat failing does not end the job (design decision 14).
  if (outcome.kind === 'failed') {
    const handled = handleItemFailure(failedState, doc, step, outcome, now, opts?.isOffline, await waitingOriginOf(ctx))
    if (handled !== null) return handled
  }
  // add-watch-workflows (design decision 5): a BROKEN PAGE ends the run
  // HERE — no retry (the page will not fix itself inside this run), no
  // `onFail` detour (a missing list must not raise a sign-in request or a
  // question), and the schedule pauses whatever the workflow's
  // `onFailure.then` says, because the baseline requires "pause for repair".
  // DEFENSIVE (add-repair-flow task 1.2): every real broken-page outcome now
  // carries `pageChanged: 'list-missing'` and takes the WAIT branch below;
  // this branch stays for any `brokenPage` outcome that ever arrives
  // UNclassified, so the forced pause can never regress to a plain failRun.
  // Diagnostic runs (regression-1 fix) take THIS old path even when the
  // outcome arrives classified — a deliberately broken replay must end
  // failed-with-paused-schedule, never wait for a repair nobody will run.
  if (outcome.kind === 'failed' && outcome.code === FAILURE_CODES.PAYMENT_BUTTON) {
    // A refusal, not a problem to solve: no retry and no `onFail` detour.
    return failRun(failedState, { code: outcome.code, stepId: step.id, message: outcome.message }, { pauseSchedule: doc.onFailure?.then === 'pause_and_notify' })
  }
  if (outcome.kind === 'failed' && outcome.pauseSchedule === true) {
    // add-workflow-memory: the data has ended — no retry, no detour, and the
    // schedule pauses whatever `onFailure.then` says.
    return failRun(failedState, { code: outcome.code, stepId: step.id, message: outcome.message }, { pauseSchedule: true })
  }
  if (
    outcome.kind === 'failed' &&
    outcome.brokenPage === true &&
    (outcome.pageChanged === undefined || opts?.diagnostic === true)
  ) {
    return failRun(failedState, { code: outcome.code, stepId: step.id, message: outcome.message }, { pauseSchedule: true })
  }
  if (retryEligible(failedState, doc, outcome.code)) {
    const attempts = (failedState.stepRetry?.stepId === step.id ? failedState.stepRetry.attempt : 0) + 1
    return runCurrentStep({ ...failedState, stepRetry: { stepId: step.id, attempt: attempts } }, doc, adapter, now, {
      diagnostic: opts?.diagnostic,
      isOffline: opts?.isOffline,
      random: opts?.random,
    })
  }
  // add-repair-flow (task 1.2): retries are spent — a page-changed failure
  // WAITS for repair (reason `page-changed`) instead of failing the run.
  // The standing-answer interceptions already replaced the outcome before
  // this point (succeed_empty / several-ask), so they keep intercepting
  // first; every unclassified failure (expect mismatch, the sign-in probe's
  // BROKEN_PAGE report, file checks, refusals) continues through
  // `applyFailure` unchanged.
  // Regression-1 fix: a DIAGNOSTIC run (a replay / self-test deliberately
  // running a broken version to produce a failing verdict) never waits —
  // its classified failure falls through to `applyFailure`, the exact
  // pre-task-1.2 path (failed-and-notified per onFailure).
  const classified =
    outcome.kind === 'failed' && outcome.pageChanged !== undefined && opts?.diagnostic !== true
      ? { code: outcome.code, message: outcome.message, pageChanged: outcome.pageChanged }
      : null
  if (classified !== null) {
    return waitForPageChangedRepair(failedState, step.id, classified, now, await waitingOriginOf(ctx))
  }
  return await applyFailure(failedState, doc, outcome, now, ctx)
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export interface StartRunOptions extends MachineOptions {
  adapter: PageAdapter
  /** Idempotency keys of runs that already succeeded on this device. */
  succeededKeys: ReadonlySet<string>
  /** The workflow's resolved idempotency key, when it declares one. */
  idempotencyKey?: string
  /** The run's date text when the host has one; else the computer's date at the start. */
  runDate?: string
}

/** Year-month-day in the computer's time zone. */
export function localDateText(at: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`
}

/**
 * Starts a queued run: light re-validation (the document was validated
 * before queueing — this re-runs the one validator as a guard), the pre-run
 * checks (task 3.8), the adapter-contract check, then the first step.
 * Returns the state after step 0; persistence is the host's job.
 */
export async function startRun(
  doc: WorkflowDocument,
  inputs: Record<string, string>,
  state: RunState,
  opts: StartRunOptions,
): Promise<RunState> {
  const now = opts.now
  if (state.status !== 'queued') {
    throw new Error(`startRun expects a queued run, got "${state.status}".`)
  }

  // Light re-verification — do not duplicate semantics, re-run the one
  // validator. A document that fails here was corrupted after approval.
  const validation = validateWorkflow(doc)
  if (!validation.ok) {
    const first = validation.errors[0]
    return failRun(state, {
      code: first?.code ?? FAILURE_CODES.STEP_FAILED,
      message: `The workflow document failed re-validation before the first step: ${validation.errors
        .map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`)
        .join('; ')}`,
    })
  }

  // Adapter contract: plain events, observer waits (baseline "plain page
  // events only", "waiting happens in the page").
  if (opts.adapter.capabilities.trustedEventsOnly || !opts.adapter.capabilities.observerWaits) {
    return failRun(state, {
      code: FAILURE_CODES.ADAPTER_REJECTED,
      message:
        'The page adapter breaks the interpreter contract (trusted-input channels or non-observer waits); the run is refused.',
    })
  }

  // Pre-run checks (task 3.8): unsupported types, write refusal, write
  // permissions, required inputs, idempotency.
  const gate = prechecks(doc, {
    supportedStepTypes: implementedStepTypes(),
    succeededKeys: opts.succeededKeys,
    resolvedInputs: inputs,
    idempotencyKey: opts.idempotencyKey,
  })
  if (gate.kind === 'skipped-duplicate') {
    assertTransition('queued', 'skipped-duplicate', 'idempotency duplicate')
    return { ...state, status: 'skipped-duplicate' }
  }
  if (gate.kind === 'refused') {
    const first = gate.refusals[0]
    return failRun(state, {
      code: first?.code ?? FAILURE_CODES.STEP_FAILED,
      stepId: first?.stepId,
      message: `The run is refused before its first step: ${gate.refusals.map((r) => r.message).join(' ')}`,
    })
  }

  const started: RunState = {
    ...state,
    status: 'running',
    stepIndex: 0,
    resolvedInputs: inputs,
    // `{{run_date}}`: fixed here, so a run that pauses or crosses midnight keeps one date.
    runDate: opts.runDate ?? localDateText(now()),
    restartCount: state.restartCount,
    log: [],
    failure: undefined,
    waiting: undefined,
    loop: undefined,
    outerLoops: undefined,
    pause: undefined,
    outputs: [],
    jumpCount: 0,
    stepRetry: undefined,
    // A fresh pass computes its own compare result (add-watch-workflows):
    // anything left over from an abandoned pass must not be committed.
    watchCommit: undefined,
    // Likewise the collected rows (add-workflow-memory): a restarted run
    // reads its pages again, so rows from the abandoned pass would double.
    // A job that takes progress over keeps the rows its finished items found.
    collectPending: state.progress !== undefined && state.eachLimit === undefined ? state.collectPending : undefined,
    donePending: state.progress !== undefined && state.eachLimit === undefined ? state.donePending : undefined,
    openingAddress: undefined,
  }
  return runCurrentStep(started, doc, opts.adapter, now, { diagnostic: opts.diagnostic, isOffline: opts.isOffline, random: opts.random })
}

/**
 * Delivers one event to the machine and returns the next state. Terminal
 * states swallow every event (a racing watchdog must not corrupt a finished
 * run); events that make no sense for the current status throw — that is a
 * host bug, and silence would hide it.
 */
export async function advance(
  state: RunState,
  doc: WorkflowDocument,
  adapter: PageAdapter,
  event: MachineEvent,
  opts: MachineOptions,
): Promise<RunState> {
  const now = opts.now
  if (isTerminal(state.status)) return state

  switch (event.type) {
    case 'tab-closed': {
      const last = state.log[state.log.length - 1]
      if (last === undefined) return state
      const note = `The tab "${event.name}" was closed; no later step needs it, so the run goes on.`
      return { ...state, log: [...state.log.slice(0, -1), { ...last, warnings: [...(last.warnings ?? []), note] }] }
    }
    case 'stop-request': {
      assertTransition(state.status, 'stopped-by-user', 'stop request')
      return { ...state, status: 'stopped-by-user', waiting: undefined }
    }
    case 'deadline': {
      // Watchdog (design decision 6): the host armed a chrome.alarms
      // deadline per step; when it fires first, the run fails naming the
      // step. Queued runs have no armed step and ignore the event.
      if (state.status === 'queued') return state
      const stepId = event.stepId !== '' ? event.stepId : (currentStep(doc, state)?.id ?? '')
      return failRun(state, {
        code: FAILURE_CODES.STEP_DEADLINE,
        stepId,
        message: `Step "${stepId}" did not complete or fail within its time limit; the watchdog ended the run.`,
      })
    }
    case 'interrupted': {
      if (state.status === 'queued') return state
      if (event.reason === 'worker-restart') {
        // The host checks tab liveness and passes `resume` when the tab
        // survived; either way the machine continues from the saved step
        // (safe: v1 is read-only). A several-ask wait re-enters in the
        // user's continue mode (add-readiness-check task 2.3).
        return runCurrentStep({ ...state, status: 'running', waiting: undefined }, doc, adapter, now, {
          continueAfterAsk: state.waiting?.severalAsk === true,
          diagnostic: opts.diagnostic,
          isOffline: opts.isOffline,
          random: opts.random,
        })
      }
      // tab-gone / chrome-restart: restart from step 1, at most twice; the
      // third interruption ends the run (task 3.10). Bookkeeping only — the
      // host reopens its automation window, then drives with `resume`. The
      // restart re-executes every step, so loop state, retries, jump
      // bookkeeping and output records from the abandoned pass are cleared
      // (a fresh pass re-produces its outputs).
      const startedAt = limitStartsAt(state)
      if (startedAt !== undefined && now().getTime() - startedAt > CONTINUE_WITHIN_MS) {
        return failRun(state, {
          code: FAILURE_CODES.CONTINUE_EXPIRED,
          message: 'The job was left for more than 7 days after its last finished item, so it does not continue by itself. Its progress and the rows it found are kept.',
        })
      }
      if (state.restartCount >= 2) {
        return failRun(state, {
          code: FAILURE_CODES.RESTART_BUDGET_EXHAUSTED,
          message: `The run was interrupted ${state.restartCount + 1} times; the restart budget of two is spent, so the run ends with a report instead of restarting again.`,
        })
      }
      assertTransition(state.status, 'running', `restart after ${event.reason}`)
      return {
        ...state,
        status: 'running',
        stepIndex: 0,
        // The fresh pass opens its tabs again through their steps and starts in `main`.
        activeTab: undefined,
        restartCount: state.restartCount + 1,
        waiting: undefined,
        loop: undefined,
        outerLoops: undefined,
        pause: undefined,
        outputs: [],
        jumpCount: 0,
        stepRetry: undefined,
        // The fresh pass recomputes the compare result (add-watch-workflows);
        // a stale payload from the abandoned pass must not survive.
        watchCommit: undefined,
        // A long repeat keeps what its finished items found; an unfinished item gives its rows back.
        collectPending: state.progress !== undefined && state.eachLimit === undefined ? trimRows(state.collectPending, state.loop?.rowMarks) : undefined,
        donePending: state.progress !== undefined && state.eachLimit === undefined ? (state.loop === undefined ? state.donePending : state.donePending?.slice(0, state.loop.doneMark ?? 0)) : undefined,
        openingAddress: undefined,
        ...(state.progress !== undefined ? { progress: { ...state.progress, retryAt: undefined } } : {}),
      }
    }
    case 'resume': {
      if (!(isWaiting(state.status) || state.status === 'running')) {
        throw new Error(`resume expects a waiting or running run, got "${state.status}".`)
      }
      // A `several: "ask"` wait (add-readiness-check task 2.3): the user
      // activated an element in the automation window — the re-run continues
      // on THAT element instead of refusing the same ambiguity again.
      return runCurrentStep({ ...state, status: 'running', waiting: undefined }, doc, adapter, now, {
        continueAfterAsk: state.waiting?.severalAsk === true,
        diagnostic: opts.diagnostic,
        isOffline: opts.isOffline,
        random: opts.random,
      })
    }
    case 'step-completed': {
      if (state.status !== 'running') {
        throw new Error(`step-completed expects a running run, got "${state.status}".`)
      }
      return runCurrentStep(state, doc, adapter, now, { diagnostic: opts.diagnostic, isOffline: opts.isOffline, random: opts.random })
    }
  }
}
