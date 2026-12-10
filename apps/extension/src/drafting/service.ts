/**
 * The background-side drafting service (tasks 2.1/2.2 + the background
 * halves of 3.2 and 4.2; design.md decisions 1, 5, 6, 7).
 *
 * Pure-ish core with injected deps (provider factory, draft-entry callback,
 * clock) so it unit-tests in plain Node against `MemoryDriver` — no Chrome.
 * The background wires the chrome-backed provider factory and the
 * `importWorkflow` draft entry; this module never imports stores statically
 * bound to chrome (the drafting stores go through the driver seam).
 *
 * FLOWS (the core's `processAnswer` drives every decision):
 *
 * - ROUTE B (own key): `start` builds turn 1 (`startSession`), records the
 *   attempt BEFORE the send, sends the whole turn list through the provider
 *   and processes the reply. needs_answers → the questions are stored and
 *   shown; the user's answers arrive via `submitAnswer`, which builds the
 *   next user turn, records the attempt and sends automatically. An invalid
 *   answer's feedback turn is appended and auto-sent the same way (it counts
 *   as an attempt — teaching-loop spec). draft_valid → the standing answers
 *   are injected into the doc (decision 4: the model cannot drop them), the
 *   doc goes to the draft-entry callback (background: validate →
 *   `importWorkflow(doc, { source: 'ai', route: 'own-key' })` →
 *   `backupSync.onWorkflowsChanged()`) and the session enters
 *   `self_testing`: the injected `runSelfTest` dep replays the stored
 *   version against the recording. PASS → complete (the panel opens the
 *   approval screen). FAIL → the masked report is kept, the core's
 *   `buildSelfTestFeedback` becomes the next user turn and is auto-sent
 *   within the budget (each send an attempt).
 * - ROUTE D (manual, NO network): the pending user-turn content IS the copy
 *   text (exactly what leaves the device — decision 7; nothing is added on
 *   paste). A submitted paste is processed as the model's reply; every paste
 *   counts as an attempt (decision 6). Feedback turns / question blocks
 *   become the next pending copy text; the user is the transport. A failed
 *   self-test exposes the new feedback copy text the same way.
 *
 * LIMITS (decision 6 + the 4.2 half): attempts are recorded BEFORE every
 * send/process. When the session budget (3) or the rolling-day budget (10)
 * is exhausted, the flow returns `limit_reached` and the session keeps the
 * last valid draft and the last failure report — never discarded.
 */

import {
  processAnswer,
  startSession,
  buildSelfTestFeedback,
  type DraftingProvider,
  type DraftingProviderId,
  type DraftingRequestInput,
  type DraftingTurn,
  type SelfTestFailureReport,
  type StandingAnswers,
} from '@bwa/drafting'
import { NOTHING_FOUND_ACTIONS, SEVERAL_ACTIONS } from '@bwa/workflow-schema'
import type { SelfTestReport, VersionProvenance } from '../lib/stores'
import { DraftingApiError, type DraftingCapScope, type DraftingErrorKind } from './errors'
import { getDraftingKey } from './keys'
import { createAnthropicProvider } from './anthropic'
import { createGoogleProvider } from './google'
import { defaultHostedProvider } from './hosted'
import {
  attemptsRemaining,
  canAttempt,
  draftingSessionStore,
  recordAttempt,
  type DraftingRoute,
  type DraftingSessionState,
  type DraftingSessionStore,
} from './attempts'
import { loadDraftingDisclosureSeen, markDraftingDisclosureSeen, loadDraftingHostedDisclosureSeen, markDraftingHostedDisclosureSeen } from './keys'

/** The service's injectable deps; every default is the chrome-backed one. */
export interface DraftingServiceDeps {
  /** Injectable clock (epoch ms); default Date.now(). */
  now?: () => number
  /**
   * Builds the route provider for one send. Default: read the stored key
   * and construct the matching API provider (route B), or the hosted relay
   * provider bound to the session's attribution (route A,
   * add-hosted-ai-drafting). Tests inject scripted providers
   * (`ScriptedDraftingProvider`). The context carries the session's
   * attribution — the hosted relay needs it (`workflowClientId`,
   * `sessionId`, `purpose`); routes B and D ignore it.
   */
  createProvider?: (
    provider: DraftingRoute,
    context: { workflowId: string; sessionId: string; purpose: 'draft' | 'repair' },
  ) => Promise<DraftingProvider>
  /**
   * The draft entry on draft_valid (background wiring): store the doc as an
   * unapproved draft version and return its version + the stored doc. The
   * service does NOT store versions itself (the core never stores —
   * design.md decision 1). The third argument is the version's PROVENANCE
   * (add-launch-metrics design decision 1): source `ai` on both routes,
   * with the route the session ran — `own-key` on route B (the user's own
   * stored API key), `paste` on route D (the user copy-pasting).
   */
  onDraftValid?: (workflowId: string, doc: unknown, provenance: VersionProvenance) => Promise<{ version: number; doc: unknown }>
  /**
   * The readiness self-test seam (task 4.1): replays the stored version
   * against its recording and resolves with the stored report. The
   * background wires the real one (startSelfTestRun + a poll for the
   * runner's terminal report); tests inject a fake. When ABSENT the
   * self-test step is skipped and a draft_valid completes directly.
   */
  runSelfTest?: (workflowId: string, version: number) => Promise<DraftingSelfTestRun>
  /** The session store seam (tests may inject; default: the persisted one). */
  sessions?: DraftingSessionStore
}

/**
 * What one self-test replay concluded (task 4.1). `ok: true` carries the
 * STORED report verbatim (lib/stores `SelfTestReport`); the service maps its
 * `firstFailure` into the core's masked `SelfTestFailureReport`. `ok: false`
 * is an honest refusal (no recording, unresolvable placeholders, the replay
 * never finished) — the service turns it into a document-level failure
 * report so the model (or the user) sees why nothing could be replayed.
 */
export type DraftingSelfTestRun =
  | { ok: true; report: SelfTestReport }
  | { ok: false; error: string }

/** The session as the panel renders it (`drafting-get-state` / flow replies). */
export interface DraftingSessionStatus {
  workflowId: string
  provider: DraftingRoute
  /** 'self_testing' = a stored draft's readiness replay is running (task 4.1). */
  status: 'active' | 'self_testing' | 'complete' | 'limit_reached'
  startedAt: string
  attemptsUsed: number
  attemptsRemaining: { session: number; day: number }
  /** Questions from the model awaiting answers; null when none are pending. */
  questions: string[] | null
  questionsTruncated: boolean
  /** The pending user-turn text — route D's exact copy text (decision 7). */
  copyText: string | null
  /** The last valid draft's stored version, when one exists. */
  lastVersion: number | null
  /** The last failed self-test report, when one exists. */
  lastReport: SelfTestFailureReport | null
}

/** What one flow step concluded. */
export type DraftingOutcome =
  | { kind: 'needs_answers'; questions: string[]; questionsTruncated: boolean }
  | { kind: 'draft_valid'; workflowId: string; version: number; doc: unknown }
  | { kind: 'limit_reached' }
  | { kind: 'pending_paste' }
  | { kind: 'no_session' }
  | { kind: 'session_closed' }
  | { kind: 'session_busy' }
  | { kind: 'no_key'; provider: DraftingProviderId }
  | { kind: 'no_recording'; message: string }
  | { kind: 'bad_request'; message: string }
  | {
      kind: 'provider_error'
      errorKind: DraftingErrorKind
      message: string
      /** ONLY on an `ai_cap` error (route A): which server cap was reached. */
      capScope?: DraftingCapScope
      /** ONLY on an `ai_cap` error: when the cap lifts (ISO). */
      resetsAt?: string
    }

export interface DraftingFlowResult {
  outcome: DraftingOutcome
  status: DraftingSessionStatus | null
}

/** `drafting-start` input: the request parts the caller assembled from the masked recording. */
export interface DraftingStartInput {
  workflowId: string
  provider: DraftingRoute
  request: Omit<DraftingRequestInput, 'schemaGuide'>
}

export interface DraftingService {
  start(input: DraftingStartInput): Promise<DraftingFlowResult>
  /** The EXACT pending user-turn text (what leaves the device); null without a pending turn. */
  copyText(workflowId: string): Promise<string | null>
  /** Route-agnostic: a pasted model reply (route D) or the question answers (route B). */
  submitAnswer(workflowId: string, text: string): Promise<DraftingFlowResult>
  /** The readiness self-test's masked failure report (task 4.1's seam; the 4.2 limit lives here). */
  submitSelfTestFeedback(workflowId: string, report: SelfTestFailureReport): Promise<DraftingFlowResult>
  cancel(workflowId: string): Promise<void>
  state(workflowId: string): Promise<DraftingSessionStatus | null>
  disclosureSeen(): Promise<boolean>
  markDisclosureSeen(): Promise<void>
  /** The route-A first-use disclosure (add-hosted-ai-drafting task 3.2) — its own marker. */
  hostedDisclosureSeen(): Promise<boolean>
  markHostedDisclosureSeen(): Promise<void>
}

/* ------------------------------------------------------------------ */
/* Turn builders (product-owned text; never mapping-store content)     */
/* ------------------------------------------------------------------ */

/** Route B: relays the user's answers with the questions they answer. */
function buildQuestionAnswersTurn(questions: readonly string[], answersText: string): DraftingTurn {
  const content = [
    'Answers to your questions:',
    ...questions.map((question, index) => `${index + 1}. ${question}`),
    '',
    answersText,
    '',
    'Reply with a revised answer in the required format.',
  ].join('\n')
  return { role: 'user', content }
}

/** Route D: the questions as copy text, so the user can ask them in any chat. */
function buildQuestionsCopyTurn(questions: readonly string[]): DraftingTurn {
  const content = [
    'My answers to your questions:',
    ...questions.map((question, index) => `${index + 1}. ${question}`),
  ].join('\n')
  return { role: 'user', content }
}

/**
 * Injects the product's standing answers into a draft_valid document
 * (design decision 4, task 3.1): `nothingFound`/`several` are ALWAYS
 * overwritten with the user's answers — the model cannot drop or rewrite
 * them — while the model's `cases.item` is kept (the validator checks it;
 * a wrong item fails validation and flows back to the model as
 * draft_invalid, which is correct). The values arrive from the panel's
 * radio options and are validated against the schema enums at `start`.
 */
export function applyStandingAnswers(workflow: unknown, answers: StandingAnswers): unknown {
  if (typeof workflow !== 'object' || workflow === null || Array.isArray(workflow)) return workflow
  const doc = { ...(workflow as Record<string, unknown>) }
  const existing =
    typeof doc.cases === 'object' && doc.cases !== null && !Array.isArray(doc.cases) ? (doc.cases as Record<string, unknown>) : {}
  doc.cases = { ...existing, nothingFound: answers.nothingFound, several: answers.several }
  return doc
}

/**
 * Maps the stored self-test report into the core's masked failure report
 * (task 4.1): the FIRST failing step + check, plain-language. `null` = the
 * report passed. A failed run with no step failure (the replay itself
 * failed, `runStatus` ≠ succeeded) becomes a document-level report —
 * `stepId` absent, per the panel contract.
 */
export function selfTestFailureReportFrom(report: SelfTestReport): SelfTestFailureReport | null {
  if (report.passed) return null
  const failure = report.firstFailure
  if (failure !== undefined) {
    return { stepId: failure.stepId, step: failure.stepLabel, check: failure.check, message: failure.detail }
  }
  return {
    step: 'the draft replay',
    check: `the replay ended ${report.runStatus}`,
    ...(report.runFailure !== undefined ? { message: report.runFailure } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* The service                                                          */
/* ------------------------------------------------------------------ */

export function createDraftingService(deps: DraftingServiceDeps = {}): DraftingService {
  const now = deps.now ?? (() => Date.now())
  const sessions = deps.sessions ?? draftingSessionStore

  async function defaultProvider(
    provider: DraftingRoute,
    context: { workflowId: string; sessionId: string; purpose: 'draft' | 'repair' },
  ): Promise<DraftingProvider> {
    // Route A (add-hosted-ai-drafting): the hosted relay provider — no key
    // to read, the device token is the credential.
    if (provider === 'hosted') return defaultHostedProvider(context)
    // Route D never constructs a provider (the user is the transport).
    if (provider === 'manual') throw new DraftingApiError('provider', 'The copy-and-paste route has no provider to construct.')
    const key = await getDraftingKey(provider)
    if (key === undefined) throw new DraftingApiError('bad_key', `No ${provider} API key is configured.`)
    return provider === 'anthropic'
      ? createAnthropicProvider({ getApiKey: async () => key.apiKey, model: key.model })
      : createGoogleProvider({ getApiKey: async () => key.apiKey, model: key.model })
  }

  const createProvider = deps.createProvider ?? defaultProvider
  const onDraftValid = deps.onDraftValid
  const runSelfTest = deps.runSelfTest

  /** Records an attempt BEFORE the send/process (decision 6) on both counters. */
  async function consumeAttempt(session: DraftingSessionState): Promise<void> {
    const at = now()
    await recordAttempt(session.workflowId, at)
    session.sessionAttempts += 1
  }

  /**
   * The provenance the session's route dictates (add-launch-metrics design
   * decision 1; add-hosted-ai-drafting task 3.3): source `ai` on every AI
   * route; route B — a real provider over the user's own stored API key —
   * drafts over `own-key`, route D — the user copy-pasting the
   * conversation — over `paste`, route A — the HOSTED relay — over
   * `hosted`. The session's `provider` IS the route decision
   * (`manual` = route D, `hosted` = route A), so the background never has
   * to be told which route produced a draft.
   */
  function provenanceOf(session: DraftingSessionState): VersionProvenance {
    if (session.provider === 'manual') return { source: 'ai', route: 'paste' }
    if (session.provider === 'hosted') return { source: 'ai', route: 'hosted' }
    return { source: 'ai', route: 'own-key' }
  }

  /**
   * The session's attribution for the hosted relay (add-hosted-ai-drafting
   * task 3.1): `sessionId` minted at start — or, for a session seeded by an
   * older build, minted on the first hosted send and persisted, so every
   * turn of one conversation carries the SAME uuid into `ai_usage`.
   */
  async function hostedContextOf(session: DraftingSessionState): Promise<{ workflowId: string; sessionId: string; purpose: 'draft' | 'repair' }> {
    let sessionId = session.sessionId
    if (sessionId === undefined) {
      sessionId = globalThis.crypto.randomUUID()
      session.sessionId = sessionId
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
    }
    return { workflowId: session.workflowId, sessionId, purpose: session.purpose ?? 'draft' }
  }

  /** The panel-facing status projection of a session. */
  async function statusOf(session: DraftingSessionState): Promise<DraftingSessionStatus> {
    const remaining = await attemptsRemaining(session.workflowId, session.sessionAttempts, now())
    return {
      workflowId: session.workflowId,
      provider: session.provider,
      status: session.status,
      startedAt: session.startedAt,
      attemptsUsed: session.sessionAttempts,
      attemptsRemaining: remaining,
      questions: session.pendingQuestions,
      questionsTruncated: session.questionsTruncated === true,
      copyText: session.pendingTurn?.content ?? null,
      lastVersion: session.lastVersion ?? null,
      lastReport: session.lastReport ?? null,
    }
  }

  function flow(outcome: DraftingOutcome, status: DraftingSessionStatus | null): DraftingFlowResult {
    return { outcome, status }
  }

  /** One provider send + answer processing, with the attempt recorded first. */
  async function sendAndProcess(session: DraftingSessionState, provider: DraftingRoute): Promise<DraftingFlowResult> {
    await consumeAttempt(session)
    let answer: string
    try {
      answer = await (await createProvider(provider, await hostedContextOf(session))).send(session.turns)
    } catch (error) {
      // Honest failure, session kept: the pending turn stays pending so a
      // fresh `drafting-start` (or the next answers submission) retries.
      // The attempt is NOT refunded (decision 6: every request counts).
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      if (error instanceof DraftingApiError) {
        // Route A's cap answers carry their scope + reset instant (task
        // 3.2): the panel names the cap, when it lifts, and the other routes.
        return flow(
          {
            kind: 'provider_error',
            errorKind: error.kind,
            message: error.message,
            ...(error.capScope !== undefined ? { capScope: error.capScope } : {}),
            ...(error.resetsAt !== undefined && error.resetsAt !== '' ? { resetsAt: error.resetsAt } : {}),
          },
          await statusOf(session),
        )
      }
      return flow(
        { kind: 'provider_error', errorKind: 'network', message: error instanceof Error ? error.message : String(error) },
        await statusOf(session),
      )
    }
    session.turns = [...session.turns, { role: 'assistant', content: answer }]
    return handleAnswer(session, () => processAnswer(session.turns, answer))
  }

  /**
   * Acts on one processed answer. Invalid answers loop: on route B the
   * feedback turn is auto-sent (each send an attempt, budget-checked
   * BEFORE it); on route D it becomes the pending copy text.
   */
  async function handleAnswer(
    session: DraftingSessionState,
    computeResult: () => ReturnType<typeof processAnswer>,
  ): Promise<DraftingFlowResult> {
    const result = computeResult()
    if (result.kind === 'needs_answers') {
      session.pendingQuestions = result.questions
      session.questionsTruncated = result.questionsTruncated
      session.pendingTurn = session.provider === 'manual' ? buildQuestionsCopyTurn(result.questions) : null
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      return flow(
        { kind: 'needs_answers', questions: result.questions, questionsTruncated: result.questionsTruncated },
        await statusOf(session),
      )
    }

    if (result.kind === 'draft_valid') {
      // Entry callback FIRST: a failed store must not mark the session complete.
      if (onDraftValid === undefined) {
        throw new DraftingApiError('provider', 'No draft-entry callback is wired for this drafting service.')
      }
      // Task 3.1 (design decision 4): the product's standing answers are
      // written into `cases` BEFORE storage — the model's nothingFound/
      // several are overwritten, its cases.item is kept for the validator.
      const workflow =
        session.standingAnswers === undefined ? result.workflow : applyStandingAnswers(result.workflow, session.standingAnswers)
      const stored = await onDraftValid(session.workflowId, workflow, provenanceOf(session))
      session.lastDraft = stored.doc
      session.lastVersion = stored.version
      session.pendingTurn = null
      session.pendingQuestions = null

      if (runSelfTest === undefined) {
        // No replay seam wired (plain-Node unit tests): the draft completes
        // directly, as before the self-test loop existed.
        session.status = 'complete'
        await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
        return flow({ kind: 'draft_valid', workflowId: session.workflowId, version: stored.version, doc: stored.doc }, await statusOf(session))
      }

      // Task 4.1: persist the replay-in-progress status BEFORE the (slow)
      // run so the panel's poll shows "Testing the draft on your
      // recording…" between turns.
      session.status = 'self_testing'
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      const run = await runSelfTest(session.workflowId, stored.version)
      if (!run.ok) {
        // The replay could not start (no recording, an unresolvable
        // placeholder, …) — an honest document-level failure report that
        // flows through the SAME loop as a step failure.
        return handleSelfTestResult(session, { step: 'the draft replay', check: 'the replay could not start', message: run.error })
      }
      return handleSelfTestResult(session, selfTestFailureReportFrom(run.report))
    }

    // draft_invalid | answer_invalid: the feedback turn becomes the next
    // pending user turn (never a version).
    const feedback: DraftingTurn = result.feedbackTurn
    session.turns = [...session.turns, feedback]
    session.pendingTurn = feedback
    session.pendingQuestions = null

    if (session.provider === 'manual') {
      // Route D: the user is the transport — paste the feedback into the
      // chat; their next paste is the next attempt. No auto-send.
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      return flow({ kind: 'pending_paste' }, await statusOf(session))
    }

    // Route B: auto-send — but only within the budget (checked BEFORE the
    // attempt is recorded; the limit keeps everything, decision 6).
    const allowed = await canAttempt(session.workflowId, session.sessionAttempts, now())
    if (!allowed) {
      session.status = 'limit_reached'
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      return flow({ kind: 'limit_reached' }, await statusOf(session))
    }
    session.pendingTurn = null
    return sendAndProcess(session, session.provider)
  }

  /**
   * Acts on ONE self-test conclusion (task 4.1) — both the in-loop replay
   * after draft_valid and the external `submitSelfTestFeedback` seam land
   * here, so the state machine has one home: pass → complete (the approval
   * hand-off); fail → the report is ALWAYS kept, and within the budget the
   * core's feedback turn either auto-sends (route B) or becomes the new
   * copy text (route D). At the budget's end: limit_reached, draft + report
   * kept (teaching-loop spec).
   */
  async function handleSelfTestResult(session: DraftingSessionState, report: SelfTestFailureReport | null): Promise<DraftingFlowResult> {
    if (report === null) {
      // PASS: the stored draft awaits approval — the panel opens the
      // approval screen for (workflowId, lastVersion). A stale failure
      // report from an earlier round is cleared: the hand-off is clean.
      session.status = 'complete'
      session.pendingTurn = null
      session.pendingQuestions = null
      session.lastReport = undefined
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      return flow(
        { kind: 'draft_valid', workflowId: session.workflowId, version: session.lastVersion ?? 0, doc: session.lastDraft },
        await statusOf(session),
      )
    }

    session.lastReport = report
    session.pendingQuestions = null

    // The budget is checked BEFORE the feedback turn is sent (the 4.2 half:
    // at the limit nothing more is sent; the draft + report stay kept).
    const allowed = await canAttempt(session.workflowId, session.sessionAttempts, now())
    if (!allowed) {
      session.status = 'limit_reached'
      session.pendingTurn = null
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      return flow({ kind: 'limit_reached' }, await statusOf(session))
    }

    const feedback = buildSelfTestFeedback(report)
    session.turns = [...session.turns, feedback]
    session.pendingTurn = feedback

    if (session.provider === 'manual') {
      // Route D: the user is the transport — the feedback is the next copy
      // text; their next paste is the next attempt. No auto-send.
      session.status = 'active'
      await sessions.update(session.workflowId, async () => ({ next: session, result: null }))
      return flow({ kind: 'pending_paste' }, await statusOf(session))
    }

    // Route B: auto-send the feedback turn (an attempt, recorded inside
    // sendAndProcess BEFORE the request).
    session.status = 'active'
    session.pendingTurn = null
    return sendAndProcess(session, session.provider)
  }

  return {
    async start(input: DraftingStartInput): Promise<DraftingFlowResult> {
      // Route B validates the key BEFORE anything is created. Route A
      // (hosted) has no key — the device token is the credential, checked
      // at send; the plan gate answers 402 there (and the panel shows the
      // upgrade path from the cached entitlements at the choice point).
      if (input.provider !== 'manual' && input.provider !== 'hosted') {
        const key = await getDraftingKey(input.provider)
        if (key === undefined) return flow({ kind: 'no_key', provider: input.provider }, null)
      }
      // Task 3.1 (design decision 4): the standing answers MUST be the
      // schema's enum values — they are written into `cases` verbatim, so a
      // non-enum value would poison the stored document.
      const answers = input.request.standingAnswers
      if (!(NOTHING_FOUND_ACTIONS as readonly string[]).includes(answers.nothingFound) || !(SEVERAL_ACTIONS as readonly string[]).includes(answers.several)) {
        return flow({ kind: 'bad_request', message: 'The standing answers must be the schema values (nothingFound: succeed_empty | stop | ask; several: stop | ask).' }, null)
      }
      // The rolling-day budget survives sessions — a fresh start on an
      // exhausted workflow is refused before any request.
      const allowed = await canAttempt(input.workflowId, 0, now())
      if (!allowed) return flow({ kind: 'limit_reached' }, null)

      const firstTurn = startSession(input.request)
      const session: DraftingSessionState = {
        workflowId: input.workflowId,
        provider: input.provider,
        turns: [firstTurn],
        startedAt: new Date(now()).toISOString(),
        sessionAttempts: 0,
        status: 'active',
        pendingTurn: firstTurn,
        pendingQuestions: null,
        standingAnswers: { nothingFound: answers.nothingFound, several: answers.several },
        // The session's uuid — the hosted relay's ledger attribution
        // (add-hosted-ai-drafting task 3.1); minted for every session so
        // the field is always present on new conversations.
        sessionId: globalThis.crypto.randomUUID(),
        purpose: 'draft',
      }
      await sessions.create(session)

      if (input.provider === 'manual') {
        // Route D: no network. The copy text is the first user turn.
        return flow({ kind: 'pending_paste' }, await statusOf(session))
      }
      return sendAndProcess(session, input.provider)
    },

    async copyText(workflowId: string): Promise<string | null> {
      const session = await sessions.get(workflowId)
      return session?.pendingTurn?.content ?? null
    },

    async submitAnswer(workflowId: string, text: string): Promise<DraftingFlowResult> {
      const session = await sessions.get(workflowId)
      if (session === undefined) return flow({ kind: 'no_session' }, null)
      if (session.status === 'complete') return flow({ kind: 'session_closed' }, await statusOf(session))
      if (session.status === 'limit_reached') return flow({ kind: 'limit_reached' }, await statusOf(session))
      if (session.status === 'self_testing') {
        // A replay is mid-flight — a submission now would interleave with
        // the loop's turns. Honest refusal; the poll updates the view.
        return flow({ kind: 'session_busy' }, await statusOf(session))
      }

      // The budget is checked BEFORE the attempt is recorded (the 4.2
      // half: at the limit nothing is processed; the last draft + report
      // stay kept on the session).
      const allowed = await canAttempt(workflowId, session.sessionAttempts, now())
      if (!allowed) {
        session.status = 'limit_reached'
        await sessions.update(workflowId, async () => ({ next: session, result: null }))
        return flow({ kind: 'limit_reached' }, await statusOf(session))
      }

      if (session.provider !== 'manual' && session.pendingQuestions !== null) {
        // Route B, questions round: the submitted text is the user's
        // ANSWERS. Build the relay turn, consume the attempt, auto-send.
        const questions = session.pendingQuestions
        session.pendingQuestions = null
        session.turns = [...session.turns, buildQuestionAnswersTurn(questions, text)]
        session.pendingTurn = null
        return sendAndProcess(session, session.provider)
      }

      // Paste semantics (route D always; route B's paste round): the text
      // is the model's reply.
      await consumeAttempt(session)
      session.turns = [...session.turns, { role: 'assistant', content: text }]
      return handleAnswer(session, () => processAnswer(session.turns, text))
    },

    async submitSelfTestFeedback(workflowId: string, report: SelfTestFailureReport): Promise<DraftingFlowResult> {
      const session = await sessions.get(workflowId)
      if (session === undefined) return flow({ kind: 'no_session' }, null)
      if (session.status === 'complete') return flow({ kind: 'session_closed' }, await statusOf(session))
      if (session.status === 'limit_reached') return flow({ kind: 'limit_reached' }, await statusOf(session))
      // 'self_testing' sessions ACCEPT the report (task 4.1): the loop is
      // reopened — the same machine that handles the in-loop replay decides
      // pass/fail continuation from here.
      return handleSelfTestResult(session, report)
    },

    async cancel(workflowId: string): Promise<void> {
      await sessions.cancel(workflowId)
    },

    async state(workflowId: string): Promise<DraftingSessionStatus | null> {
      const session = await sessions.get(workflowId)
      return session === undefined ? null : statusOf(session)
    },

    disclosureSeen: loadDraftingDisclosureSeen,
    markDisclosureSeen: markDraftingDisclosureSeen,
    hostedDisclosureSeen: loadDraftingHostedDisclosureSeen,
    markHostedDisclosureSeen: markDraftingHostedDisclosureSeen,
  }
}
