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
 * When a step fails, the machine applies the step's `onFail` hook:
 * `request_sign_in` → status `sign-in-requested`, `ask_human` → `ask-human`
 * (both waiting; the queue ignores waiting runs), `stop`/absent →
 * `failed-and-notified` naming the step and the failed check. The workflow's
 * retry policy (read-only steps only, `onFailure.retry`) is task 3.7; the
 * hook point is `applyFailure` below.
 */

import {
  defaultTimeoutMs,
  interpolate,
  PlaceholderResolutionError,
  validateWorkflow,
  type Expectations,
  type TransformFn,
  type WorkflowDocument,
  type WorkflowStep,
} from '@bwa/workflow-schema'
import { assertWithinSites, checkUrlAllowed } from './boundary'
import { prechecks } from './precheck'
import { runTransform } from './transforms'
import { canTransition, isTerminal, isWaiting, type CheckResult, type RunState, type WaitingReason } from './runState'
import type { PageAdapter, PageSession } from './adapter'

/** Events the host delivers; each one steps the machine forward. */
export type MachineEvent =
  | { type: 'step-completed' }
  | { type: 'deadline'; stepId: string }
  | { type: 'interrupted'; reason: 'worker-restart' | 'tab-gone' | 'chrome-restart' }
  | { type: 'resume' }
  | { type: 'stop-request' }

/** Named failure codes the machine itself produces. */
export const FAILURE_CODES = {
  /** The host's watchdog fired before the step completed (design decision 6). */
  STEP_DEADLINE: 'STEP_DEADLINE',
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
  /** Anything else a step executor or the document produced. */
  STEP_FAILED: 'STEP_FAILED',
} as const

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
  /** Record which locator matched (ranked-locator logging, task 3.4). */
  matchedLocator(locator: string): void
}

/**
 * What an executor reports. The machine merges the logger's records into the
 * log entry regardless of the outcome kind, so failed checks are reported.
 */
export type StepOutcome =
  | { kind: 'passed'; setVars?: Record<string, string> }
  | { kind: 'pause'; reason: WaitingReason; message: string }
  | { kind: 'failed'; code: string; message: string }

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

  const session = await ctx.adapter.openPage(resolved.value, { reuseExisting: true })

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

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

export interface MachineOptions {
  /** Injected clock — the engine has no time source of its own. */
  now: () => Date
}

function assertTransition(from: RunState['status'], to: RunState['status'], what: string): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal run-state transition ${from} → ${to} (${what}); the host drove the machine wrongly.`)
  }
}

function failRun(state: RunState, failure: { code: string; stepId?: string; message: string }): RunState {
  assertTransition(state.status, 'failed-and-notified', `failure ${failure.code}`)
  return {
    ...state,
    status: 'failed-and-notified',
    failure,
    waiting: undefined,
  }
}

function waitForUser(state: RunState, reason: WaitingReason, stepId: string, now: () => Date): RunState {
  const to: RunState['status'] = reason === 'sign-in' ? 'sign-in-requested' : 'ask-human'
  assertTransition(state.status, to, `pause ${reason}`)
  return {
    ...state,
    status: to,
    waiting: { reason, stepId, sinceIso: now().toISOString() },
  }
}

function currentStep(doc: WorkflowDocument, state: RunState): WorkflowStep | undefined {
  return doc.steps[state.stepIndex]
}

/**
 * Applies a step failure through the `onFail` hook. `request_sign_in` and
 * `ask_human` turn the failure into a waiting state (the sign-in flow, task
 * group 6, or a side-panel question takes over); everything else ends the
 * run as failed-and-notified naming the step. RETRY HOOK POINT: the
 * workflow's `onFailure.retry` policy (read-only steps only) belongs here —
 * task 3.7.
 */
function applyFailure(state: RunState, doc: WorkflowDocument, outcome: { code: string; message: string }, now: () => Date): RunState {
  const step = currentStep(doc, state)
  const onFail = step !== undefined && 'onFail' in step ? step.onFail : undefined
  const stepId = step?.id
  if (onFail === 'request_sign_in') {
    return waitForUser(state, 'sign-in', stepId ?? '', now)
  }
  if (onFail === 'ask_human') {
    return waitForUser(state, 'question', stepId ?? '', now)
  }
  return failRun(state, { code: outcome.code, stepId, message: outcome.message })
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
  check(result: CheckResult): void {
    this.checks.push(result)
  }
  warn(message: string): void {
    this.warnings.push(message)
  }
  note(message: string): void {
    this.notes.push(message)
  }
  matchedLocator(locator: string): void {
    this.locator = locator
  }
}

/**
 * Executes the step at `state.stepIndex` and returns the advanced state:
 * stepIndex+1 with the outcome applied, a waiting status, a terminal
 * failure, or `succeeded` when the last step passed.
 */
async function runCurrentStep(state: RunState, doc: WorkflowDocument, adapter: PageAdapter, now: () => Date): Promise<RunState> {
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
  const ctx: StepContext = {
    doc,
    step,
    stepIndex: state.stepIndex,
    session: step.type === 'navigate' ? null : await adapter.currentSession(),
    values: { ...state.resolvedInputs, ...state.vars },
    resolvedInputs: state.resolvedInputs,
    deadline,
    adapter,
    logger,
    now,
  }

  let outcome: StepOutcome
  try {
    outcome = await executor(ctx)
  } catch (e) {
    outcome = {
      kind: 'failed',
      code: FAILURE_CODES.STEP_FAILED,
      message: `Step "${step.id}" threw: ${e instanceof Error ? e.message : String(e)}`,
    }
  }

  const endedAt = now().toISOString()
  const entry: RunState['log'][number] = {
    stepId: step.id,
    status: 'passed',
    startedAt,
    endedAt,
  }
  if (logger.locator !== undefined) entry.locatorMatched = logger.locator
  if (logger.checks.length > 0) entry.checkResults = logger.checks
  if (logger.warnings.length > 0) {
    entry.warnings = logger.warnings
    entry.status = 'warned'
  }
  if (logger.notes.length > 0) entry.warnings = [...(entry.warnings ?? []), ...logger.notes]

  if (outcome.kind === 'passed') {
    assertTransition(state.status, 'running', `step "${step.id}" passed`)
    const nextIndex = state.stepIndex + 1
    const vars = outcome.setVars !== undefined ? { ...state.vars, ...outcome.setVars } : state.vars
    const next: RunState = { ...state, stepIndex: nextIndex, vars, log: [...state.log, entry] }
    if (nextIndex >= doc.steps.length) {
      assertTransition('running', 'succeeded', 'end of steps')
      return { ...next, status: 'succeeded' }
    }
    return next
  }

  if (outcome.kind === 'pause') {
    entry.status = 'skipped'
    const paused = waitForUser(state, outcome.reason, step.id, now)
    return withLogEntry(paused, entry)
  }

  entry.status = 'failed'
  const failedState = applyFailure({ ...state, log: [...state.log, entry] }, doc, outcome, now)
  return failedState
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
    restartCount: state.restartCount,
    log: [],
    failure: undefined,
    waiting: undefined,
  }
  return runCurrentStep(started, doc, opts.adapter, now)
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
        // (safe: v1 is read-only).
        return runCurrentStep({ ...state, status: 'running', waiting: undefined }, doc, adapter, now)
      }
      // tab-gone / chrome-restart: restart from step 1, at most twice; the
      // third interruption ends the run (task 3.10). Bookkeeping only — the
      // host reopens its automation window, then drives with `resume`.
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
        restartCount: state.restartCount + 1,
        waiting: undefined,
      }
    }
    case 'resume': {
      if (!(isWaiting(state.status) || state.status === 'running')) {
        throw new Error(`resume expects a waiting or running run, got "${state.status}".`)
      }
      return runCurrentStep({ ...state, status: 'running', waiting: undefined }, doc, adapter, now)
    }
    case 'step-completed': {
      if (state.status !== 'running') {
        throw new Error(`step-completed expects a running run, got "${state.status}".`)
      }
      return runCurrentStep(state, doc, adapter, now)
    }
  }
}
