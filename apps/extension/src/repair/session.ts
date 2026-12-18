/**
 * The repair session service (add-repair-flow tasks 3.1–3.2 + the service
 * halves of 3.3/3.4). Mirrors `drafting/service.ts` in shape: a pure-ish
 * core with injected deps (provider factory, live-page seam, restart seam,
 * clock), unit-tested in plain Node against `MemoryDriver` — no Chrome.
 *
 * FLOWS (one session per waiting RUN, keyed by runId — the session always
 * belongs to the run it repairs):
 *
 * - ROUTE B (own key / hosted): `startRepair` assembles the prompt inputs
 *   from the saved facts — the failed step from the ACTIVE doc, the
 *   classified failure from the run state, the locator log (declared
 *   locators + the last SUCCESSFUL run's matched role/name from run
 *   history), the failure-time masked snapshot and the user's notes — then
 *   records the attempt (the SHARED per-workflow-per-day budget via the
 *   drafting store), sends through the provider and screens the reply with
 *   `checkRepairAnswer`. A questions-only reply opens the questions round
 *   (the answers relay as the next user turn, exactly like drafting); an
 *   invalid reply loops its reason back as a feedback turn (each send an
 *   attempt). A valid answer is re-validated, stored as version N+1 with
 *   `repair` provenance, screened for SELF-APPLY (`canSelfApply` through
 *   the injected live page + the run history's role/name + the test-case
 *   replay seam), and parked as `lastProposal` with status `proposing`.
 * - ROUTE D (manual, no network): the pending user turn IS the copy text;
 *   every paste is processed as the model's reply and counts as an attempt.
 * - HAND-OVER (task 3.3, "do it myself"): `startHandover` arms the one-shot
 *   capture (see repair/handover.ts). A role+name capture becomes a DRAFT
 *   version (never self-applied); without one, the masked evidence comes
 *   back for the panel to pass into the session as notes.
 * - ACCEPT (task 3.2): `applyProposal` (self-apply, only when the gate said
 *   yes) activates the version, demotes autonomy ONE rung with reason
 *   `repair-self-applied`, appends the `repair` change-log entry, posts the
 *   `repair-applied` notice, records what the repair fixed (the chronic
 *   detector's reference) and RESTARTS the occurrence from step one with
 *   the same occurrence/inputs at the new version. An APPROVED repair draft
 *   lands in `notifyVersionApproved` (called by the background's
 *   approve-version handler) and restarts the same way.
 *
 * LIMITS (design decision 6): 3 per session (own counter) and the drafting
 * routes' shared 10-per-workflow-per-day budget (`canAttempt` /
 * `recordAttempt` are keyed by workflowId, so drafting and repair spend
 * ONE budget). At the limit with NO valid proposal the session counts a
 * chronic repair failure (task 3.4b).
 */

import {
  ANSWER_FORMAT_CONTRACT,
  buildRepairTurns,
  canSelfApply,
  checkRepairAnswer,
  parseDraftingAnswer,
  type DraftingProvider,
  type DraftingTurn,
} from '@bwa/drafting'
import { CHANGE_NOTE_MAX_LENGTH, validateWorkflow, type WorkflowDocument, type WorkflowStep } from '@bwa/workflow-schema'
import type { PageSession } from '@bwa/interpreter'
import { attemptsRemaining, canAttempt, recordAttempt, type DraftingRoute } from '../drafting/attempts'
import { DraftingApiError, type DraftingCapScope, type DraftingErrorKind } from '../drafting/errors'
import { getDraftingKey } from '../drafting/keys'
import { defaultHostedProvider } from '../drafting/hosted'
import { createAnthropicProvider } from '../drafting/anthropic'
import { createGoogleProvider } from '../drafting/google'
import { getStorageDriver } from '../lib/storage'
import {
  addDeviceNotice,
  appendChangeLog,
  applyAutonomy,
  importWorkflow,
  loadActiveTestCasesFor,
  loadRunHistory,
  loadWaitingRuns,
  loadWorkflowRecord,
  setActiveVersion,
  stampRepairAutoApplied,
  STORAGE_KEYS,
} from '../lib/stores'
import { applyRepairDemotion } from '../host/autonomy'
import {
  buildHandoverDraft,
  createHandoverCapture,
  roleNameOfAction,
  serializeHandoverEvidence,
  HANDOVER_SELF_APPLY_REFUSAL,
  type HandoverCaptureResult,
} from './handover'
import { createRepairLivePage } from './livePage'
import { maskPageText } from './snapshots'
import { loadRepairRunContext, saveRepairFixed } from './runs'
import { loadRepairSnapshot } from './snapshots'
import { recordRepairFailure } from './chronic'
import type { CapturedAction } from '../recorder/captureTypes'

/* ------------------------------------------------------------------ */
/* Session state + store                                               */
/* ------------------------------------------------------------------ */

/** The repair route: the user's transport, the hosted relay, or a provider id. */
export type RepairRoute = DraftingRoute

/**
 * The persisted repair session (task 3.1). Keyed by RUN id under
 * `STORAGE_KEYS.repairSessions` — one live conversation per waiting run; a
 * fresh `repair-start` REPLACES it (the drafting one-per-lineage rule,
 * mirrored at the run granularity). DEVICE-ONLY conversational state.
 */
export interface RepairSessionState {
  runId: string
  workflowId: string
  /** The failed step the repair targets. */
  stepId: string
  /** The classified page-changed failure. */
  kind: 'not-found' | 'ambiguous' | 'list-missing'
  /** 'manual' = route D (the user is the transport); a provider id or 'hosted' = the AI routes. */
  provider: RepairRoute
  /** The conversation so far (route B re-sends the whole list). */
  turns: DraftingTurn[]
  /**
   * The hosted relay's attribution id: a UUID minted on the first send and
   * kept, so every turn of one repair carries the SAME one. NOT the run id
   * (`run-…` is not a UUID, and the server refuses it with a 400).
   */
  sessionId?: string
  /** ISO moment the session started. */
  startedAt: string
  /** Attempts consumed within THIS session (1-based; recorded before every send/process). */
  sessionAttempts: number
  /** 'active' = a turn is open; 'proposing' = a proposal awaits apply/approve; 'complete' = applied. */
  status: 'active' | 'proposing' | 'complete' | 'limit_reached'
  /** The next user turn waiting to leave the device (route D's copy text; null mid-flight). */
  pendingTurn: DraftingTurn | null
  /** The model's questions awaiting the user's answers. */
  pendingQuestions?: string[]
  questionsTruncated?: boolean
  /** The stored proposal awaiting apply (self-apply) or approval (the normal approval screen). */
  lastProposal?: RepairProposal
}

/**
 * One stored repair proposal (task 3.1): the repaired doc was ALREADY
 * imported as `version` with `repair` provenance (a draft until it becomes
 * active). `baselineVersion` is the version the repair revised — the panel
 * renders the diff against it (`buildApprovalDiff`).
 */
export interface RepairProposal {
  version: number
  doc: WorkflowDocument
  baselineVersion: number
  scopeWidened: boolean
  selfApply: { ok: true } | { ok: false; reason: string }
}

/** runId → session. */
export type RepairSessionMap = Record<string, RepairSessionState>

/**
 * The session store seam (the drafting store's shape, keyed by runId).
 * Module-level functions over the storage driver, assembled into one object
 * so the service and the background wiring depend on the named surface —
 * tests may inject an in-memory one.
 */
export interface RepairSessionStore {
  create(state: RepairSessionState): Promise<void>
  get(runId: string): Promise<RepairSessionState | undefined>
  update<R>(runId: string, mutate: (current: RepairSessionState | undefined) => Promise<{ next: RepairSessionState | null; result: R }>): Promise<R>
  cancel(runId: string): Promise<void>
}

async function loadSessionMap(): Promise<RepairSessionMap> {
  return (await getStorageDriver().get<RepairSessionMap>(STORAGE_KEYS.repairSessions)) ?? {}
}

export const repairSessionStore: RepairSessionStore = {
  async create(state: RepairSessionState): Promise<void> {
    const map = await loadSessionMap()
    map[state.runId] = state
    await getStorageDriver().set(STORAGE_KEYS.repairSessions, map)
  },
  async get(runId: string): Promise<RepairSessionState | undefined> {
    return (await loadSessionMap())[runId]
  },
  async update<R>(
    runId: string,
    mutate: (current: RepairSessionState | undefined) => Promise<{ next: RepairSessionState | null; result: R }>,
  ): Promise<R> {
    const map = await loadSessionMap()
    const outcome = await mutate(map[runId])
    if (outcome.next === null) delete map[runId]
    else map[runId] = outcome.next
    await getStorageDriver().set(STORAGE_KEYS.repairSessions, map)
    return outcome.result
  },
  async cancel(runId: string): Promise<void> {
    const map = await loadSessionMap()
    if (!(runId in map)) return
    delete map[runId]
    await getStorageDriver().set(STORAGE_KEYS.repairSessions, map)
  },
}

/* ------------------------------------------------------------------ */
/* Statuses and outcomes                                               */
/* ------------------------------------------------------------------ */

/** The session as the panel renders it (`repair-get-state` / flow replies). */
export interface RepairSessionStatus {
  runId: string
  workflowId: string
  stepId: string
  kind: 'not-found' | 'ambiguous' | 'list-missing'
  provider: RepairRoute
  status: RepairSessionState['status']
  startedAt: string
  attemptsUsed: number
  attemptsRemaining: { session: number; day: number }
  questions: string[] | null
  questionsTruncated: boolean
  /** The pending user-turn text — route D's exact copy text. */
  copyText: string | null
  lastProposal: RepairProposalStatus | null
}

/** The proposal as the panel renders it (the diff is computed panel-side via `buildApprovalDiff`). */
export interface RepairProposalStatus {
  version: number
  baselineVersion: number
  scopeWidened: boolean
  selfApply: { ok: true } | { ok: false; reason: string }
  /** The proposed document. */
  doc: unknown
}

/** What one repair flow step concluded. */
export type RepairOutcome =
  | { kind: 'needs_answers'; questions: string[]; questionsTruncated: boolean }
  | { kind: 'proposal_stored'; version: number; doc: unknown; scopeWidened: boolean; selfApply: RepairProposal['selfApply'] }
  | { kind: 'limit_reached' }
  | { kind: 'pending_paste' }
  | { kind: 'no_run'; message: string }
  | { kind: 'not_repairable'; message: string }
  | { kind: 'no_session' }
  | { kind: 'session_closed' }
  | { kind: 'no_key'; provider: RepairRoute }
  | { kind: 'bad_request'; message: string }
  | {
      kind: 'provider_error'
      errorKind: DraftingErrorKind
      message: string
      capScope?: DraftingCapScope
      resetsAt?: string
    }

export interface RepairFlowResult {
  outcome: RepairOutcome
  status: RepairSessionStatus | null
}

/** `applyProposal`'s reply. */
export type RepairApplyResult =
  | { ok: true; version: number; restartedRunId: string | null }
  | { ok: false; error: string }

/** `startHandover`'s reply (task 3.3). */
export type RepairHandoverOutcome =
  | { kind: 'draft_stored'; version: number; doc: unknown }
  | { kind: 'evidence'; evidence: string }
  | { kind: 'cancelled' }
  | { kind: 'timeout' }
  | { kind: 'no_run'; message: string }
  | { kind: 'no_session'; message: string }
  | { kind: 'no_tab'; message: string }
  | { kind: 'sensitive'; message: string }
  | { kind: 'error'; message: string }

/* ------------------------------------------------------------------ */
/* Service deps                                                        */
/* ------------------------------------------------------------------ */

/** The service's injectable deps; every default is the chrome-backed one. */
export interface RepairServiceDeps {
  /** Injectable clock; default Date.now(). */
  now?: () => number
  /**
   * Builds the route provider for one send (the drafting construction, incl.
   * the key checks and the hosted relay's attribution — `purpose: 'repair'`).
   * Tests inject `ScriptedDraftingProvider`s.
   */
  createProvider?: (provider: RepairRoute, context: { workflowId: string; sessionId: string; purpose: 'repair' }) => Promise<DraftingProvider>
  /** The session store seam (default: the persisted one). */
  sessions?: RepairSessionStore
  /**
   * The waiting run's live page (the automation tab the host kept open).
   * Null when the tab is gone — the self-apply gate then refuses honestly.
   * Default: unwired (the background wires the adapter's `currentSession`).
   */
  liveSession?: () => Promise<PageSession | null>
  /**
   * The test-case replay seam (task 3.1): replays the workflow's ACTIVE
   * test cases against `version` (the version gate's queue entries) and
   * answers whether EVERY case passed. Only CALLED when active cases exist;
   * absent + active cases → the self-apply gate refuses honestly (unproven
   * cases never self-apply).
   */
  runCaseReplays?: (workflowId: string, version: number) => Promise<boolean>
  /**
   * The restart seam (task 3.2): starts the SAME occurrence from step one
   * with the new active version (the host's `restartRepair` — removes the
   * waiting run + repair context, enqueues the entry, resumes a page-changed
   * pause). The self-apply and the approval paths both go through it.
   */
  restart?: (runId: string) => Promise<{ ok: true; runId: string } | { ok: false; error: string }>
  /** The chronic pause (task 3.4): `pauseForRepairExhausted` bound to the caller's alarms. */
  pauseRepairExhausted?: (workflowId: string) => Promise<boolean>
  /** The schedules-store mutation hook (the registration push follows a chronic pause). */
  onSchedulesChanged?: () => void
  /** Hand-over capture seams (task 3.3) — see repair/handover.ts. */
  handover?: {
    /** The run's automation tab id, or null when the tab is gone. */
    tabForRun(runId: string): Promise<number | null>
    /** Bring the automation window forward. */
    raiseWindow(): Promise<boolean>
    /** Focus the run's tab (the bring-forward's tab half). */
    focusTab(tabId: number): Promise<void>
    /** Inject the recorder capture script into the tab (executeScript files). */
    injectCapture(tabId: number): Promise<void>
    /** Tell the tab's capture controller to stop (recorder-stop-capture). */
    stopCapture(tabId: number): Promise<void>
    /** The armed window in ms (tests shrink it); default 5 minutes. */
    timeoutMs?: number
  }
}

/* ------------------------------------------------------------------ */
/* The service                                                         */
/* ------------------------------------------------------------------ */

/** The constructed service's surface (the panel wiring and tests hold one). */
export type RepairService = ReturnType<typeof createRepairService>

export function createRepairService(deps: RepairServiceDeps = {}) {
  const now = deps.now ?? (() => Date.now())
  const sessions = deps.sessions ?? repairSessionStore

  async function defaultProvider(
    provider: RepairRoute,
    context: { workflowId: string; sessionId: string; purpose: 'repair' },
  ): Promise<DraftingProvider> {
    // Route A (hosted): the relay provider bound to the session's attribution.
    if (provider === 'hosted') return defaultHostedProvider(context)
    if (provider === 'manual') throw new DraftingApiError('provider', 'The copy-and-paste route has no provider to construct.')
    const key = await getDraftingKey(provider)
    if (key === undefined) throw new DraftingApiError('bad_key', `No ${provider} API key is configured.`)
    return provider === 'anthropic'
      ? createAnthropicProvider({ getApiKey: async () => key.apiKey, model: key.model })
      : createGoogleProvider({ getApiKey: async () => key.apiKey, model: key.model })
  }

  const createProvider = deps.createProvider ?? defaultProvider
  const handover = createHandoverCapture({
    now: () => new Date(now()),
    ...(deps.handover?.timeoutMs !== undefined ? { timeoutMs: deps.handover.timeoutMs } : {}),
  })
  /** The tab whose one-shot capture is armed (frames from other tabs are ignored). */
  let armedTabId: number | null = null

  /** Records an attempt BEFORE the send/process on both counters (decision 6). */
  async function consumeAttempt(session: RepairSessionState): Promise<void> {
    await recordAttempt(session.workflowId, now())
    session.sessionAttempts += 1
  }

  /** The panel-facing projection. */
  async function statusOf(session: RepairSessionState): Promise<RepairSessionStatus> {
    const remaining = await attemptsRemaining(session.workflowId, session.sessionAttempts, now())
    return {
      runId: session.runId,
      workflowId: session.workflowId,
      stepId: session.stepId,
      kind: session.kind,
      provider: session.provider,
      status: session.status,
      startedAt: session.startedAt,
      attemptsUsed: session.sessionAttempts,
      attemptsRemaining: remaining,
      questions: session.pendingQuestions ?? null,
      questionsTruncated: session.questionsTruncated === true,
      copyText: session.pendingTurn?.content ?? null,
      lastProposal:
        session.lastProposal === undefined
          ? null
          : {
              version: session.lastProposal.version,
              baselineVersion: session.lastProposal.baselineVersion,
              scopeWidened: session.lastProposal.scopeWidened,
              selfApply: session.lastProposal.selfApply,
              doc: session.lastProposal.doc,
            },
    }
  }

  function flow(outcome: RepairOutcome, status: RepairSessionStatus | null): RepairFlowResult {
    return { outcome, status }
  }

  /** Route B's questions relay turn (the drafting shape, repair wording). */
  function buildQuestionAnswersTurn(questions: readonly string[], answersText: string): DraftingTurn {
    const content = [
      'Answers to your questions:',
      ...questions.map((question, index) => `${index + 1}. ${question}`),
      '',
      answersText,
      '',
      'Where an answer is missing or unsure, decide yourself from the document and the page snapshot; do not ask again.',
      'Reply with the FULL revised workflow document in the required format.',
    ].join('\n')
    return { role: 'user', content }
  }

  /** Route D's questions copy turn: the user asks them in any chat. */
  function buildQuestionsCopyTurn(questions: readonly string[]): DraftingTurn {
    const content = [
      'My answers to your questions:',
      ...questions.map((question, index) => `${index + 1}. ${question}`),
    ].join('\n')
    return { role: 'user', content }
  }

  /** The feedback turn an invalid repair reply loops back (its reason verbatim). */
  function buildRepairFeedbackTurn(reason: string): DraftingTurn {
    const content = ['Your repair reply was rejected.', '', `Reason: ${reason}`, '', ANSWER_FORMAT_CONTRACT].join('\n')
    return { role: 'user', content }
  }

  /** One provider send + repair screening, with the attempt recorded first. */
  async function sendAndProcess(session: RepairSessionState, activeDoc: WorkflowDocument): Promise<RepairFlowResult> {
    await consumeAttempt(session)
    if (session.sessionId === undefined) {
      session.sessionId = globalThis.crypto.randomUUID()
      await sessions.update(session.runId, async () => ({ next: session, result: null }))
    }
    const sessionId = session.sessionId
    let answer: string
    try {
      answer = await (
        await createProvider(session.provider, { workflowId: session.workflowId, sessionId, purpose: 'repair' })
      ).send(session.turns)
    } catch (error) {
      // Honest failure, session kept: the pending turn stays pending so a
      // retry (fresh start or the next answer) re-sends. Not refunded.
      await sessions.update(session.runId, async () => ({ next: session, result: null }))
      if (error instanceof DraftingApiError) {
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
    return handleAnswer(session, activeDoc, answer)
  }

  /**
   * Acts on one reply: questions open the questions round; a document
   * answer goes through `checkRepairAnswer` (screening, version+1, same id,
   * scope flag) and, on `ok`, lands as the stored proposal. Invalid replies
   * loop their reason back (route B auto-send within the budget; route D
   * becomes the next copy text).
   */
  async function handleAnswer(session: RepairSessionState, activeDoc: WorkflowDocument, answerText: string): Promise<RepairFlowResult> {
    // A questions-ONLY reply opens the questions round (the repair prompt
    // explicitly allows it); `checkRepairAnswer` would refuse it — the
    // service treats it as drafting's `needs_answers` instead.
    const parsed = parseDraftingAnswer(answerText)
    if (parsed.ok && parsed.workflow === undefined && parsed.questions.length > 0) {
      session.pendingQuestions = parsed.questions
      session.questionsTruncated = parsed.questionsTruncated
      session.pendingTurn = session.provider === 'manual' ? buildQuestionsCopyTurn(parsed.questions) : null
      session.status = 'active'
      await sessions.update(session.runId, async () => ({ next: session, result: null }))
      return flow({ kind: 'needs_answers', questions: parsed.questions, questionsTruncated: parsed.questionsTruncated }, await statusOf(session))
    }

    const check = checkRepairAnswer(answerText, activeDoc)
    if (!check.ok) {
      const feedback = buildRepairFeedbackTurn(check.reason)
      session.turns = [...session.turns, feedback]
      session.pendingTurn = feedback
      session.pendingQuestions = undefined

      if (session.provider === 'manual') {
        // Route D: the user is the transport — paste the feedback; their
        // next paste is the next attempt. No auto-send.
        session.status = 'active'
        await sessions.update(session.runId, async () => ({ next: session, result: null }))
        return flow({ kind: 'pending_paste' }, await statusOf(session))
      }

      // Route B: auto-send — within the budget only (checked BEFORE the
      // attempt; at the limit everything is kept, decision 6).
      const allowed = await canAttempt(session.workflowId, session.sessionAttempts, now())
      if (!allowed) {
        session.status = 'limit_reached'
        await sessions.update(session.runId, async () => ({ next: session, result: null }))
        await onLimitReached(session)
        return flow({ kind: 'limit_reached' }, await statusOf(session))
      }
      session.pendingTurn = null
      return sendAndProcess(session, activeDoc)
    }

    return storeProposal(session, activeDoc, check.workflow, check.scopeWidened)
  }

  /** The scope flag rides the doc's own change note (≤500 chars, model note kept). */
  function withScopeFlagNote(doc: WorkflowDocument): WorkflowDocument {
    const flag =
      'Scope widened by the repair (a domain was added or an effect changed): it must be approved by the user, never self-applied.'
    const base = doc.changeNote ?? 'The repair changed more than the failed step — review before approving.'
    const merged = `${base} ${flag}`.slice(0, CHANGE_NOTE_MAX_LENGTH)
    return { ...doc, changeNote: merged }
  }

  /**
   * The last SUCCESSFUL run's matched role/name for the failed step, across
   * run history (oldest → newest, so the LAST match wins). Design decision
   * 4's source (b): without it (and without a role= locator) the repair can
   * never self-apply.
   */
  async function lastPassedRoleName(workflowId: string, stepId: string): Promise<{ role: string; name: string } | null> {
    const history = await loadRunHistory()
    let found: { role: string; name: string } | null = null
    for (const record of history) {
      if (record.workflowId !== workflowId) continue
      for (const entry of record.state.log) {
        if (entry.stepId === stepId && entry.status === 'passed' && entry.matchedRole !== undefined && entry.matchedName !== undefined) {
          found = { role: entry.matchedRole, name: entry.matchedName }
        }
      }
    }
    return found
  }

  /** The serialized locator log the repair prompt quotes as DATA. */
  function locatorLog(doc: WorkflowDocument, stepId: string, historyRoleName: { role: string; name: string } | null, failureMessage: string): string {
    const lines: string[] = []
    const step = doc.steps.find((candidate) => candidate.id === stepId) as (WorkflowStep & { target?: { locators?: string[]; within?: unknown } }) | undefined
    const locators = step?.target?.locators ?? []
    lines.push('Declared locators (fallback order):')
    locators.forEach((locator, index) => lines.push(`  ${index + 1}. ${locator}`))
    if (step?.target?.within !== undefined) lines.push(`  within scope: ${JSON.stringify(step.target.within)}`)
    lines.push(
      historyRoleName !== null
        ? `Last successful run: locator matched an element with role "${historyRoleName.role}" and accessible name "${historyRoleName.name}".`
        : 'Last successful run: no matched role/name recorded for this step.',
    )
    lines.push(`This run: the step failed page-changed — ${failureMessage}`)
    return lines.join('\n')
  }

  /**
   * Validates the screened answer once more (the typed doc), appends the
   * scope flag to the change note when widened, computes the self-apply
   * gate, imports the version with `repair` provenance (autoApplied decided
   * AT IMPORT — the provenance is write-once and the setter would refuse
   * afterwards; see task 3.2's "decide the autoApplied value at import
   * time") and parks the proposal.
   */
  async function storeProposal(
    session: RepairSessionState,
    activeDoc: WorkflowDocument,
    workflow: unknown,
    scopeWidened: boolean,
  ): Promise<RepairFlowResult> {
    const validation = validateWorkflow(workflow)
    if (!validation.ok) {
      // Unreachable through checkRepairAnswer — an honest feedback loop if
      // the screening and the validator ever disagree.
      const feedback = buildRepairFeedbackTurn(validation.errors[0]?.message ?? 'the repaired document did not validate')
      session.turns = [...session.turns, feedback]
      session.pendingTurn = feedback
      session.status = 'active'
      await sessions.update(session.runId, async () => ({ next: session, result: null }))
      return flow({ kind: 'pending_paste' }, await statusOf(session))
    }
    const newDoc: WorkflowDocument = scopeWidened ? withScopeFlagNote(validation.doc) : validation.doc

    // The gate's inputs: the last successful run's matched role/name (run
    // history), the failed run's resolved inputs (for `expect`
    // interpolation) and the live page.
    const stepLogRoleName = await lastPassedRoleName(session.workflowId, session.stepId)
    const context = await loadRepairRunContext(session.runId)
    const resolvedInputs = context?.resolvedInputs ?? {}
    const liveSession = deps.liveSession ? await deps.liveSession() : null
    const activeCases = await loadActiveTestCasesFor(session.workflowId)

    let selfApply: RepairProposal['selfApply']
    // The version is imported EXACTLY ONCE, on every path: before the case
    // replays when they run (the gate's queue entries read the workflow
    // store, so an unstored version would be rejected pre-start), else
    // after the gate decision below.
    let imported = false
    const importOnce = async (): Promise<void> => {
      if (imported) return
      imported = true
      await importWorkflow(newDoc, { source: 'repair' })
    }
    if (liveSession === null) {
      selfApply = { ok: false, reason: 'the automation tab is gone, so the repaired target could not be checked on the live page' }
    } else if (activeCases.length > 0 && deps.runCaseReplays === undefined) {
      // TODO(add-repair-flow task 3.1): with the seam unwired, active cases
      // stay unreplayed — the approval screen's version gate
      // (`assertVersionGatePassed` in the approve-version handler) re-checks
      // them when the draft is approved. A self-apply needs the proof, so
      // the gate refuses here.
      selfApply = { ok: false, reason: 'saved test cases exist but the replay seam is unavailable, so the repair cannot prove they still pass' }
    } else {
      const live = createRepairLivePage(liveSession, { resolvedInputs, now: () => new Date(now()) })
      // Two-phase gate: everything but the cases first (a `false` here is
      // final — the cases conjunct can only turn ok into not-ok, never the
      // reverse), then the replay verdict for the remainder. The replays
      // need the version STORED (the gate queue entries read the workflow
      // store), so the import happens between the phases.
      const headless = await canSelfApply({
        oldDoc: activeDoc,
        newDoc,
        stepId: session.stepId,
        live,
        ...(stepLogRoleName !== null ? { stepLogRoleName } : {}),
        casesPass: activeCases.length === 0 ? undefined : true,
      })
      if (!headless.ok) {
        selfApply = headless
      } else if (activeCases.length === 0) {
        selfApply = { ok: true }
      } else {
        // The replays need the version STORED: import it now (provenance
        // `repair` only; the autoApplied stamp comes at the apply click),
        // then run the real replay (the version gate's queue entries + the
        // cached verdicts); false on any failure — an unproven case never
        // passes.
        await importOnce()
        const casesPass = await deps.runCaseReplays!(session.workflowId, newDoc.version)
        selfApply = casesPass ? { ok: true } : { ok: false, reason: 'a saved test case failed on replay' }
      }
    }

    // Provenance: the proposal imports as `source: 'repair'` ONLY — the
    // autoApplied stamp is NOT decided here. A gate-passing proposal is the
    // self-apply candidate, but the user may instead APPROVE it as a draft
    // (or walk away): the honest self-applied/approved split the gate
    // report counts needs the stamp to mean "this version actually applied
    // itself", so `applyProposal` stamps it one-way at the apply click
    // (`stampRepairAutoApplied`). A gate-refused or scope-widened proposal
    // can never receive the stamp.
    await importOnce()
    session.lastProposal = {
      version: newDoc.version,
      doc: newDoc,
      baselineVersion: activeDoc.version,
      scopeWidened,
      selfApply,
    }
    session.status = 'proposing'
    session.pendingTurn = null
    session.pendingQuestions = undefined
    await sessions.update(session.runId, async () => ({ next: session, result: null }))
    return flow({ kind: 'proposal_stored', version: newDoc.version, doc: newDoc, scopeWidened, selfApply }, await statusOf(session))
  }

  /** The chronic increment at the limit (task 3.4b) — only while no valid proposal exists. */
  async function onLimitReached(session: RepairSessionState): Promise<void> {
    if (session.lastProposal !== undefined) return
    if (deps.pauseRepairExhausted === undefined) return // the seam is unwired: nothing to pause, nothing to count against
    await recordRepairFailure(session.workflowId, {
      now: new Date(now()),
      detail: `the repair session for run ${session.runId} reached its attempt limit with no valid proposal`,
      pause: deps.pauseRepairExhausted,
      ...(deps.onSchedulesChanged !== undefined ? { onSchedulesChanged: deps.onSchedulesChanged } : {}),
    })
  }

  /** Resolves the armed hand-over capture into its outcome (draft or evidence). */
  async function settleHandover(session: RepairSessionState, armed: HandoverCaptureResult, tabId: number | null): Promise<RepairHandoverOutcome> {
    const seams = deps.handover
    const stop = async (): Promise<void> => {
      if (seams !== undefined && tabId !== null) await seams.stopCapture(tabId).catch(() => {})
    }

    if (armed.kind === 'timeout') {
      await stop()
      return { kind: 'timeout' }
    }
    if (armed.kind === 'cancelled') {
      await stop()
      return { kind: 'cancelled' }
    }

    const action = armed.action
    if (action.sensitive) {
      // Sensitive fields are dropped whole (the recorder's rule): the
      // password never even reaches the masking layer.
      await stop()
      return { kind: 'sensitive', message: 'The action was on a sensitive field — nothing was captured.' }
    }

    const record = await loadWorkflowRecord(session.workflowId)
    const activeVersion = record?.activeVersion
    const activeDoc = activeVersion !== undefined ? record?.versions[activeVersion]?.doc : undefined
    if (record === undefined || activeVersion === undefined || activeDoc === undefined) {
      await stop()
      return { kind: 'error', message: 'The workflow record is gone — the hand-over cannot build a draft.' }
    }

    if (roleNameOfAction(action) === null) {
      // No role/name: the capture becomes masked notes for the repair
      // prompt (the panel passes them into `repair-start` / an answer).
      await stop()
      const mapping = await getStorageDriver().get<Record<string, Record<string, { value: string; type?: unknown } | undefined>>>('recorderMappings')
      const entries = mapping?.[session.workflowId] ?? {}
      return { kind: 'evidence', evidence: maskPageText(serializeHandoverEvidence(action, null), entries) }
    }

    const versions = Object.keys(record.versions).map(Number)
    const nextVersion = versions.length === 0 ? 1 : Math.max(...versions) + 1
    const draft = buildHandoverDraft({ oldDoc: activeDoc, stepId: session.stepId, action, nextVersion })
    if (!draft.ok) {
      await stop()
      return { kind: 'error', message: draft.reason }
    }
    // NEVER self-applied (design decision 7): the user acted, so the draft
    // always goes through the normal approval screen.
    await importWorkflow(draft.doc, { source: 'repair' })
    session.lastProposal = {
      version: draft.doc.version,
      doc: draft.doc,
      baselineVersion: activeDoc.version,
      scopeWidened: false,
      selfApply: { ok: false, reason: HANDOVER_SELF_APPLY_REFUSAL },
    }
    session.status = 'proposing'
    session.pendingTurn = null
    await sessions.update(session.runId, async () => ({ next: session, result: null }))
    await stop()
    return { kind: 'draft_stored', version: draft.doc.version, doc: draft.doc }
  }

  return {
    /** Test/panel seam: whether a hand-over capture is currently armed. */
    handoverArmed(): boolean {
      return handover.isArmed()
    },

    /**
     * Starts (or replaces) the repair session for one waiting page-changed
     * run. Route D parks the copy text; the AI routes send turn 1 at once.
     */
    async startRepair(input: { runId: string; provider: RepairRoute; notes?: string }): Promise<RepairFlowResult> {
      const waiting = await loadWaitingRuns()
      const run = waiting.find((candidate) => candidate.runId === input.runId)
      if (run === undefined) return flow({ kind: 'no_run', message: 'The run is not waiting anymore — it ended, resumed or was repaired.' }, null)
      if (run.status !== 'ask-human' || run.waiting?.reason !== 'page-changed' || run.failure?.pageChanged === undefined) {
        return flow({ kind: 'not_repairable', message: 'Only a page-changed wait can be repaired.' }, null)
      }

      const record = await loadWorkflowRecord(run.workflowId)
      const activeVersion = record?.activeVersion
      const activeDoc = activeVersion !== undefined ? record?.versions[activeVersion]?.doc : undefined
      if (record === undefined || activeVersion === undefined || activeDoc === undefined) {
        return flow({ kind: 'bad_request', message: `Workflow "${run.workflowId}" has no active version to repair.` }, null)
      }

      // Route B validates the key BEFORE anything is created (route A has
      // no key — the device token is the credential, checked at send).
      if (input.provider !== 'manual' && input.provider !== 'hosted') {
        const key = await getDraftingKey(input.provider)
        if (key === undefined) return flow({ kind: 'no_key', provider: input.provider }, null)
      }
      // The SHARED rolling-day budget survives sessions (drafting spends it
      // too) — a fresh start on an exhausted workflow is refused first.
      const allowed = await canAttempt(run.workflowId, 0, now())
      if (!allowed) return flow({ kind: 'limit_reached' }, null)

      const stepId = run.waiting.stepId
      const kind = run.failure.pageChanged
      const failure = { kind, message: run.failure.message }
      const snapshot = await loadRepairSnapshot(input.runId)
      const historyRoleName = await lastPassedRoleName(run.workflowId, stepId)

      const turns = buildRepairTurns({
        doc: activeDoc,
        stepId,
        failure,
        locatorLog: locatorLog(activeDoc, stepId, historyRoleName, failure.message),
        snapshot: snapshot?.snapshot ?? '',
        notes: input.notes ?? '',
      })

      const session: RepairSessionState = {
        runId: input.runId,
        workflowId: run.workflowId,
        stepId,
        kind,
        provider: input.provider,
        turns,
        startedAt: new Date(now()).toISOString(),
        sessionAttempts: 0,
        status: 'active',
        pendingTurn: turns[0] ?? null,
      }
      await sessions.create(session)

      if (input.provider === 'manual') {
        // Route D: no network — the copy text is the first user turn.
        return flow({ kind: 'pending_paste' }, await statusOf(session))
      }
      return sendAndProcess(session, activeDoc)
    },

    /** Route-agnostic submission: a pasted reply (route D) or the answers (route B). */
    async submitAnswer(runId: string, text: string): Promise<RepairFlowResult> {
      const session = await sessions.get(runId)
      if (session === undefined) return flow({ kind: 'no_session' }, null)
      if (session.status === 'complete') return flow({ kind: 'session_closed' }, await statusOf(session))
      if (session.status === 'limit_reached') return flow({ kind: 'limit_reached' }, await statusOf(session))

      const record = await loadWorkflowRecord(session.workflowId)
      const activeVersion = record?.activeVersion
      const activeDoc = activeVersion !== undefined ? record?.versions[activeVersion]?.doc : undefined
      if (activeDoc === undefined) return flow({ kind: 'bad_request', message: 'The workflow record is gone — the repair cannot continue.' }, null)

      // Budget BEFORE the attempt is recorded (the limit keeps everything).
      const allowed = await canAttempt(session.workflowId, session.sessionAttempts, now())
      if (!allowed) {
        session.status = 'limit_reached'
        await sessions.update(runId, async () => ({ next: session, result: null }))
        await onLimitReached(session)
        return flow({ kind: 'limit_reached' }, await statusOf(session))
      }

      if (session.provider !== 'manual' && session.pendingQuestions !== undefined && session.pendingQuestions.length > 0) {
        // Route B, questions round: the text is the user's ANSWERS.
        const questions = session.pendingQuestions
        session.pendingQuestions = undefined
        session.turns = [...session.turns, buildQuestionAnswersTurn(questions, text)]
        session.pendingTurn = null
        return sendAndProcess(session, activeDoc)
      }

      // Paste semantics (route D always; route B's paste round): the text
      // is the model's reply.
      await consumeAttempt(session)
      session.turns = [...session.turns, { role: 'assistant', content: text }]
      return handleAnswer(session, activeDoc, text)
    },

    /** The EXACT pending user-turn text (route D); null without a pending turn. */
    async copyText(runId: string): Promise<string | null> {
      const session = await sessions.get(runId)
      return session?.pendingTurn?.content ?? null
    },

    /** Drops the session (the shared day budget stays; the wait is untouched). */
    async cancel(runId: string): Promise<void> {
      handover.cancel()
      await sessions.cancel(runId)
    },

    async state(runId: string): Promise<RepairSessionStatus | null> {
      const session = await sessions.get(runId)
      return session === undefined ? null : statusOf(session)
    },

    /**
     * Self-apply (task 3.2): only a `proposing` session whose gate said yes.
     * Activates the version, generates the change note when the doc lacks
     * one, appends the `repair` change-log entry, demotes autonomy ONE rung
     * (`repair-self-applied`), posts the `repair-applied` notice, records
     * what was fixed (the chronic reference) and restarts the occurrence.
     */
    async applyProposal(runId: string): Promise<RepairApplyResult> {
      const session = await sessions.get(runId)
      if (session === undefined) return { ok: false, error: 'No repair session exists for this run.' }
      if (session.status !== 'proposing' || session.lastProposal === undefined) {
        return { ok: false, error: 'There is no proposal to apply yet.' }
      }
      const proposal = session.lastProposal
      if (!proposal.selfApply.ok) {
        return { ok: false, error: 'This repair cannot apply itself — approve it as a draft instead.' }
      }

      const record = await loadWorkflowRecord(session.workflowId)
      const name = record?.name ?? session.workflowId
      const storedDoc = record?.versions[proposal.version]?.doc
      if (record === undefined || storedDoc === undefined) return { ok: false, error: 'The proposed version is not stored anymore.' }

      // The version history reads `doc.changeNote` — a self-applied repair
      // always names itself there (generated when the model sent none).
      const changeNote =
        storedDoc.changeNote ??
        `Repair: step "${session.stepId}" locator updated after the page changed (${session.kind}) — applied automatically.`.slice(0, CHANGE_NOTE_MAX_LENGTH)
      const finalDoc: WorkflowDocument = storedDoc.changeNote === changeNote ? storedDoc : { ...storedDoc, changeNote }
      if (finalDoc !== storedDoc) await importWorkflow(finalDoc) // same-version upsert: doc + importedAt refresh, provenance kept

      // The stamp (task 4.3): the version actually applied itself — one-way,
      // repair-sourced only, and only now that the apply really happened.
      await stampRepairAutoApplied(session.workflowId, proposal.version)
      await setActiveVersion(session.workflowId, proposal.version)
      const at = new Date(now())
      await appendChangeLog(session.workflowId, {
        at: at.toISOString(),
        kind: 'repair',
        version: proposal.version,
        detail: changeNote,
      })
      await applyAutonomy(session.workflowId, (current) => applyRepairDemotion(current, at.toISOString()), at.toISOString())
      await addDeviceNotice(
        {
          kind: 'repair-applied',
          workflowId: session.workflowId,
          workflowName: name,
          text: `"${name}" healed itself: step ${session.stepId} was repaired automatically and the next run uses version ${proposal.version}.`,
        },
        at,
      )
      // The chronic detector's reference: the repaired version failing
      // page-changed at THIS step counts a failed repair (task 3.4).
      await saveRepairFixed(session.workflowId, { stepId: session.stepId, version: proposal.version, at: at.toISOString() })

      session.status = 'complete'
      session.pendingTurn = null
      await sessions.update(runId, async () => ({ next: session, result: null }))

      // RESTART, not resume (design decision 2): the same occurrence from
      // step one with the new active version. The restart also removes the
      // waiting run, its repair context and the snapshot, and resumes a
      // page-changed (list-missing) pause — never a repair-exhausted one.
      const restart = deps.restart
      if (restart === undefined) return { ok: true, version: proposal.version, restartedRunId: null }
      const outcome = await restart(runId)
      return outcome.ok ? { ok: true, version: proposal.version, restartedRunId: outcome.runId } : { ok: false, error: outcome.error }
    },

    /**
     * The approval hook (task 3.2): called by the background's
     * approve-version handler AFTER the version was approved + activated.
     * When the approved version carries `repair` provenance and a
     * page-changed run of the workflow still waits, the occurrence restarts
     * with the new version (and the repaired step is recorded for the
     * chronic detector). Returns whether a restart happened.
     */
    async notifyVersionApproved(workflowId: string, version: number): Promise<boolean> {
      const record = await loadWorkflowRecord(workflowId)
      if (record?.versions[version]?.provenance?.source !== 'repair') return false
      const waiting = await loadWaitingRuns()
      const run = waiting.find((candidate) => candidate.workflowId === workflowId && candidate.waiting?.reason === 'page-changed')
      if (run === undefined) return false
      const context = await loadRepairRunContext(run.runId)
      const stepId = context?.stepId ?? run.waiting?.stepId ?? ''
      await saveRepairFixed(workflowId, { stepId, version, at: new Date(now()).toISOString() })
      const restart = deps.restart
      if (restart === undefined) return false
      const outcome = await restart(run.runId)
      return outcome.ok
    },

    /**
     * The hand-over capture (task 3.3): arms the one-shot recorder capture
     * in the run's tab, brings the window forward, and answers with the
     * draft (role+name captured) or the masked evidence (for the panel to
     * pass into the session as notes). `cancelHandover` or the 5-minute
     * window disarms.
     */
    async startHandover(runId: string): Promise<RepairHandoverOutcome> {
      const waiting = await loadWaitingRuns()
      const run = waiting.find((candidate) => candidate.runId === runId)
      if (run === undefined) return { kind: 'no_run', message: 'The run is not waiting anymore — nothing to do by hand.' }
      if (run.waiting?.reason !== 'page-changed') return { kind: 'no_run', message: 'Only a page-changed wait offers a hand-over.' }
      const session = await sessions.get(runId)
      if (session === undefined) return { kind: 'no_session', message: 'Start the repair session first — the hand-over feeds it.' }

      const seams = deps.handover
      if (seams === undefined) return { kind: 'error', message: 'The hand-over capture is not wired in this build.' }
      const tabId = await seams.tabForRun(runId)
      if (tabId === null) return { kind: 'no_tab', message: 'The automation tab is gone — reopen it by resuming the run.' }

      await seams.raiseWindow()
      await seams.focusTab(tabId)
      try {
        await seams.injectCapture(tabId)
      } catch (error) {
        return { kind: 'error', message: `The capture could not be armed: ${error instanceof Error ? error.message : String(error)}` }
      }

      armedTabId = tabId
      const armed = await handover.arm()
      armedTabId = null
      return settleHandover(session, armed, tabId)
    },

    /** Cancels the armed capture (the panel's back-out; the tab's controller stops). */
    async cancelHandover(runId: string): Promise<void> {
      handover.cancel()
      const seams = deps.handover
      if (seams !== undefined) {
        const tabId = await seams.tabForRun(runId)
        if (tabId !== null) await seams.stopCapture(tabId).catch(() => {})
      }
    },

    /**
     * The recorder frame inlet (the background routes `recorder-capture`
     * frames here first while a hand-over capture is armed). True when
     * consumed — the recorder session never sees it. Only the ARMED tab's
     * frames count.
     */
    handleRecorderFrame(raw: unknown, sender: { tab?: { id?: number } | null }): boolean {
      if (!handover.isArmed()) return false
      if (armedTabId === null || sender.tab?.id !== armedTabId) return false
      if (typeof raw !== 'object' || raw === null) return false
      const record = raw as { type?: unknown; action?: unknown }
      if (record.type !== 'recorder-capture' || typeof record.action !== 'object' || record.action === null) return false
      return handover.deliver(record.action as CapturedAction)
    },
  }
}
