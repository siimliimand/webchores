/**
 * The runner host (tasks 4.6, 4.9, 4.11 — the queue/runner heart).
 *
 * One active run at a time; queued runs persist (chrome.storage.local via
 * the stores) and survive restarts; waiting runs (sign-in-requested,
 * ask-human) do NOT hold the slot — they keep their automation tab and
 * resume only when the device is free again. Every state change flows
 * through the stores; nothing durable lives in this module except the
 * active run's document cache (a pure read-through to the workflow store).
 *
 * Concurrency model (MV3 service worker, single-threaded):
 * - `maybeStartNext` is guarded by a `starting` flag so two triggers cannot
 *   start the same entry twice; the drain loop retries the NEXT entry after
 *   every rejection (missing permission, precheck refusal, duplicate).
 * - `advanceActive` is deliberately NOT serialized: the watchdog deadline
 *   must be able to overtake a stuck step execution (design decision 6).
 *   Instead every persisted result is guarded against stale writes — a
 *   racing event that already finalized the run wins, the loser is dropped
 *   (the machine itself also swallows events on terminal states).
 */

import {
  advance,
  canTransition,
  implementedStepTypes,
  isTerminal,
  isWaiting,
  prechecks,
  startRun,
  type MachineEvent,
  type RunState,
  type StepLogEntry,
} from '@bwa/interpreter'
import { defaultTimeoutMs, lateWindowEnd, resolveInputs, type WorkflowDocument, type WorkflowStep } from '@bwa/workflow-schema'
import { applyBadge, deriveBadge } from '../lib/badge'
import { computeApprovalRequest } from '../lib/approval'
import {
  addSucceededKey,
  addWaitingRun,
  dequeueRun,
  enqueueRun,
  loadActiveRun,
  loadAwaySummary,
  loadKillSwitch,
  loadRunHistory,
  loadRunQueue,
  loadSignInRequests,
  loadSignInResolvedSites,
  loadStoredAttachments,
  loadSucceededKeys,
  loadWaitingRuns,
  loadWorkflows,
  loadWorkflowRecord,
  removeSignInResolvedSites,
  removeWaitingRun,
  setActiveRun,
  type QueueEntry,
} from '../lib/stores'
import { runtimeId } from '../lib/runtime'
import { newRunId } from './ids'
import { createKeepAwake, type KeepAwake } from './keepAwake'
import { engageKillSwitchFlow, releaseKillSwitchFlow } from './killSwitch'
import { describeMissingPermission, makeQueueEntry, originToDomain, queuedRunState, resolveIdempotencyKey, runDueInstant } from './queue'
import { loadReplayDoc } from './replay'
import { recordSelfTestOutcome } from './selfTest'
import { recordTrialOutcome } from './trialRuns'
import { recordRunOutcome } from './reporting'
import { recoverRunsFlow } from './resume'
import { isSiteAtCap, primarySiteOf, SITE_CAP_WINDOW_MS, SITE_RUNS_PER_HOUR } from './siteCap'
import {
  armSignInExpiry,
  clearSignInExpiry,
  createSignInManager,
  scheduleGroupedEmailSoon,
  siteKeyFor,
} from './signIn'
import { buildStatusSnapshot } from './status'
import { pauseWorkflowScheduleNow } from './scheduler'
import type { Host, HostDeps, MaybeStartReason, OnDemandResult } from './types'
import { clearStepDeadline, armStepDeadline, parseStepAlarmName } from './watchdog'
import { recordCaseReplayOutcome } from './versionGate'
import { createWindowManager, type AutomationWindowManager } from './windowManager'

/** Pre-start failures that dequeue the entry and let the next one try. */
const PRE_START_FAILURE = {
  WORKFLOW_VERSION_MISSING: 'WORKFLOW_VERSION_MISSING',
  PERMISSION_MISSING: 'PERMISSION_MISSING',
  IDEMPOTENCY_KEY: 'IDEMPOTENCY_KEY',
  /** A replay entry whose recording is missing/unrunnable (task 4.1 of add-recorder). */
  REPLAY_RECORDING_MISSING: 'REPLAY_RECORDING_MISSING',
  /**
   * A case-replay entry (add-ratings-and-autonomy task 3.3) whose gated
   * version has no stored document in the WORKFLOW store — the gate never
   * guesses a recording or an active version: it replays the pinned version
   * or refuses.
   */
  CASE_REPLAY_VERSION_DOC_MISSING: 'CASE_REPLAY_VERSION_DOC_MISSING',
  /**
   * A case-replay entry whose version doc declares write access: the gate
   * is READ-ONLY by design (design decision 6), and write-workflow levels
   * are phase 5 — until then a write version cannot pass a case.
   */
  CASE_REPLAY_WRITES_DOC: 'CASE_REPLAY_WRITES_DOC',
} as const

export function createHost(deps: HostDeps): Host & { automation: AutomationWindowManager } {
  const automation: AutomationWindowManager = createWindowManager(deps)
  /** Keep-awake while a run occupies the slot (task 5.3); no-op without a power dep. */
  const keepAwake: KeepAwake = createKeepAwake(deps.power)

  /**
   * The sign-in request lifecycle (task 6.2/6.4). Stateless over the stores
   * (a second instance in the scheduler shares the same locked keys).
   */
  const signIn = createSignInManager({ now: deps.now, onChanged: () => recomputeBadge(), extId: runtimeId() })

  /**
   * Runs resumed at least once since their last terminal state: when such a
   * run waits AGAIN (still signed out), it re-raises/joins WITHOUT a second
   * email (delta: "the run joins the open request and no second email").
   * The flag is PERSISTED on the waiting-run entry itself (`resumedOnce`,
   * task 9.13/B1) — an in-memory set would lose it on a service-worker
   * restart and cost a second email across a resume → re-wait race.
   */

  /**
   * Runs already resumed during the CURRENT resolved-sites wave (cleared on
   * every NEW site resolution): the wave never re-resumes a run that just
   * bounced back to waiting, so the self-correcting chain stays bounded.
   */
  const waveTouched = new Set<string>()

  /** Read-through cache of the doc each active run was started with (survives via the workflow store on restart). */
  const docCache = new Map<string, WorkflowDocument>()

  let starting = false

  function cacheKey(workflowId: string, version: number): string {
    return `${workflowId}@${version}`
  }

  /** Doc for an exact queue-entry version (start path). */
  async function loadDocFor(workflowId: string, version: number): Promise<WorkflowDocument | undefined> {
    const cached = docCache.get(cacheKey(workflowId, version))
    if (cached !== undefined) return cached
    const record = await loadWorkflowRecord(workflowId)
    const doc = record?.versions[version]?.doc
    if (doc !== undefined) docCache.set(cacheKey(workflowId, version), doc)
    return doc
  }

  /**
   * The doc an entry STARTS with (task 3.2, design decision 6): a pending
   * SCHEDULED occurrence runs with whatever version is current when it
   * starts — its due-time inputs stand (they were resolved against its due
   * time at enqueue). On-demand entries keep the version they were enqueued
   * with: the user clicked that version's Run button. Replay entries build
   * a transient document (handled by the caller).
   */
  async function loadDocForEntry(entry: QueueEntry): Promise<WorkflowDocument | undefined> {
    if (entry.occurrence === null) return loadDocFor(entry.workflowId, entry.version)
    const record = await loadWorkflowRecord(entry.workflowId)
    const current = record?.activeVersion
    return loadDocFor(entry.workflowId, current ?? entry.version)
  }

  /**
   * Doc for a recovered/waiting run. Replay runs (task 4.1 of add-recorder,
   * additive `replay` flag) rebuild the transient document from the recording
   * store; a CASE-replay run (add-ratings-and-autonomy task 3.3) reads the
   * WORKFLOW STORE's pinned version — it gates a real version, so its
   * document is the version doc, never a recording. Workflow runs read their
   * cached version, else the record's active (or newest) version. Accepts a
   * bare workflow id too — the recovery slice (`RecoverHost`) still declares
   * the legacy string signature.
   */
  async function loadRunDoc(run: Pick<RunState, 'workflowId' | 'replay' | 'caseReplay'> | string): Promise<WorkflowDocument | undefined> {
    const ref = typeof run === 'string' ? { workflowId: run } : run
    if (ref.replay === true && ref.caseReplay !== undefined) return loadDocFor(ref.workflowId, ref.caseReplay.version)
    if (ref.replay === true) return loadReplayDoc(ref.workflowId, deps.recordings, deps.mappingEntries)
    const workflowId = ref.workflowId
    const record = await loadWorkflowRecord(workflowId)
    if (record === undefined) return undefined
    const version = record.activeVersion ?? Math.max(...Object.keys(record.versions).map(Number))
    if (!Number.isFinite(version)) return undefined
    return loadDocFor(workflowId, version)
  }

  async function isHeld(): Promise<boolean> {
    return (await loadKillSwitch()) !== null
  }

  /* ---------------------------------------------------------------- */
  /* Watchdog                                                         */
  /* ---------------------------------------------------------------- */

  function stepTimeoutMs(step: WorkflowStep | undefined): number {
    if (step === undefined) return defaultTimeoutMs
    const timeout = 'expect' in step ? step.expect?.timeoutMs : undefined
    return timeout ?? defaultTimeoutMs
  }

  function stepAt(doc: WorkflowDocument, state: RunState): WorkflowStep | undefined {
    return doc.steps[state.stepIndex]
  }

  function armWatchdog(state: RunState, doc: WorkflowDocument | undefined): void {
    if (doc === undefined) return
    const step = stepAt(doc, state)
    if (step === undefined) return
    armStepDeadline(deps.alarms, state.runId, step.id, stepTimeoutMs(step))
  }

  /** Clear the alarm of the step that was in flight (the persisted step index). */
  function clearWatchdog(state: RunState, doc: WorkflowDocument | undefined): void {
    if (doc === undefined) return
    const step = stepAt(doc, state)
    if (step === undefined) return
    void clearStepDeadline(deps.alarms, state.runId, step.id)
  }

  /* ---------------------------------------------------------------- */
  /* Bookkeeping: history + outbox (every terminal AND waiting state)  */
  /* ---------------------------------------------------------------- */

  /**
   * Task 8.2: the shared outcome reporter fills the ingest contract's
   * fields (workflow name, started/finished, scheduled due time, trigger
   * kind, notice flag, full per-step log) identically for terminal AND
   * waiting states. Waiting entries carry `finishedAt: null` +
   * `noticeWanted: false`; the backend applies results last-write-wins per
   * (device, runId), so the later terminal entry wins.
   */
  async function recordOutcome(state: RunState, doc?: WorkflowDocument): Promise<void> {
    await recordRunOutcome(state, {
      now: deps.now(),
      ...(doc !== undefined ? { workflowName: doc.name } : {}),
    })
  }

  /**
   * Strips the resume bookkeeping flag from a state destined for history or
   * the outbox — the flag is the waiting store's business, never a report
   * field.
   */
  function clearResumedOnce(state: RunState): RunState {
    return state.resumedOnce === undefined ? state : { ...state, resumedOnce: undefined }
  }

  /**
   * The closing step-log entry a USER stop appends (add-waiting-run-stop
   * design decision 1: "step log entry 'stopped by user'"). `type: 'stop'`
   * is the host's own annotation, not a workflow step type, and
   * `status: 'skipped'` reads "never executed"; the human-readable warning
   * names who ended the run. Never page content (task 8.1).
   */
  function stoppedByUserEntry(stepId: string): StepLogEntry {
    const iso = deps.now().toISOString()
    return { stepId, type: 'stop', status: 'skipped', startedAt: iso, endedAt: iso, warnings: ['stopped by user'] }
  }

  async function recomputeBadge(): Promise<void> {
    if (deps.badge === undefined) return
    const [activeRun, waitingRuns, killSwitch, signInRequests, awaySummary] = await Promise.all([
      loadActiveRun(),
      loadWaitingRuns(),
      loadKillSwitch(),
      loadSignInRequests(),
      loadAwaySummary(),
    ])
    const { state } = deriveBadge({
      held: killSwitch !== null,
      activeRun,
      waitingRuns,
      openSignInRequests: signInRequests.length,
      awayUnseen: awaySummary !== null && !awaySummary.seen,
    })
    await applyBadge(deps.badge, state)
  }

  /**
   * When a waiting run's sign-in late window ends (task 6.4, migrated by
   * task 2.1 of add-offline-aware-scheduling): a run WITH an occurrence uses
   * the contractual occurrence-based `lateWindowEnd` (design decision 7 —
   * the default window is the gap to the NEXT occurrence, capped at 7 days,
   * not a flat 2 days). An on-demand run has NO occurrence and therefore NO
   * late-run window: `null` — the caller must not arm an expiry, because the
   * run-observability spec requires an on-demand run to wait until the user
   * responds or stops it. (The former flat 2-day static fallback expired the
   * wait behind the user's back — defect 5 of fix-offline-and-recorder-review.)
   */
  function signInExpiryWhen(run: Pick<RunState, 'workflowId' | 'occurrence'>, doc: WorkflowDocument | undefined, due: Date): number | null {
    const trigger = doc?.trigger
    if (run.occurrence !== null && trigger !== undefined) {
      return lateWindowEnd(
        // `localDueIso` is unused by the window computation (it reads the
        // workflow id + due instant only) and is not persisted on the run.
        { workflowId: run.workflowId, dueTime: due, dueTimeIso: run.occurrence.dueTimeIso, localDueIso: '' },
        trigger,
      ).getTime()
    }
    return null
  }

  /**
   * Re-arm every waiting sign-in run's late-window expiry (task 6.4, the
   * service-worker restart path): alarms are wiped on extension updates, so
   * the window ends are rebuilt from the waiting runs' occurrence due times
   * + the contractual window (occurrence-based default where the occurrence
   * is in hand — see `signInExpiryWhen`). Occurrence-less waits arm NOTHING
   * (they never expire), so a restart cannot resurrect an expiry for them.
   * Idempotent — chrome.alarms replaces same-named alarms.
   */
  async function rearmWaitingExpiryAlarms(): Promise<void> {
    for (const run of await loadWaitingRuns()) {
      if (run.status !== 'sign-in-requested') continue
      const due = runDueInstant(run)
      if (due === null) continue
      const doc = await loadRunDoc(run)
      const expiryMs = signInExpiryWhen(run, doc, due)
      if (expiryMs === null) continue // on-demand: no window, no expiry — the wait ends only by user action
      armSignInExpiry(deps.alarms, run.runId, expiryMs)
    }
  }

  /* ---------------------------------------------------------------- */
  /* Result persistence                                               */
  /* ---------------------------------------------------------------- */

  function sameProgress(a: RunState, b: RunState): boolean {
    return a.status === b.status && a.stepIndex === b.stepIndex && a.log.length === b.log.length && a.restartCount === b.restartCount
  }

  /**
   * Terminal: idempotency key, history + outbox, tab registry, slot freed.
   * The slot frees → the keep-awake releases (task 5.3). A stale sign-in
   * expiry alarm is cleared defensively; the run leaves the resume bookkeeping.
   *
   * HARDEN-RUN-CORRECTNESS (task 3.3, design decision 7): a run that
   * finalized `failed-and-notified` under `onFailure.then:
   * 'pause_and_notify'` carries `pauseSchedule: true` — the engine set it
   * iff the failure ended the run. The host pauses that workflow's schedule
   * (no further occurrences, alarms cleared, side-panel notice) until the
   * user resumes it; resume re-sets `enabledAt` (the scheduler's
   * resumeSchedule).
   */
  /**
   * The readiness-evidence hook (add-readiness-check tasks 3.2/3.3): a
   * SELF-TEST run stores its per-step comparison report and a TRIAL run
   * stores its outcome + prompt evidence, each under (workflow, version).
   * Called BEFORE the outcome record — the terminal record consumes the
   * run's stored-attachment refs, and the trial prompt shows the file — and
   * each store is guarded: an evidence failure must never break the run's
   * finalization.
   */
  async function recordReadinessEvidence(next: RunState, doc: WorkflowDocument | undefined): Promise<void> {
    if (next.selfTest === undefined && next.trial === undefined) return
    if (doc === undefined) return
    const files = await loadStoredAttachments(next.runId)
    await recordSelfTestOutcome(next, doc, { recordings: deps.recordings, mappingEntries: deps.mappingEntries, now: deps.now() }, files)
    await recordTrialOutcome(next, doc, deps.now(), files)
  }

  async function finalizeTerminal(next: RunState, doc: WorkflowDocument | undefined): Promise<void> {
    await recordReadinessEvidence(next, doc)
    // add-ratings-and-autonomy (task 3.3, design decision 6): a TEST-CASE
    // gate replay's verdict is evaluated and cached BEFORE the outcome
    // record — the terminal record consumes the run's stored-attachment
    // refs, and the file facts ARE those refs. Guarded: a cache failure
    // must never break the run's finalization.
    await recordCaseReplayOutcome(next)
    if (next.status === 'succeeded' && doc !== undefined && next.replay !== true) {
      // add-readiness-check (task 2.2, design decision 2): a "Nothing to
      // fetch this time" success (`nothingFound: true` — the interpreter set
      // it on the item step's `nothingFound: "succeed_empty"` ending) records
      // NO idempotency key, so a later on-demand run for the same month can
      // still fetch the item once it appears. Every other success records.
      // add-ratings-and-autonomy (design decision 6): a REPLAY run never
      // records a key either — a recording replay's transient doc declares
      // none anyway, but a CASE replay runs a real version's doc, which
      // may; recording it would make the gate's diagnostic run suppress a
      // later real fetch (or mark one as done that never happened).
      if (next.nothingFound !== true) {
        const key = resolveIdempotencyKey(doc, next.resolvedInputs)
        if (key.kind === 'resolved') await addSucceededKey(key.key)
      }
    }
    await recordOutcome(clearResumedOnce(next), doc)
    if (next.pauseSchedule === true) {
      const paused = await pauseWorkflowScheduleNow(next.workflowId, deps.alarms, deps.now())
      if (paused) deps.onSchedulesChanged?.()
    }
    await clearSignInExpiry(deps.alarms, next.runId)
    waveTouched.delete(next.runId)
    await automation.forgetRun(next.runId)
    await setActiveRun(null)
    keepAwake.release()
    await recomputeBadge()
  }

  /**
   * Waiting: the run releases the slot but KEEPS its tab (registry entry
   * stays). Waiting runs do not keep the machine awake — the keep-awake
   * releases with the slot; the resumed run re-acquires it.
   *
   * Sign-in waits (task 6.2/6.4): raise-or-join the site's request (a
   * resumed run that waits again joins/re-raises WITHOUT a second email),
   * and arm the late-window expiry at the occurrence's window end — the
   * resume path clears the alarm, and a wait re-arms it. An occurrence-less
   * (on-demand) wait arms NOTHING: with no occurrence there is no window,
   * and the run waits until the user responds or stops it.
   */
  async function finalizeWaiting(next: RunState, doc: WorkflowDocument | undefined): Promise<void> {
    await addWaitingRun(next)
    await recordOutcome(clearResumedOnce(next), doc)
    if (next.waiting?.reason === 'sign-in' && doc !== undefined) {
      // Adopt the pending first-navigate tab BEFORE the request goes out
      // (fix regression): a first-step pause arms no step watchdog and — for
      // an on-demand run, no occurrence, no window — no expiry alarm, so the
      // adapter's alarm-driven settle can never fire and the tab would never
      // reach the registry the page-ready observation maps tabs through.
      await deps.settleRunTab?.(next.runId)
      await signIn.raiseOrJoin({
        site: primarySiteOf(doc),
        source: 'run',
        runId: next.runId,
        // The persisted `resumedOnce` flag (task 9.13/B1): a resumed run
        // that waits again joins/re-raises WITHOUT a second email — across
        // service-worker restarts too, the flag rides the stored entry.
        notify: next.resumedOnce !== true,
      })
      const due = runDueInstant(next)
      if (due !== null) {
        const expiryMs = signInExpiryWhen(next, doc, due)
        if (expiryMs !== null) armSignInExpiry(deps.alarms, next.runId, expiryMs)
      }
    }
    await setActiveRun(null)
    keepAwake.release()
    await recomputeBadge()
  }

  /**
   * Persist the result of `startRun` for a freshly started entry. No stale
   * guard needed: the `starting` flag makes the start path exclusive.
   */
  async function applyStartResult(next: RunState, doc: WorkflowDocument): Promise<'occupied' | 'freed'> {
    if (isTerminal(next.status)) {
      await finalizeTerminal(next, doc)
      return 'freed'
    }
    if (isWaiting(next.status)) {
      await finalizeWaiting(next, doc)
      return 'freed'
    }
    await setActiveRun(next)
    keepAwake.acquire() // a run is ACTIVE: the machine stays awake until the slot frees
    armWatchdog(next, doc)
    await recomputeBadge()
    return 'occupied'
  }

  /**
   * Persist the result of one `advance` event, guarded against a racing
   * event that already moved or finalized the run (deadline overtaking a
   * stuck step is the point of the watchdog).
   */
  async function applyAdvanceResult(
    next: RunState,
    doc: WorkflowDocument | undefined,
    advancedFrom: RunState,
  ): Promise<'running' | 'finalized' | 'skipped'> {
    const stored = await loadActiveRun()
    if (stored === null || stored.runId !== next.runId || isTerminal(stored.status)) return 'skipped'
    if (!sameProgress(stored, advancedFrom)) return 'skipped'

    // The step that was in flight (its alarm is the armed one) is done either way.
    clearWatchdog(stored, doc)

    if (isTerminal(next.status)) {
      await finalizeTerminal(next, doc)
      await maybeStartNext('slot-freed')
      return 'finalized'
    }
    if (isWaiting(next.status)) {
      await finalizeWaiting(next, doc)
      await maybeStartNext('slot-freed')
      return 'finalized'
    }
    await setActiveRun(next)
    armWatchdog(next, doc)
    await recomputeBadge()
    return 'running'
  }

  /* ---------------------------------------------------------------- */
  /* The queue drain (maybeStartNext + one entry's start attempt)      */
  /* ---------------------------------------------------------------- */

  /** A pre-start failure: terminal state recorded, entry dequeued, next entry tried. */
  async function rejectEntry(entry: QueueEntry, status: RunState['status'], failure: RunState['failure'], doc?: WorkflowDocument): Promise<void> {
    const state = queuedRunState(entry)
    const rejected: RunState = {
      ...state,
      status,
      failure,
    }
    await dequeueRun(entry.runId)
    await recordOutcome(rejected, doc)
  }

  /** The pre-run permission gate (decision 8): check only, NEVER prompt. */
  async function firstMissingPermission(doc: WorkflowDocument): Promise<{ kind: 'origin'; domain: string } | { kind: 'permission'; name: string } | null> {
    const request = computeApprovalRequest(doc)
    if (request.origins.length > 0 && !(await deps.permissions.contains({ origins: request.origins }))) {
      for (const origin of request.origins) {
        if (!(await deps.permissions.contains({ origins: [origin] }))) {
          return { kind: 'origin', domain: originToDomain(origin) }
        }
      }
    }
    if (request.optionalPermissions.length > 0 && !(await deps.permissions.contains({ permissions: request.optionalPermissions }))) {
      for (const permission of request.optionalPermissions) {
        if (!(await deps.permissions.contains({ permissions: [permission] }))) {
          return { kind: 'permission', name: permission }
        }
      }
    }
    return null
  }

  /**
   * Try to start one queued entry. Returns false when the entry was
   * REJECTED (recorded + dequeued) so the drain loop continues with the
   * next one; true when a run now occupies the slot.
   */
  async function tryStart(entry: QueueEntry): Promise<boolean> {
    // Replay entries (task 4.1 of add-recorder) rebuild the transient document
    // from the recording store (+ the mapping record for synthetic inputs);
    // CASE-replay entries (add-ratings-and-autonomy task 3.3, marked
    // `caseReplay` AND `replay`) read the WORKFLOW STORE's pinned version —
    // they gate a real version, so the version doc is the honest source and
    // the recording store is never consulted; workflow entries read their
    // start-time version (task 3.2: the CURRENT version for scheduled
    // occurrences, the pinned one for on-demand).
    const doc =
      entry.caseReplay !== undefined
        ? await loadDocForEntry(entry)
        : entry.replay === true
          ? await loadReplayDoc(entry.workflowId, deps.recordings, deps.mappingEntries)
          : await loadDocForEntry(entry)
    if (doc === undefined) {
      const caseReplay = entry.caseReplay !== undefined
      await rejectEntry(entry, 'failed-and-notified', {
        code: caseReplay
          ? PRE_START_FAILURE.CASE_REPLAY_VERSION_DOC_MISSING
          : entry.replay === true
            ? PRE_START_FAILURE.REPLAY_RECORDING_MISSING
            : PRE_START_FAILURE.WORKFLOW_VERSION_MISSING,
        message: caseReplay
          ? `Workflow "${entry.workflowId}" has no version ${entry.caseReplay?.version ?? entry.version} stored; the test-case replay of that version cannot start.`
          : entry.replay === true
            ? `Recording "${entry.workflowId}" is missing or cannot run as a workflow; the replay cannot start.`
            : `Workflow "${entry.workflowId}" has no version ${entry.version}; the queued run cannot start.`,
      })
      return false
    }

    // 0. Case-replay gate (add-ratings-and-autonomy task 3.3): the version
    //    gate is READ-ONLY by design (design decision 6) — a version that
    //    declares write access cannot be gated by a replay until write-workflow
    //    levels land (phase 5). Refused before anything runs. (`writes` is a
    //    literal `false` in the current schema, so the honest form is "does
    //    the doc DECLARE anything other than read-only" — that also covers a
    //    future widening of the field.)
    if (entry.caseReplay !== undefined && doc.permissions.writes !== false) {
      await rejectEntry(entry, 'failed-and-notified', {
        code: PRE_START_FAILURE.CASE_REPLAY_WRITES_DOC,
        message: `Workflow "${entry.workflowId}" version ${entry.caseReplay.version} declares write access; the test-case gate replays read-only versions only.`,
      }, doc)
      return false
    }

    // 1. Permission gate — missing access fails-and-notifies NAMING it.
    const missing = await firstMissingPermission(doc)
    if (missing !== null) {
      await rejectEntry(entry, 'failed-and-notified', {
        code: PRE_START_FAILURE.PERMISSION_MISSING,
        message: describeMissingPermission(missing),
      }, doc)
      return false
    }

    // 2. Interpreter prechecks — unsupported types, read-only, idempotency.
    //    Task 3.4 (design decision 5): a CONFIRMED on-demand re-run bypasses
    //    ONLY its own key (the user answered "Fetch again?"); scheduled
    //    runs never bypass, and every other succeeded key still gates.
    //    add-ratings-and-autonomy (design decision 6): REPLAY entries are
    //    diagnostic — they neither dedupe against succeeded keys nor run
    //    with one. A recording replay's transient doc never declares a key
    //    anyway, but a CASE replay runs a real version's doc that may: an
    //    earlier fetch of the same month would otherwise skip the gate's
    //    replay as a duplicate and the case could never be answered.
    const key = resolveIdempotencyKey(doc, entry.resolvedInputs)
    if (key.kind === 'error') {
      await rejectEntry(entry, 'failed-and-notified', { code: PRE_START_FAILURE.IDEMPOTENCY_KEY, message: key.message }, doc)
      return false
    }
    const isConfirmedRerun = entry.rerun === true && entry.trigger === 'on-demand'
    const isReplayEntry = entry.replay === true
    const storedKeys = isReplayEntry ? new Set<string>() : new Set(await loadSucceededKeys())
    const effectiveKeys =
      isConfirmedRerun && key.kind === 'resolved'
        ? new Set([...storedKeys].filter((candidate) => candidate !== key.key))
        : storedKeys
    const idempotencyKey = !isReplayEntry && key.kind === 'resolved' ? key.key : undefined
    const gate = prechecks(doc, {
      supportedStepTypes: implementedStepTypes(),
      succeededKeys: effectiveKeys,
      resolvedInputs: entry.resolvedInputs,
      idempotencyKey,
    })
    if (gate.kind === 'refused') {
      const first = gate.refusals[0]
      await rejectEntry(entry, 'failed-and-notified', {
        code: first?.code ?? 'STEP_FAILED',
        ...(first?.stepId !== undefined ? { stepId: first.stepId } : {}),
        message: `The run is refused before its first step: ${gate.refusals.map((refusal) => refusal.message).join(' ')}`,
      }, doc)
      return false
    }
    if (gate.kind === 'skipped-duplicate') {
      await rejectEntry(
        entry,
        'skipped-duplicate',
        undefined,
        doc,
      )
      return false
    }

    // 3. Start. The automation window singleton is ensured host-side; the
    // adapter opens pages inside it (task 4.7). The entry leaves the queue
    // now — the run owns the slot from here, whatever state startRun returns.
    await automation.ensureAutomationWindow()
    await dequeueRun(entry.runId)
    const state = queuedRunState(entry)
    // A replay run keeps its additive marker on the state (task 4.1): the
    // doc-rebuild branch (`loadRunDoc`) and the status/log views read it.
    // A CASE-replay run additionally keeps its { caseId, version } marker
    // (add-ratings-and-autonomy task 3.3): the terminal hook
    // (`recordCaseReplayOutcome`) caches the verdict under that pair, and
    // `loadRunDoc` rebuilds from the pinned version on resume.
    // A confirmed re-run is marked the same way (task 3.4): the history
    // record and the panel label it; it is never a wire field. A self-test
    // or trial run keeps its { version } marker (add-readiness-check
    // tasks 3.2/3.3): the terminal evidence hook stores the report/outcome
    // under that (workflow, version) pair.
    const startState =
      entry.replay === true
        ? { ...state, replay: true as const, ...(entry.caseReplay !== undefined ? { caseReplay: entry.caseReplay } : {}) }
        : entry.selfTest !== undefined
          ? { ...state, selfTest: entry.selfTest }
          : entry.trial !== undefined
            ? { ...state, trial: entry.trial }
            : isConfirmedRerun
              ? { ...state, rerun: true as const }
              : state
    const next = await startRun(doc, entry.resolvedInputs, startState, {
      adapter: deps.adapter,
      now: deps.now,
      succeededKeys: effectiveKeys,
      idempotencyKey,
    })
    const outcome = await applyStartResult(next, doc)
    return outcome === 'occupied'
  }

  /**
   * The entry's site (its workflow's primary domain — for a replay entry,
   * the recording's, for a CASE-replay entry, the pinned version's); null
   * when no doc (tryStart reports that).
   */
  async function siteOfEntry(entry: QueueEntry): Promise<string | null> {
    const doc =
      entry.caseReplay !== undefined
        ? await loadDocFor(entry.workflowId, entry.version)
        : entry.replay === true
          ? await loadReplayDoc(entry.workflowId, deps.recordings, deps.mappingEntries)
          : await loadDocFor(entry.workflowId, entry.version)
    return doc === undefined ? null : primarySiteOf(doc)
  }

  /** workflowId → primary site, for the cap count. */
  async function siteMap(): Promise<Record<string, string>> {
    const workflows = await loadWorkflows()
    const sites: Record<string, string> = {}
    for (const record of Object.values(workflows)) {
      const newest = Math.max(...Object.keys(record.versions).map(Number))
      const doc = record.versions[newest]?.doc
      if (doc !== undefined) sites[record.id] = primarySiteOf(doc)
    }
    return sites
  }

  /**
   * The first queue entry whose site is NOT at its hourly cap (task 5.4).
   * Per-site blocking rule: when an entry's site is at cap, every entry for
   * THAT site is skipped (stays pending, visibly, in arrival order) — but a
   * later entry for a DIFFERENT site may start, so one busy site never
   * starves the others. Returns undefined when the queue is empty or every
   * remaining entry's site is capped.
   */
  async function nextStartableEntry(): Promise<QueueEntry | undefined> {
    const queue = await loadRunQueue()
    if (queue.length === 0) return undefined
    const history = await loadRunHistory()
    const sites = await siteMap()
    const cappedSites = new Set<string>()
    for (const entry of queue) {
      const site = await siteOfEntry(entry)
      if (site !== null && cappedSites.has(site)) continue
      if (
        site !== null &&
        isSiteAtCap({ site, history, siteByWorkflow: sites, now: deps.now(), cap: SITE_RUNS_PER_HOUR, windowMs: SITE_CAP_WINDOW_MS })
      ) {
        cappedSites.add(site)
        continue
      }
      return entry
    }
    return undefined
  }

  /**
   * The site a WAITING run belongs to (its workflow's primary domain) — the
   * key the sign-in requests and the resolved-sites tail use. Null when the
   * doc is gone (nothing left to resume the run into).
   */
  async function siteOfRun(run: Pick<RunState, 'workflowId'>): Promise<string | null> {
    const doc = await loadRunDoc(run)
    return doc === undefined ? null : primarySiteOf(doc)
  }

  /**
   * The resolved-sites wave (task 6.4). PRIORITY RULE: waiting work is
   * OLDER than anything in the queue — it paused for a sign-in that has now
   * been observed — so `maybeStartNext` tries this wave BEFORE dequeuing new
   * runs, oldest resolution first, oldest waiting run first within a site.
   *
   * One resume per call: the resumed run occupies the slot and the chain
   * continues through the normal slot-freed event. `waveTouched` keeps runs
   * that just bounced back to waiting (still signed out) out of the current
   * wave, so the self-correcting re-wait cannot ping-pong; the wave consumes
   * a site once none of its eligible waiting runs remain, and a NEW site
   * resolution starts a fresh wave.
   *
   * @returns true when a waiting run was resumed (the slot is occupied now).
   */
  async function maybeResumeResolvedWaiting(): Promise<boolean> {
    const resolved = await loadSignInResolvedSites()
    if (resolved.length === 0) return false
    const waiting = await loadWaitingRuns()
    const consumed: string[] = []
    try {
      for (const site of resolved) {
        const candidates: RunState[] = []
        for (const run of waiting) {
          if (waveTouched.has(run.runId)) continue
          if ((await siteOfRun(run)) === site) candidates.push(run)
        }
        if (candidates.length === 0) {
          consumed.push(site) // wave done for this site
          continue
        }
        const oldest = candidates[0]
        if (oldest === undefined) continue // unreachable; narrowed for TS
        waveTouched.add(oldest.runId)
        if (await resumeWaitingById(oldest.runId)) return true
        // Held or the slot filled meanwhile: keep everything, retry later.
        waveTouched.delete(oldest.runId)
        return false
      }
    } finally {
      if (consumed.length > 0) await removeSignInResolvedSites(consumed)
    }
    return false
  }

  async function maybeStartNext(reason: MaybeStartReason): Promise<void> {
    void reason // rides along for logs/debugging; behaviour is identical for every trigger
    if (starting) return // a concurrent trigger is already draining
    starting = true
    try {
      if (await isHeld()) return // kill switch: queued runs are held, not dropped
      for (;;) {
        if ((await loadActiveRun()) !== null) return // one run at a time
        // Waiting runs of an observed-signed-in site resume FIRST (they are
        // older than the queue — see maybeResumeResolvedWaiting). A resumed
        // run that already finished or re-waited within the call leaves the
        // slot free, so the loop continues with the next wave candidate.
        if (await maybeResumeResolvedWaiting()) continue
        const entry = await nextStartableEntry()
        if (entry === undefined) return // empty queue, or every entry's site is at cap (held, not dropped)
        const started = await tryStart(entry)
        if (started) return // slot occupied; further progress via advance events
        // Rejected: recorded + dequeued — retry with the next entry.
      }
    } finally {
      starting = false
    }
  }

  /* ---------------------------------------------------------------- */
  /* Event delivery                                                   */
  /* ---------------------------------------------------------------- */

  async function advanceActive(event: MachineEvent): Promise<void> {
    const stored = await loadActiveRun()
    if (stored === null) return
    if (isTerminal(stored.status)) {
      // Stale persisted terminal (crash mid-finalize): just clear the slot.
      await setActiveRun(null)
      return
    }
    const doc = await loadRunDoc(stored)
    if (doc === undefined) {
      const failed: RunState = {
        ...stored,
        status: 'failed-and-notified',
        failure: {
          code: PRE_START_FAILURE.WORKFLOW_VERSION_MISSING,
          message: `Workflow "${stored.workflowId}" has no stored document; the run cannot continue and is reported instead of hanging.`,
        },
      }
      await finalizeTerminal(failed, undefined)
      await maybeStartNext('slot-freed')
      return
    }

    let next: RunState
    try {
      next = await advance(stored, doc, deps.adapter, event, { now: deps.now })
    } catch (error) {
      // The machine throws on events that make no sense for the status —
      // that is a host bug; report loudly instead of corrupting state.
      console.error(`[bwa] advance(${event.type}) threw for run ${stored.runId}`, error)
      return
    }

    // Task 9.13/B2 report fidelity: the machine's restart budget is
    // reason-agnostic, so the budget-exhausted failure names no reason.
    // The host KNOWS the reason it delivered — append it so the failure
    // report says whether the browser restarted or the tab was closed.
    if (
      event.type === 'interrupted' &&
      event.reason !== 'worker-restart' &&
      next.status === 'failed-and-notified' &&
      next.failure?.code === 'RESTART_BUDGET_EXHAUSTED'
    ) {
      next = {
        ...next,
        failure: { ...next.failure, message: `${next.failure.message} The final interruption reason: ${event.reason}.` },
      }
    }

    const outcome = await applyAdvanceResult(next, doc, stored)

    // An interruption restart only did bookkeeping: re-open the automation
    // window (the old one is gone) and drive the restarted pass.
    if (outcome === 'running' && event.type === 'interrupted') {
      await automation.ensureAutomationWindow()
      await advanceActive({ type: 'resume' })
    }
  }

  /**
   * The sign-in observation for one site (both entry points: the content
   * script's page-ready and a user-driven resume). A resolution for a site
   * NOT already pending is a genuinely NEW observation — the previous wave's
   * guard is lifted so runs that once bounced back to waiting (still signed
   * out) get a fresh chance; the store's dedupe keeps duplicate observations
   * of the same pending site from resetting an in-flight wave.
   */
  async function observeSignInForSite(site: string): Promise<void> {
    if (!(await loadSignInResolvedSites()).includes(site)) waveTouched.clear()
    await signIn.observeSignIn(site)
  }

  /**
   * The shared resume primitive (the public `resumeWaiting` and the wave
   * both go through it): held/device-busy runs stay waiting; a successful
   * resume disarms the late-window expiry (the re-wait re-arms it) and
   * marks the run as resumed-once so its next wait raises/joins WITHOUT a
   * second email.
   */
  async function resumeWaitingById(runId: string): Promise<boolean> {
    if (await isHeld()) return false // held runs resume when released and their signal arrives
    if ((await loadActiveRun()) !== null) return false // waiting runs resume only when the device is free
    const state = await removeWaitingRun(runId)
    if (state === undefined) return false
    // Re-check: another trigger may have started a run meanwhile.
    if ((await loadActiveRun()) !== null) {
      await addWaitingRun(state)
      return false
    }
    // The late-window expiry is disarmed the moment the run leaves the
    // waiting set; if it waits again the waiting path re-arms it (6.4).
    await clearSignInExpiry(deps.alarms, runId)
    // Resuming IS the sign-in observation when the resume came from the user
    // (the panel's answer): the site's request resolves and the site enters
    // the resume tail, so sibling waiting runs of the site follow. The
    // observation path (handlePageReady) has already done this — deduped.
    const doc = await loadRunDoc(state)
    if (doc !== undefined) await observeSignInForSite(primarySiteOf(doc))
    // Task 9.13/B1: mark the run resumed-once ON the persisted state — the
    // flag survives a worker restart, so a resume → re-wait across a
    // restart still joins silently instead of costing a second email.
    await setActiveRun({ ...state, resumedOnce: true })
    keepAwake.acquire() // the resumed run occupies the slot again
    await advanceActive({ type: 'resume' })
    return true
  }

  /* ---------------------------------------------------------------- */
  /* The per-run user stop (add-waiting-run-stop, tasks 1.1 + 1.2)     */
  /* ---------------------------------------------------------------- */

  /**
   * The user-stop terminal for a run already REMOVED from the waiting set:
   * `stopped-by-user` with the closing step-log entry, reported exactly like
   * any terminal state (history + outbox; the backend applies results
   * last-write-wins per (device, runId), so the terminal entry wins over the
   * earlier waiting one). The late-window alarm is cleared, the run's tab is
   * closed and forgotten, and the sign-in request membership is RECOMPUTED,
   * not decremented (design decision 2): `detachRun` drops the run id from
   * every request — the request stays open while another run still waits on
   * the site and closes, with its badge contribution, when none does.
   */
  async function finalizeStoppedWaiting(run: RunState): Promise<void> {
    if (!canTransition(run.status, 'stopped-by-user')) return // never, but stay honest
    await clearSignInExpiry(deps.alarms, run.runId) // the late-window alarm dies with the wait
    waveTouched.delete(run.runId) // it can never resume again
    const stopped: RunState = {
      ...run,
      status: 'stopped-by-user',
      waiting: undefined,
      // The waiting state always knows the step it paused at (`waitForUser`
      // pins `waiting.stepId`) — the closing log entry names it.
      ...(run.waiting !== undefined ? { log: [...run.log, stoppedByUserEntry(run.waiting.stepId)] } : {}),
    }
    await recordOutcome(clearResumedOnce(stopped))
    // Close the tab + forget the registry entry in ONE step (closeRunTab
    // forgets BEFORE closing, so tabs.onRemoved reads no interruption).
    await automation.closeRunTab(run.runId)
    await signIn.detachRun(run.runId) // the request closes when no joined runs remain
    await recomputeBadge()
  }

  /**
   * The user-stop terminal for a QUEUED run (possibly HELD by the kill
   * switch — held entries live in the same queue store): dequeued and
   * recorded `stopped-by-user`. The history + outbox record carries the
   * occurrence identity, so the scheduler's catch-up `known` set already
   * contains it and a stopped scheduled occurrence is neither re-enqueued on
   * catch-up nor reported missed later (design decision 3).
   */
  async function recordStoppedQueued(entry: QueueEntry): Promise<void> {
    const state = queuedRunState(entry)
    if (!canTransition(state.status, 'stopped-by-user')) return // never, but stay honest
    // The FIRST step is the one the run never executed — the closing log
    // entry names it when the doc is still loadable; without one the
    // terminal state alone is honest (a doc-less queued entry could never
    // have started anyway).
    const doc = await loadDocForEntry(entry)
    const firstStepId = doc?.steps[0]?.id
    const stopped: RunState = {
      ...state,
      status: 'stopped-by-user',
      ...(firstStepId !== undefined ? { log: [stoppedByUserEntry(firstStepId)] } : {}),
    }
    await recordOutcome(stopped)
    await recomputeBadge()
  }

  /**
   * `stopRun(runId)` — the one host operation for every waiting, queued and
   * held run the panel shows a Stop button on (design decision 1). Each
   * branch's removal primitive is the atomic membership test: a resume (or
   * a start) racing the stop removes the run first, the stop finds nothing
   * and reports false — and a resume that loses the race is refused by the
   * machine (terminal states swallow every event).
   */
  async function stopRunById(runId: string): Promise<boolean> {
    // The ACTIVE run (a stop that raced a resume): the machine's own stop
    // path, the same one the kill switch drives — it refuses the transition
    // when the run already ended, so a late stop cannot corrupt a finalized
    // run (design risk note).
    const active = await loadActiveRun()
    if (active !== null && active.runId === runId) {
      if (!isTerminal(active.status)) await advanceActive({ type: 'stop-request' })
      return true
    }
    const run = await removeWaitingRun(runId)
    if (run !== undefined) {
      await finalizeStoppedWaiting(run)
      return true
    }
    const entry = await dequeueRun(runId)
    if (entry !== undefined) {
      await recordStoppedQueued(entry)
      return true
    }
    return false // terminal already (or unknown): a stale stop is a no-op
  }

  /* ---------------------------------------------------------------- */
  /* Public surface                                                   */
  /* ---------------------------------------------------------------- */

  const internals = {
    isHeld,
    loadActiveRun,
    loadRunDoc,
    async parkWaiting(state: RunState): Promise<void> {
      await addWaitingRun(state)
      await setActiveRun(null)
    },
    async clearActiveRun(): Promise<void> {
      await setActiveRun(null)
    },
    /** Belt-and-braces for the kill switch: a released slot must not keep the machine awake. */
    releaseKeepAwake(): void {
      keepAwake.release()
    },
    async tabAlive(runId: string): Promise<boolean> {
      return automation.tabAlive(runId)
    },
    advanceActive,
    maybeStartNext,
    recomputeBadge,
  }

  const host: Host = {
    maybeStartNext,

    async enqueue(entry: QueueEntry): Promise<void> {
      await enqueueRun(entry)
      await maybeStartNext('enqueued')
    },

    /**
     * Enqueue an on-demand run of the workflow's active version. Task 3.4
     * (design decision 5): `inputs` carries the on-demand form's explicit
     * values (unset inputs keep their defaults — the shared
     * `resolveInputs` resolves them against NOW); `rerun: true` marks the
     * CONFIRMED "Fetch again" case (the start path bypasses only that
     * run's own succeeded key and the run is recorded `rerun: true`).
     * add-readiness-check (task 3.3): `version` pins a specific version —
     * the trial or self-test target, which may not be the active one —
     * and `trial: true` marks the run as a readiness trial so its outcome
     * is stored per version (host/trialRuns.ts).
     */
    async runOnDemand(
      workflowId: string,
      opts?: { inputs?: Record<string, string>; rerun?: boolean; version?: number; trial?: boolean },
    ): Promise<OnDemandResult> {
      const record = await loadWorkflowRecord(workflowId)
      const version = opts?.version ?? record?.activeVersion
      const doc = version !== undefined ? record?.versions[version]?.doc : undefined
      if (doc === undefined || version === undefined) {
        // The unpinned case keeps its pinned wording (the panel and tests
        // read it); a pinned (trial/self-test) version names itself.
        return {
          ok: false,
          error:
            opts?.version === undefined
              ? `Workflow "${workflowId}" has no active version to run.`
              : `Workflow "${workflowId}" has no version ${opts.version} to run.`,
        }
      }
      const resolved = resolveInputs(doc, opts?.inputs ?? {}, deps.now())
      if (!resolved.ok) return { ok: false, error: resolved.error.message }
      const runId = newRunId(deps.now())
      const entry = makeQueueEntry({
        runId,
        workflowId,
        version,
        occurrence: null,
        trigger: 'on-demand',
        resolvedInputs: resolved.values,
        now: deps.now(),
        ...(opts?.rerun === true ? { rerun: true } : {}),
      })
      await enqueueRun(opts?.trial === true ? { ...entry, trial: { version } } : entry)
      await maybeStartNext('enqueued')
      return { ok: true, runId }
    },

    advanceActive,

    async resumeWaiting(runId: string): Promise<boolean> {
      return resumeWaitingById(runId)
    },

    /** add-waiting-run-stop: the panel's per-run Stop (waiting, queued and held runs). */
    async stopRun(runId: string): Promise<boolean> {
      return stopRunById(runId)
    },

    async engageKillSwitch(): Promise<void> {
      await engageKillSwitchFlow(internals)
    },

    async releaseKillSwitch(): Promise<void> {
      await releaseKillSwitchFlow(internals)
    },

    async recoverRuns(opts?: { interruptionReason?: 'tab-gone' | 'chrome-restart' }): Promise<number> {
      // Task 9.13/B2: the recovery's interruption reason is threaded through
      // — browser startup recovers with `chrome-restart`, other paths keep
      // `tab-gone` — so the failure report names what actually happened.
      const resumed = await recoverRunsFlow(internals, { interruptionReason: opts?.interruptionReason ?? 'tab-gone' })
      // Task 6.4: alarms are wiped when the extension updates — re-arm every
      // waiting sign-in run's late-window expiry from the persisted waiting
      // runs + their occurrence due times (idempotent, like rebuildSchedules).
      await rearmWaitingExpiryAlarms()
      // Task 6.5: an undelivered grouped morning email must survive the
      // restart too (the send itself is date-guarded, so an extra fire is
      // harmless).
      const requests = await loadSignInRequests()
      if (requests.some((request) => request.source === 'early-check')) {
        scheduleGroupedEmailSoon(deps.alarms, deps.now())
      }
      return resumed
    },

    async handleAlarm(name: string): Promise<void> {
      const parsed = parseStepAlarmName(name)
      if (parsed === null) return
      const active = await loadActiveRun()
      // Only the ACTIVE run's watchdog matters; everything else is stale.
      if (active === null || active.runId !== parsed.runId) return
      await advanceActive({ type: 'deadline', stepId: parsed.stepId })
    },

    /**
     * Task 6.4: a sign-in wait whose late-run window ended. The transition
     * to `expired-missed` happens OUTSIDE the machine slot — the same
     * canTransition-legal shape the scheduler's catch-up uses — and is
     * recorded to history + outbox with the occurrence identity. Stale
     * alarms (run resumed or finished meanwhile) are no-ops.
     */
    async handleSignInExpiry(runId: string): Promise<void> {
      await clearSignInExpiry(deps.alarms, runId) // defensive; the firing alarm may linger
      const waiting = await loadWaitingRuns()
      const run = waiting.find((candidate) => candidate.runId === runId)
      if (run === undefined) return // resumed/finished/expired meanwhile
      if (run.status !== 'sign-in-requested') return // an ask-human re-wait is not a sign-in expiry
      if (!canTransition(run.status, 'expired-missed')) return // never, but stay honest
      const expired: RunState = { ...run, status: 'expired-missed', waiting: undefined }
      await removeWaitingRun(runId)
      await recordOutcome(clearResumedOnce(expired))
      waveTouched.delete(runId)
      // Close the tab + forget the registry entry in ONE step (closeRunTab
      // forgets BEFORE closing, so tabs.onRemoved reads no interruption).
      await automation.closeRunTab(runId)
      await signIn.detachRun(runId) // the request closes when no joined runs remain
      await recomputeBadge()
    },

    /**
     * Task 6.4: a content script announced a page load. When the tab belongs
     * to a WAITING sign-in run and the page is INSIDE that workflow's sites,
     * the sign-in is observed for the site: the request resolves, the site
     * enters the resume tail, and the drain resumes the joined waiting runs
     * oldest first. Active-run tabs are skipped (their adapter drives them).
     */
    async handlePageReady(tabId: number, url: string): Promise<void> {
      const runIds = await automation.runIdsForTab(tabId)
      if (runIds.length === 0) return
      const active = await loadActiveRun()
      const waiting = await loadWaitingRuns()
      for (const runId of runIds) {
        if (active?.runId === runId) continue // an active run's own navigation is not an observation
        const run = waiting.find((candidate) => candidate.runId === runId)
        if (run === undefined || run.waiting?.reason !== 'sign-in') continue
        const doc = await loadRunDoc(run)
        if (doc === undefined) continue
        const site = siteKeyFor(url, doc.permissions.domains)
        if (site === null) continue // still outside the workflow's sites (e.g. the SSO provider)
        await observeSignInForSite(site)
        await maybeStartNext('wait-resolved')
        return
      }
    },

    async handleTabRemoved(tabId: number): Promise<void> {
      const runId = await automation.removeTab(tabId)
      if (runId === null) return
      const active = await loadActiveRun()
      if (active === null || active.runId !== runId) return
      await advanceActive({ type: 'interrupted', reason: 'tab-gone' })
    },

    async raiseWindow(): Promise<boolean> {
      return automation.raiseWindow()
    },

    buildStatusSnapshot: buildStatusSnapshot,

    recomputeBadge,
  }

  return Object.assign(host, { automation })
}
