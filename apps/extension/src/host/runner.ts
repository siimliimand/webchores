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
  implementedStepTypes,
  isTerminal,
  isWaiting,
  prechecks,
  startRun,
  type MachineEvent,
  type RunState,
} from '@bwa/interpreter'
import { defaultTimeoutMs, resolveInputs, type WorkflowDocument, type WorkflowStep } from '@bwa/workflow-schema'
import { applyBadge, deriveBadge } from '../lib/badge'
import { computeApprovalRequest } from '../lib/approval'
import {
  addSucceededKey,
  addWaitingRun,
  appendRunRecord,
  dequeueRun,
  enqueueOutboxEntry,
  enqueueRun,
  loadActiveRun,
  loadKillSwitch,
  loadRunHistory,
  loadRunQueue,
  loadSignInRequests,
  loadSucceededKeys,
  loadWaitingRuns,
  loadWorkflows,
  loadWorkflowRecord,
  removeWaitingRun,
  setActiveRun,
  type QueueEntry,
} from '../lib/stores'
import { newOutboxId, newRunId } from './ids'
import { createKeepAwake, type KeepAwake } from './keepAwake'
import { engageKillSwitchFlow, releaseKillSwitchFlow } from './killSwitch'
import { describeMissingPermission, makeQueueEntry, originToDomain, queuedRunState, resolveIdempotencyKey } from './queue'
import { recoverRunsFlow } from './resume'
import { isSiteAtCap, primarySiteOf, SITE_CAP_WINDOW_MS, SITE_RUNS_PER_HOUR } from './siteCap'
import { buildStatusSnapshot } from './status'
import type { Host, HostDeps, MaybeStartReason, OnDemandResult } from './types'
import { clearStepDeadline, armStepDeadline, parseStepAlarmName } from './watchdog'
import { createWindowManager, type AutomationWindowManager } from './windowManager'

/** Pre-start failures that dequeue the entry and let the next one try. */
const PRE_START_FAILURE = {
  WORKFLOW_VERSION_MISSING: 'WORKFLOW_VERSION_MISSING',
  PERMISSION_MISSING: 'PERMISSION_MISSING',
  IDEMPOTENCY_KEY: 'IDEMPOTENCY_KEY',
} as const

export function createHost(deps: HostDeps): Host & { automation: AutomationWindowManager } {
  const automation: AutomationWindowManager = createWindowManager(deps)
  /** Keep-awake while a run occupies the slot (task 5.3); no-op without a power dep. */
  const keepAwake: KeepAwake = createKeepAwake(deps.power)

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

  /** Doc for a recovered active run: its cached version, else the record's active (or newest) version. */
  async function loadRunDoc(workflowId: string): Promise<WorkflowDocument | undefined> {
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

  async function recordOutcome(state: RunState): Promise<void> {
    const recordedAt = deps.now().toISOString()
    await appendRunRecord({
      runId: state.runId,
      workflowId: state.workflowId,
      occurrenceId: state.occurrence?.id,
      state,
      recordedAt,
    })
    const entry = {
      id: newOutboxId(state.runId, state.status, recordedAt),
      runId: state.runId,
      workflowId: state.workflowId,
      occurrenceId: state.occurrence?.id,
      summary: {
        status: state.status,
        ...(isTerminal(state.status) ? { endedAt: recordedAt } : {}),
        ...(state.failure !== undefined ? { failure: state.failure } : {}),
      },
      attempts: 0,
      queuedAt: recordedAt,
    }
    await enqueueOutboxEntry(entry)
  }

  async function recomputeBadge(): Promise<void> {
    if (deps.badge === undefined) return
    const [activeRun, waitingRuns, killSwitch, signInRequests] = await Promise.all([
      loadActiveRun(),
      loadWaitingRuns(),
      loadKillSwitch(),
      loadSignInRequests(),
    ])
    const { state } = deriveBadge({
      held: killSwitch !== null,
      activeRun,
      waitingRuns,
      openSignInRequests: signInRequests.length,
    })
    await applyBadge(deps.badge, state)
  }

  /* ---------------------------------------------------------------- */
  /* Result persistence                                               */
  /* ---------------------------------------------------------------- */

  function sameProgress(a: RunState, b: RunState): boolean {
    return a.status === b.status && a.stepIndex === b.stepIndex && a.log.length === b.log.length && a.restartCount === b.restartCount
  }

  /**
   * Terminal: idempotency key, history + outbox, tab registry, slot freed.
   * The slot frees → the keep-awake releases (task 5.3).
   */
  async function finalizeTerminal(next: RunState, doc: WorkflowDocument | undefined): Promise<void> {
    if (next.status === 'succeeded' && doc !== undefined) {
      const key = resolveIdempotencyKey(doc, next.resolvedInputs)
      if (key.kind === 'resolved') await addSucceededKey(key.key)
    }
    await recordOutcome(next)
    await automation.forgetRun(next.runId)
    await setActiveRun(null)
    keepAwake.release()
    await recomputeBadge()
  }

  /**
   * Waiting: the run releases the slot but KEEPS its tab (registry entry
   * stays). Waiting runs do not keep the machine awake — the keep-awake
   * releases with the slot; the resumed run re-acquires it.
   */
  async function finalizeWaiting(next: RunState): Promise<void> {
    await addWaitingRun(next)
    await recordOutcome(next)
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
      await finalizeWaiting(next)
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
      await finalizeWaiting(next)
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
  async function rejectEntry(entry: QueueEntry, status: RunState['status'], failure: RunState['failure']): Promise<void> {
    const state = queuedRunState(entry)
    const rejected: RunState = {
      ...state,
      status,
      failure,
    }
    await dequeueRun(entry.runId)
    await recordOutcome(rejected)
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
    const doc = await loadDocFor(entry.workflowId, entry.version)
    if (doc === undefined) {
      await rejectEntry(entry, 'failed-and-notified', {
        code: PRE_START_FAILURE.WORKFLOW_VERSION_MISSING,
        message: `Workflow "${entry.workflowId}" has no version ${entry.version}; the queued run cannot start.`,
      })
      return false
    }

    // 1. Permission gate — missing access fails-and-notifies NAMING it.
    const missing = await firstMissingPermission(doc)
    if (missing !== null) {
      await rejectEntry(entry, 'failed-and-notified', {
        code: PRE_START_FAILURE.PERMISSION_MISSING,
        message: describeMissingPermission(missing),
      })
      return false
    }

    // 2. Interpreter prechecks — unsupported types, read-only, idempotency.
    const key = resolveIdempotencyKey(doc, entry.resolvedInputs)
    if (key.kind === 'error') {
      await rejectEntry(entry, 'failed-and-notified', { code: PRE_START_FAILURE.IDEMPOTENCY_KEY, message: key.message })
      return false
    }
    const idempotencyKey = key.kind === 'resolved' ? key.key : undefined
    const gate = prechecks(doc, {
      supportedStepTypes: implementedStepTypes(),
      succeededKeys: new Set(await loadSucceededKeys()),
      resolvedInputs: entry.resolvedInputs,
      idempotencyKey,
    })
    if (gate.kind === 'refused') {
      const first = gate.refusals[0]
      await rejectEntry(entry, 'failed-and-notified', {
        code: first?.code ?? 'STEP_FAILED',
        ...(first?.stepId !== undefined ? { stepId: first.stepId } : {}),
        message: `The run is refused before its first step: ${gate.refusals.map((refusal) => refusal.message).join(' ')}`,
      })
      return false
    }
    if (gate.kind === 'skipped-duplicate') {
      await rejectEntry(
        entry,
        'skipped-duplicate',
        undefined,
      )
      return false
    }

    // 3. Start. The automation window singleton is ensured host-side; the
    // adapter opens pages inside it (task 4.7). The entry leaves the queue
    // now — the run owns the slot from here, whatever state startRun returns.
    await automation.ensureAutomationWindow()
    await dequeueRun(entry.runId)
    const next = await startRun(doc, entry.resolvedInputs, queuedRunState(entry), {
      adapter: deps.adapter,
      now: deps.now,
      succeededKeys: new Set(await loadSucceededKeys()),
      idempotencyKey,
    })
    const outcome = await applyStartResult(next, doc)
    return outcome === 'occupied'
  }

  /** The entry's site (its workflow's primary domain); null when the doc is gone (tryStart reports that). */
  async function siteOfEntry(entry: QueueEntry): Promise<string | null> {
    const doc = await loadDocFor(entry.workflowId, entry.version)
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

  async function maybeStartNext(reason: MaybeStartReason): Promise<void> {
    void reason // rides along for logs/debugging; behaviour is identical for every trigger
    if (starting) return // a concurrent trigger is already draining
    starting = true
    try {
      if (await isHeld()) return // kill switch: queued runs are held, not dropped
      for (;;) {
        if ((await loadActiveRun()) !== null) return // one run at a time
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
    const doc = await loadRunDoc(stored.workflowId)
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

    const outcome = await applyAdvanceResult(next, doc, stored)

    // An interruption restart only did bookkeeping: re-open the automation
    // window (the old one is gone) and drive the restarted pass.
    if (outcome === 'running' && event.type === 'interrupted') {
      await automation.ensureAutomationWindow()
      await advanceActive({ type: 'resume' })
    }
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

    async runOnDemand(workflowId: string): Promise<OnDemandResult> {
      const record = await loadWorkflowRecord(workflowId)
      const version = record?.activeVersion
      const doc = version !== undefined ? record?.versions[version]?.doc : undefined
      if (doc === undefined || version === undefined) {
        return { ok: false, error: `Workflow "${workflowId}" has no active version to run.` }
      }
      const resolved = resolveInputs(doc, {}, deps.now())
      if (!resolved.ok) return { ok: false, error: resolved.error.message }
      const runId = newRunId(deps.now())
      await enqueueRun(
        makeQueueEntry({
          runId,
          workflowId,
          version,
          occurrence: null,
          trigger: 'on-demand',
          resolvedInputs: resolved.values,
          now: deps.now(),
        }),
      )
      await maybeStartNext('enqueued')
      return { ok: true, runId }
    },

    advanceActive,

    async resumeWaiting(runId: string): Promise<boolean> {
      if (await isHeld()) return false // held runs resume when released and their signal arrives
      if ((await loadActiveRun()) !== null) return false // waiting runs resume only when the device is free
      const state = await removeWaitingRun(runId)
      if (state === undefined) return false
      // Re-check: another trigger may have started a run meanwhile.
      if ((await loadActiveRun()) !== null) {
        await addWaitingRun(state)
        return false
      }
      await setActiveRun(state)
      keepAwake.acquire() // the resumed run occupies the slot again
      await advanceActive({ type: 'resume' })
      return true
    },

    async engageKillSwitch(): Promise<void> {
      await engageKillSwitchFlow(internals)
    },

    async releaseKillSwitch(): Promise<void> {
      await releaseKillSwitchFlow(internals)
    },

    async recoverRuns(): Promise<number> {
      return recoverRunsFlow(internals)
    },

    async handleAlarm(name: string): Promise<void> {
      const parsed = parseStepAlarmName(name)
      if (parsed === null) return
      const active = await loadActiveRun()
      // Only the ACTIVE run's watchdog matters; everything else is stale.
      if (active === null || active.runId !== parsed.runId) return
      await advanceActive({ type: 'deadline', stepId: parsed.stepId })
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
