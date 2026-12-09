/**
 * The scheduling host (tasks 5.1, 5.2 — design.md decisions 6/7, risks:
 * "Alarm loss leaves a schedule silent").
 *
 * One alarm per scheduled workflow, named `workflow:<id>`, armed at the
 * workflow's next occurrence (`nextOccurrence` from @bwa/workflow-schema —
 * the ONE occurrence computation both ends share). Alarms are rebuilt FROM
 * the `schedules` store on every service-worker start path, so a restart or
 * extension update between a due time and the end of a late-run window
 * cannot lose the occurrence.
 *
 * Catch-up (the watermark protocol): `scheduleWatermarks[workflowId]` is the
 * last due instant the host HANDLED. Every catch-up covers the half-open
 * window `(watermark ?? schedule start, now + skew]` via `classifyMissed`:
 *
 * - runnable occurrences (late-run window still open) are handled per the
 *   workflow's effective catch-up policy (task 2.1, design decision 6 of
 *   add-offline-aware-scheduling): `each` enqueues them ALL oldest first,
 *   `latest` enqueues only the newest and records the older ones terminal
 *   `skipped-superseded` naming it — each with `resolvedInputs` computed
 *   against THAT occurrence's DUE time — never the actual start moment
 *   (delta: `previous_month` on a run due 30 April that starts 2 May still
 *   resolves to March);
 * - expired occurrences (window closed) are recorded as terminal
 *   `expired-missed` (history + outbox) so the backend can notify the user
 *   — under BOTH policies, expiry is not superseding;
 * - BOTH partitions advance the watermark, so no occurrence is ever handled
 *   twice (including across DST changes — the occurrence module yields each
 *   wall-clock due time exactly once).
 *
 * Task 2.3: a pass that handled missed occurrences also merges the items
 * into the persisted away summary ("While your computer was off") for the
 * side panel — device-side only, so it works unpaired.
 *
 * After handling, the watermark equals the last handled due instant and the
 * alarm is re-created for the next future occurrence.
 *
 * EARLY CHECK (task 6.5): every scheduled workflow also arms an
 * `early-check:<id>` alarm at 08:00 in the trigger's timezone on the day of
 * its next occurrence (`EARLY_CHECK_HOUR_LOCAL`, soak-tunable; the due DAY
 * comes from `nextOccurrence(...).dueTime`, the morning hour is placed on it
 * by `localTime.earlyCheckInstantFor`). The check opens the site ONCE via a
 * throwaway probe tab (never a run tab), inputs resolved against NOW (the
 * probe resolves time-relative placeholders at check time — documented), and
 * raises-or-joins the site's sign-in request when the page shows a sign-in
 * signal without the expected page. Several checks firing the same morning
 * coalesce into ONE grouped `sign-in-email` outbox entry (the debounce alarm
 * + the daily guard in the sign-in manager).
 *
 * EARLY-FIRE SKEW: Chrome may deliver an alarm a few seconds before its
 * `when`. The catch-up horizon is therefore `now + ALARM_EARLY_SKEW_MS`, so
 * an occurrence due within that skew counts as due (and the watermark moves
 * to it — the recomputed alarm then targets the FOLLOWING occurrence).
 *
 * Like the kill-switch and recovery flows, this module never touches
 * `chrome.*` directly: alarms come in through `AlarmsDep`, storage through
 * the stores, and the single device slot through the host's `enqueue`
 * (which persists the entry and drains the queue via `maybeStartNext`).
 */

import { canTransition, createRunState, type OccurrenceRef, type RunState } from '@bwa/interpreter'
import {
  effectiveCatchUp,
  interpolate,
  nextOccurrence,
  occurrenceIdentity,
  resolveInputs,
  classifyMissed,
  type Occurrence,
  type ScheduleTrigger,
  type WorkflowDocument,
} from '@bwa/workflow-schema'
import {
  loadActiveRun,
  loadResultOutbox,
  loadRunHistory,
  loadRunQueue,
  loadScheduleWatermarks,
  loadSchedules,
  loadWorkflowRecord,
  isRunResultOutboxEntry,
  recordAwaySummaryItems,
  removeSchedule,
  removeScheduleWatermark,
  saveSchedule,
  saveScheduleWatermark,
  recordScheduleChange,
  type AwaySummaryItem,
  type QueueEntry,
  type WorkflowRecord,
} from '../lib/stores'
import { runtimeId } from '../lib/runtime'
import { earlyCheckInstantFor } from './localTime'
import { newRunId } from './ids'
import { makeQueueEntry } from './queue'
import { recordRunOutcome } from './reporting'
import { primarySiteOf } from './siteCap'
import { createSignInManager, earlyCheckAlarmName, scheduleGroupedEmailSoon } from './signIn'
import type { AlarmsDep, SignInProbeDep } from './types'

/** Alarm-name namespace: `workflow:<id>` (the watchdog owns `step:…`). */
const WORKFLOW_ALARM_PREFIX = 'workflow:'

export function workflowAlarmName(workflowId: string): string {
  return `${WORKFLOW_ALARM_PREFIX}${workflowId}`
}

/** Inverse of `workflowAlarmName`; null for every alarm the scheduler does not own. */
export function parseWorkflowAlarmName(name: string): string | null {
  if (!name.startsWith(WORKFLOW_ALARM_PREFIX)) return null
  return name.slice(WORKFLOW_ALARM_PREFIX.length) || null
}

/**
 * Chrome may fire an alarm a few seconds before its `when` (timer
 * coalescing). Occurrences due within this window of `now` count as due.
 */
export const ALARM_EARLY_SKEW_MS = 60_000

/** The scheduler's host slice: queue persistence + the drain trigger. */
export interface SchedulerHostSlice {
  /** Persist one queue entry and try to start it (host.enqueue). */
  enqueue(entry: QueueEntry): Promise<void>
  /** Badge recompute after early-check request mutations (host.recomputeBadge). */
  recomputeBadge?(): Promise<void>
}

export interface SchedulerDeps {
  /** Injected clock — every due/watermark decision comes from here. */
  now(): Date
  alarms: AlarmsDep
  host: SchedulerHostSlice
  /**
   * The early check's page probe (task 6.5) — the chrome adapter's
   * throwaway probe tab. Absent → early-check alarms are no-ops (tests that
   * don't exercise the check).
   */
  probe?: SignInProbeDep
  /**
   * The schedule-registration sync's mutation hook (task 9.13): called after
   * EVERY schedule store mutation (schedule/unschedule) so the full-state
   * push to the backend can be (re-)scheduled. Fire-and-forget by contract —
   * a sync concern must never block or fail a mutation. Absent → no sync
   * (tests that don't exercise it).
   */
  onSchedulesChanged?: () => void
}

export interface Scheduler {
  /**
   * Store the schedule (`{ version }`) for an approved+active version, seed
   * its watermark at the scheduling moment (nothing before it is owed), arm
   * the alarm at the next occurrence when the doc declares a trigger, and
   * append the `scheduled` change-log entry. A doc without a trigger stores
   * the schedule intent without an alarm (nothing to fire).
   */
  scheduleWorkflow(workflowId: string, version: number): Promise<void>
  /** Remove the alarm, the schedule entry and the watermark; append `unscheduled`. */
  unscheduleWorkflow(workflowId: string, version: number): Promise<void>
  /**
   * Rebuild alarms from the `schedules` store (every service-worker start
   * path): catch up each workflow FIRST, then arm its next occurrence.
   * Idempotent. @returns the number of workflows rebuilt.
   */
  rebuildSchedules(): Promise<number>
  /** `chrome.alarms.onAlarm` handler for `workflow:<id>` alarms. */
  handleWorkflowAlarm(workflowId: string): Promise<void>
  /**
   * `chrome.alarms.onAlarm` handler for `early-check:<id>` alarms (task
   * 6.5): probe the site once, raise-or-join the sign-in request when the
   * session is signed out, re-arm for the next due day.
   */
  handleEarlyCheck(workflowId: string): Promise<void>
  /**
   * `chrome.alarms.onAlarm` handler for the grouped-email alarm (task 6.5):
   * ONE `sign-in-email` outbox entry covering every open early-check request
   * not already emailed today. @returns the covered sites.
   */
  sendGroupedEarlyCheckEmail(): Promise<string[]>
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  /** The sign-in manager slice the early check needs (shares the locked stores). */
  const signIn = createSignInManager({ now: deps.now, onChanged: () => deps.host.recomputeBadge?.() ?? Promise.resolve(), extId: runtimeId() })

  /** The doc + trigger a schedule entry's version points at. */
  async function loadTrigger(
    workflowId: string,
    version: number,
  ): Promise<{ doc: WorkflowDocument; trigger: ScheduleTrigger } | null> {
    const record = await loadWorkflowRecord(workflowId)
    const doc = record?.versions[version]?.doc
    if (doc === undefined) return null
    return doc.trigger === undefined ? null : { doc, trigger: doc.trigger }
  }

  /**
   * The epoch-boundary-safe catch-up start for a workflow without a stored
   * watermark: the moment the schedule was recorded (change log), else
   * "now". Enumerating from the epoch would mark the workflow's entire
   * history expired — never the intent.
   */
  async function catchUpAfter(workflowId: string, record: WorkflowRecord, version: number): Promise<Date> {
    const watermarks = await loadScheduleWatermarks()
    const stored = watermarks[workflowId]
    if (stored !== undefined) return new Date(Date.parse(stored))
    for (let index = record.changeLog.length - 1; index >= 0; index--) {
      const entry = record.changeLog[index]
      if (entry?.kind === 'scheduled' && entry.version === version) return new Date(Date.parse(entry.at))
    }
    return deps.now()
  }

  /**
   * Record one terminal state for an occurrence that will never run
   * (expired-missed), was superseded by a newer one (skipped-superseded,
   * task 2.1 — design decision 6 of add-offline-aware-scheduling) or could
   * not be enqueued (unresolvable inputs): fresh run id, `createRunState`-
   * built queued state, then the canTransition-legal terminal jump
   * (`queued → expired-missed`, `queued → skipped-superseded` and
   * `queued → failed-and-notified` are all in TRANSITIONS), persisted as
   * history + outbox exactly like the host's own `recordOutcome` — the
   * shared reporter (task 8.2) fills the ingest contract's fields
   * (workflow name, scheduled due time, notice flag, log) the same way.
   *
   * @returns the fresh run id — the away summary's item link (task 2.3).
   */
  async function recordTerminalForOccurrence(
    workflowId: string,
    occ: Occurrence,
    status: RunState['status'],
    failure?: RunState['failure'],
    supersededBy?: OccurrenceRef,
  ): Promise<string> {
    const now = deps.now()
    const runId = newRunId(now)
    const identity = occurrenceIdentity(workflowId, occ.dueTimeIso)
    const queued = createRunState({
      runId,
      workflowId,
      trigger: 'scheduled',
      startedAtDueRef: identity,
      occurrence: { id: identity, dueTimeIso: occ.dueTimeIso },
    })
    if (!canTransition(queued.status, status)) throw new Error(`illegal transition ${queued.status} -> ${status}`)
    const state: RunState = {
      ...queued,
      status,
      ...(failure !== undefined ? { failure } : {}),
      ...(supersededBy !== undefined ? { supersededBy } : {}),
    }
    await recordRunOutcome(state, { now })
    return runId
  }

  /**
   * The catch-up for `(after, now + skew]`, under the workflow's effective
   * catch-up policy (task 2.1 — design decision 6 of
   * add-offline-aware-scheduling):
   *
   * - `each`: every runnable occurrence enqueues oldest first (inputs
   *   resolved against each occurrence's DUE time), as always.
   * - `latest`: only the NEWEST runnable occurrence — the last in the
   *   oldest-first order — enqueues; every OLDER runnable one is recorded
   *   terminal `skipped-superseded` naming it (`supersededBy`). A newest
   *   occurrence already known (enqueued by an earlier pass that crashed
   *   before its watermark write) still supersedes the older ones — it is
   *   genuinely going to run.
   * - `expired` occurrences (window closed) end `expired-missed` under BOTH
   *   policies — they are outside their window, not superseded; the "newest
   *   runnable" is the newest occurrence INSIDE its window.
   *
   * All partitions advance the watermark to the last handled due instant.
   * Occurrences already enqueued/started/recorded are skipped, so a crash
   * between the enqueues and the watermark write cannot double-run one.
   *
   * Task 2.3: when the pass handled ≥1 missed occurrence (enqueued,
   * superseded or expired — already-known ones do not count), the items are
   * merged into the persisted away summary ("While your computer was off")
   * — pure device-side storage, works unpaired.
   */
  async function catchUp(workflowId: string, version: number): Promise<void> {
    const record = await loadWorkflowRecord(workflowId)
    if (record === undefined) return // schedule for a deleted workflow: nothing to catch up
    const loaded = await loadTrigger(workflowId, version)
    if (loaded === null) return // no trigger (or version gone): no occurrences exist
    const { doc, trigger } = loaded
    const now = deps.now()
    const after = await catchUpAfter(workflowId, record, version)
    const horizon = new Date(now.getTime() + ALARM_EARLY_SKEW_MS)
    const { runnable, expired } = classifyMissed(trigger, workflowId, horizon, after)
    if (runnable.length === 0 && expired.length === 0) return
    const policy = effectiveCatchUp(doc)
    // Under `latest` the NEWEST runnable occurrence runs — the last in this
    // oldest-first order. Older runnable ones are superseded BY IT even when
    // it is already known (enqueued by an earlier pass that crashed before
    // its watermark write): the ref names the occurrence that will run.
    const newest = runnable.length > 0 ? runnable[runnable.length - 1] : undefined

    // Identities the device already knows about — a crash between the
    // enqueues below and the watermark advance must not re-enqueue them.
    const known = new Set<string>()
    for (const entry of await loadRunQueue()) {
      if (entry.occurrence !== null) known.add(entry.occurrence.id)
    }
    const active = await loadActiveRun()
    if (active !== null && active.occurrence !== null) known.add(active.occurrence.id)
    for (const entry of await loadRunHistory()) {
      if (entry.occurrenceId !== undefined) known.add(entry.occurrenceId)
    }
    for (const entry of await loadResultOutbox()) {
      if (isRunResultOutboxEntry(entry) && entry.occurrenceId !== undefined) known.add(entry.occurrenceId)
    }

    // Both partitions advance the watermark to the LAST handled due
    // instant; the max wins regardless of the processing order below.
    const handledDues: Date[] = []
    /** This pass's away-summary items (merged + persisted at the end, task 2.3). */
    const awayItems: AwaySummaryItem[] = []

    // Runnable oldest first — `classifyMissed` keeps expansion order. Each
    // entry carries the occurrence identity and inputs resolved against the
    // occurrence's DUE time (never the actual start moment).
    for (const occ of runnable) {
      handledDues.push(occ.dueTime)
      const identity = occurrenceIdentity(workflowId, occ.dueTimeIso)
      // Task 2.1: under `latest`, everything but the NEWEST runnable
      // occurrence (last in this oldest-first order) is superseded by it.
      if (policy === 'latest' && newest !== undefined && occ !== newest) {
        if (known.has(identity)) continue
        const runId = await recordTerminalForOccurrence(workflowId, occ, 'skipped-superseded', undefined, {
          id: occurrenceIdentity(workflowId, newest.dueTimeIso),
          dueTimeIso: newest.dueTimeIso,
        })
        awayItems.push({ kind: 'superseded', workflowId, workflowName: record.name, runId, dueTimeIso: occ.dueTimeIso })
        continue
      }
      if (known.has(identity)) continue
      const resolved = resolveInputs(doc, {}, occ.dueTime)
      if (!resolved.ok) {
        // A required input without a default can never run: report instead
        // of hanging in the queue (every run ends in an explicit state).
        // No away item: the failure emails and the run history cover it, and
        // "ran late" would not be honest for a run that never started.
        await recordTerminalForOccurrence(workflowId, occ, 'failed-and-notified', {
          code: resolved.error.code,
          message: `The occurrence due ${occ.dueTimeIso} could not be enqueued: ${resolved.error.message}`,
        })
        continue
      }
      const runId = newRunId(now)
      await deps.host.enqueue(
        makeQueueEntry({
          runId,
          workflowId,
          version,
          occurrence: { id: identity, dueTimeIso: occ.dueTimeIso },
          trigger: 'scheduled',
          resolvedInputs: resolved.values,
          now,
        }),
      )
      // Task 2.3: an enqueued late run is "ran late" — the summary counts it.
      awayItems.push({ kind: 'ran-late', workflowId, workflowName: record.name, runId, dueTimeIso: occ.dueTimeIso })
    }

    // Expired: recorded, not run — "the occurrence is not run and is
    // recorded as expired so the backend can notify the user". Under BOTH
    // policies: outside the window is expiry, never superseding.
    for (const occ of expired) {
      handledDues.push(occ.dueTime)
      const identity = occurrenceIdentity(workflowId, occ.dueTimeIso)
      if (known.has(identity)) continue
      const runId = await recordTerminalForOccurrence(workflowId, occ, 'expired-missed')
      awayItems.push({ kind: 'expired', workflowId, workflowName: record.name, runId, dueTimeIso: occ.dueTimeIso })
    }

    if (handledDues.length > 0) {
      const lastHandled = handledDues.reduce((max, due) => (due.getTime() > max.getTime() ? due : max))
      await saveScheduleWatermark(workflowId, lastHandled.toISOString())
    }
    // Task 2.3: an UNSEEN summary keeps accumulating (a user may restart
    // Chrome twice before opening the panel); a seen one is replaced.
    if (awayItems.length > 0) {
      await recordAwaySummaryItems(awayItems, deps.now().toISOString())
    }
  }

  /** Arm the alarm at the workflow's next occurrence. */
  async function armAlarm(workflowId: string, version: number): Promise<void> {
    const loaded = await loadTrigger(workflowId, version)
    if (loaded === null) return
    const now = deps.now()
    // A catch-up that handled a not-quite-due (skew) occurrence advanced the
    // watermark PAST `now` — arm from the watermark then, or the just-handled
    // occurrence would be armed again.
    const stored = (await loadScheduleWatermarks())[workflowId]
    const watermark = stored !== undefined ? new Date(Date.parse(stored)) : null
    const after = watermark !== null && watermark.getTime() > now.getTime() ? watermark : now
    const next = nextOccurrence(loaded.trigger, workflowId, after)
    if (next === null) return
    deps.alarms.create(workflowAlarmName(workflowId), { when: next.dueTime.getTime() })
    await armEarlyCheck(workflowId, version)
  }

  /**
   * Arm the morning session check (task 6.5): 08:00 in the trigger's
   * timezone on the day of the workflow's next occurrence. Idempotent —
   * re-armed after every fire (handleEarlyCheck) and on every rebuild.
   */
  async function armEarlyCheck(workflowId: string, version: number): Promise<void> {
    const loaded = await loadTrigger(workflowId, version)
    if (loaded === null) return
    const next = nextOccurrence(loaded.trigger, workflowId, deps.now())
    if (next === null) return
    const at = earlyCheckInstantFor(loaded.trigger, next.dueTime)
    deps.alarms.create(earlyCheckAlarmName(workflowId), { when: at.getTime() })
  }

  return {
    async scheduleWorkflow(workflowId: string, version: number): Promise<void> {
      const record = await loadWorkflowRecord(workflowId)
      const doc = record?.versions[version]?.doc
      if (record === undefined || doc === undefined) {
        throw new Error(`Workflow "${workflowId}" has no version ${version} to schedule.`)
      }
      // Validate the trigger BEFORE persisting anything: an invalid cron
      // throws (croner) and the handler reports it instead of storing a
      // schedule that can never arm.
      if (doc.trigger !== undefined) nextOccurrence(doc.trigger, workflowId, deps.now())
      await saveSchedule(workflowId, { version })
      // The schedule starts NOW: nothing earlier is owed, so the first
      // catch-up window begins at the scheduling moment.
      await saveScheduleWatermark(workflowId, deps.now().toISOString())
      await armAlarm(workflowId, version)
      await recordScheduleChange(workflowId, version, true)
      // Task 9.13: the schedule state changed — the full-state registration
      // push must follow (fire-and-forget; the sync owns its own retries).
      deps.onSchedulesChanged?.()
    },

    async unscheduleWorkflow(workflowId: string, version: number): Promise<void> {
      // The change-log entry first (it validates record + version), then the
      // alarm and store entries. Idempotent for already-unscheduled ids.
      await recordScheduleChange(workflowId, version, false)
      await deps.alarms.clear(workflowAlarmName(workflowId))
      await deps.alarms.clear(earlyCheckAlarmName(workflowId))
      await removeSchedule(workflowId)
      await removeScheduleWatermark(workflowId)
      // Task 9.13: absent-from-payload withdraws the registration — the
      // full-state push must follow for the withdrawal to reach the server.
      deps.onSchedulesChanged?.()
    },

    async rebuildSchedules(): Promise<number> {
      const schedules = await loadSchedules()
      let rebuilt = 0
      for (const [workflowId, entry] of Object.entries(schedules)) {
        try {
          // Catch up FIRST (a restart mid-window must not lose the run),
          // then arm the next future occurrence.
          await catchUp(workflowId, entry.version)
          await armAlarm(workflowId, entry.version)
          rebuilt += 1
        } catch (error) {
          // Loud per workflow; one broken schedule must not stop the others.
          console.error(`[bwa] schedule rebuild failed for ${workflowId}`, error)
        }
      }
      return rebuilt
    },

    async handleWorkflowAlarm(workflowId: string): Promise<void> {
      const entry = (await loadSchedules())[workflowId]
      if (entry === undefined) {
        // Stale alarm for an unscheduled workflow (unschedule raced the
        // fire): the one-shot alarm already fired; nothing to do.
        return
      }
      await catchUp(workflowId, entry.version)
      await armAlarm(workflowId, entry.version)
    },

    /**
     * Task 6.5: probe the site ONCE via a throwaway automation-window tab
     * (never a run tab). The probe's inputs resolve against NOW (time-
     * relative placeholders reflect check time — documented). Decision rule:
     * a sign-in signal WITHOUT the expected page means signed out →
     * raise-or-join the request (no per-raise email; the debounce alarm
     * schedules the ONE grouped morning email). A fine page or a broken page
     * does nothing here — a broken page is the scheduled run's business (it
     * reports BROKEN_PAGE per task 6.1). The alarm re-arms for the next due
     * day either way.
     */
    async handleEarlyCheck(workflowId: string): Promise<void> {
      const entry = (await loadSchedules())[workflowId]
      if (entry === undefined) return // unscheduled: stale alarm
      const loaded = await loadTrigger(workflowId, entry.version)
      if (loaded === null) return // no trigger (or version gone)
      const { doc } = loaded
      // Re-arm FIRST (idempotent): the next morning's check is armed even if
      // an early-fire re-entry or a probe error interrupts this one.
      await armEarlyCheck(workflowId, entry.version)

      const nav = doc.steps.find((step) => step.type === 'navigate')
      if (nav === undefined || nav.type !== 'navigate') return // nothing to probe
      const expectedText = nav.expect?.textVisible
      const resolved = resolveInputs(doc, {}, deps.now())
      if (!resolved.ok) return // time-relative inputs cannot resolve now; the run reports its own later
      let url: string
      try {
        url = interpolate(nav.url, resolved.values)
      } catch {
        return // unresolvable URL: the scheduled run reports it loudly
      }

      const probe = deps.probe
      if (probe === undefined) return // no probe wired (early-check tests that don't probe)
      try {
        const result = await probe.probe(url, expectedText)
        const expectedPageOk = expectedText !== undefined && result.expectedTextVisible === true
        if (result.signal.present && !expectedPageOk) {
          // Keyed by the WORKFLOW's site (the cap's keys) even when the probe
          // was redirected off-site — that is the SSO-redirect case itself.
          await signIn.raiseOrJoin({ site: primarySiteOf(doc), source: 'early-check' })
          scheduleGroupedEmailSoon(deps.alarms, deps.now())
        }
        await probe.close(result.tabId)
      } catch (error) {
        console.error(`[bwa] early-check probe failed for ${workflowId}`, error)
      }
    },

    async sendGroupedEarlyCheckEmail(): Promise<string[]> {
      return signIn.sendGroupedEarlyCheckEmail()
    },
  }
}
