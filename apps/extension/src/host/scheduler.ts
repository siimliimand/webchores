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
 * EARLY CHECK (tasks 6.5 + 4.1/4.2 of harden-run-correctness): every
 * scheduled workflow whose trigger does not opt out (`earlyCheck: false`)
 * also arms an `early-check:<id>` alarm at 06:00 in the trigger's timezone
 * on a due day (`EARLY_CHECK_HOUR_LOCAL`, soak-tunable), placed ONLY when
 * that instant is still before the due time — when the due time comes
 * first, the run itself IS the check and no alarm is armed. The check also
 * runs at the FIRST service-worker start on a due day at or after 06:00
 * (rebuildSchedules): Chrome opened at 09:00 checks at 09:00, not the next
 * day. It opens the site ONCE via a throwaway probe tab (never a run tab —
 * and not counted toward the per-site hourly run cap), inputs resolved
 * against NOW (the probe resolves time-relative placeholders at check time
 * — documented), and raises-or-joins the site's sign-in request when the
 * page shows a sign-in signal without the expected page. Checks are
 * ONCE PER SITE PER DAY across all workflows: the site is claimed in the
 * persisted `earlyCheckDays` store BEFORE probing, so several workflows
 * sharing a site probe it exactly once however their alarms interleave.
 * Several checks raising the same morning coalesce into ONE grouped
 * `sign-in-email` outbox entry (the debounce alarm + the daily guard in
 * the sign-in manager).
 *
 * PAUSED SCHEDULES (tasks 3.1/3.3, design decisions 6/7): a schedule whose
 * workflow failed with `onFailure.then: 'pause_and_notify'` is paused by
 * the runner host (the shared `pauseWorkflowScheduleNow` helper below) —
 * no catch-up and no alarms while paused. `resumeSchedule` (the side
 * panel's Resume action) clears the flag and sets `enabledAt`, which is
 * the catch-up window's floor: due times before it are not occurrences.
 *
 * ENABLEMENT (task 3.1, design decision 6): every schedule stores
 * `enabledAt` at the moment it is (re-)enabled here — the approval flow's
 * schedule-version click (new, restored or imported workflows) or a
 * resume. Catch-up clamps its window start to it, so a restored workflow
 * never fetches backwards and a changed trigger applies only to due times
 * after its approval.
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

import { canTransition, createRunState, isTerminal, type OccurrenceRef, type RunState } from '@bwa/interpreter'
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
  setSchedulePaused,
  claimEarlyCheckDay,
  isEarlyCheckOff,
  addDeviceNotice,
  type AwaySummaryItem,
  type QueueEntry,
  type ScheduleEntry,
  type WorkflowRecord,
} from '../lib/stores'
import { runtimeId } from '../lib/runtime'
import { earlyCheckInstantFor, localDateKeyInTz } from './localTime'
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
   * Store the schedule (`{ version, enabledAt }`) for an approved+active
   * version, seed its watermark at the scheduling moment (nothing before it
   * is owed), arm the alarm at the next occurrence when the doc declares a
   * trigger, and append the `scheduled` change-log entry. A doc without a
   * trigger stores the schedule intent without an alarm (nothing to fire).
   * Re-scheduling (a new version's approval) sets `enabledAt` again, so the
   * new version's changed trigger applies only to due times after it
   * (decision 6). Fresh entries are never paused.
   */
  scheduleWorkflow(workflowId: string, version: number): Promise<void>
  /** Remove the alarm, the schedule entry and the watermark; append `unscheduled`. */
  unscheduleWorkflow(workflowId: string, version: number): Promise<void>
  /**
   * Rebuild alarms from the `schedules` store (every service-worker start
   * path): catch up each workflow FIRST, then arm its next occurrence, then
   * run the due-day early check when the first start of the day is already
   * past 06:00 (task 4.1). Paused schedules are skipped entirely.
   * Idempotent. @returns the number of workflows rebuilt.
   */
  rebuildSchedules(): Promise<number>
  /** `chrome.alarms.onAlarm` handler for `workflow:<id>` alarms. */
  handleWorkflowAlarm(workflowId: string): Promise<void>
  /**
   * `chrome.alarms.onAlarm` handler for `early-check:<id>` alarms (task
   * 6.5, retimed by task 4.1): probe the site once (once per site per
   * day), raise-or-join the sign-in request when the session is signed
   * out, re-arm for the next due day with a usable check instant.
   */
  handleEarlyCheck(workflowId: string): Promise<void>
  /**
   * The side panel's Resume action (task 3.3): clear the paused flag, set
   * `enabledAt` to now (decision 6: occurrences start at enablement), then
   * catch up + re-arm. @returns false when nothing is scheduled.
   */
  resumeSchedule(workflowId: string): Promise<boolean>
  /**
   * The side panel-facing pause (the runner calls the shared
   * `pauseWorkflowScheduleNow` helper directly): flip the flag, clear the
   * alarms, record the notice. No-op when nothing is scheduled or already
   * paused.
   */
  pauseWorkflowSchedule(workflowId: string): Promise<void>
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
   *
   * Task 3.1 (design decision 6): the result is CLAMPED to the schedule's
   * `enabledAt` (−1ms, so a due instant exactly at enablement stays inside
   * the half-open `(after, horizon]` window): due times before enablement
   * are not occurrences — they neither run nor are reported missed. This is
   * the extension-side filter: `classifyMissed` (@bwa/workflow-schema) takes
   * only a window start, and the clamp lands exactly there.
   */
  async function catchUpAfter(workflowId: string, record: WorkflowRecord, version: number, enabledAtIso: string | undefined): Promise<Date> {
    const watermarks = await loadScheduleWatermarks()
    const stored = watermarks[workflowId]
    let base: Date | null = null
    if (stored !== undefined) {
      const parsed = new Date(Date.parse(stored))
      if (!Number.isNaN(parsed.getTime())) base = parsed
    }
    if (base === null) {
      for (let index = record.changeLog.length - 1; index >= 0; index--) {
        const entry = record.changeLog[index]
        if (entry?.kind === 'scheduled' && entry.version === version) {
          base = new Date(Date.parse(entry.at))
          break
        }
      }
    }
    if (base === null) base = deps.now()
    if (enabledAtIso !== undefined) {
      const enabledAt = Date.parse(enabledAtIso)
      if (!Number.isNaN(enabledAt)) base = new Date(Math.max(base.getTime(), enabledAt - 1))
    }
    return base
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
    const entry = (await loadSchedules())[workflowId]
    const after = await catchUpAfter(workflowId, record, version, entry?.enabledAt)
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
      // The same job is still going on (maybe pausing for days): a second run would only collide with it.
      // (Only an occurrence that comes due on time: a missed one caught up late still waits in the queue.)
      const onTime = now.getTime() - occ.dueTime.getTime() <= 5 * 60_000
      if (onTime && active !== null && active.workflowId === workflowId && !isTerminal(active.status)) {
        await recordTerminalForOccurrence(workflowId, occ, 'skipped-duplicate', {
          code: 'EARLIER_RUN_GOING',
          message: `The earlier run ${active.runId} of this workflow is still going on, so this occurrence did not start a second one.`,
        })
        continue
      }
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
   * Arm the morning session check (tasks 6.5 + 4.1): 06:00 in the trigger's
   * timezone on the next due day whose check instant is still USEFUL —
   * strictly after now (a past instant would fire immediately) and strictly
   * before that day's due time (the due time coming first means the run IS
   * the check — no separate probe). `trigger.earlyCheck: false` (task 4.2)
   * arms nothing. Idempotent — re-armed after every fire (handleEarlyCheck)
   * and on every rebuild.
   */
  async function armEarlyCheck(workflowId: string, version: number): Promise<void> {
    const loaded = await loadTrigger(workflowId, version)
    if (loaded === null) return
    const { trigger } = loaded
    // Opted out, in the document or by the approval's switch: no check is ever armed.
    if (trigger.earlyCheck === false || (await isEarlyCheckOff(workflowId))) return
    const now = deps.now()
    let cursor = now
    for (let guard = 0; guard < 400; guard++) {
      const next = nextOccurrence(trigger, workflowId, cursor)
      if (next === null) return
      const at = earlyCheckInstantFor(trigger, next.dueTime)
      if (at.getTime() > now.getTime() && at.getTime() < next.dueTime.getTime()) {
        deps.alarms.create(earlyCheckAlarmName(workflowId), { when: at.getTime() })
        return
      }
      // This due day has no usable check instant (its 06:00 already passed,
      // or the due time comes first): the FOLLOWING due day's.
      cursor = next.dueTime
    }
  }

  /**
   * Task 4.1: is the early check owed RIGHT NOW (the service-worker start
   * path)? True when the workflow's next due day is TODAY in its timezone,
   * the local clock is at or past 06:00 (Chrome's first start of the day
   * after the check hour) and strictly before the due time — the run that
   * comes first is itself the check.
   */
  async function earlyCheckDueNow(
    workflowId: string,
    trigger: ScheduleTrigger,
  ): Promise<{ dueTime: Date; dateKey: string } | null> {
    if (trigger.earlyCheck === false || (await isEarlyCheckOff(workflowId))) return null // opted out
    const now = deps.now()
    const next = nextOccurrence(trigger, workflowId, now)
    if (next === null) return null
    const dateKey = localDateKeyInTz(next.dueTime, trigger.timezone)
    if (dateKey !== localDateKeyInTz(now, trigger.timezone)) return null // due day is not today
    const checkAt = earlyCheckInstantFor(trigger, next.dueTime)
    if (now.getTime() < checkAt.getTime()) return null // before 06:00: the alarm owns the check
    if (now.getTime() >= next.dueTime.getTime()) return null // due first/passed: the run is the check
    return { dueTime: next.dueTime, dateKey }
  }

  /**
   * The shared check body (task 6.5): claim the site for today (once per
   * site per day across ALL workflows — the claim lands BEFORE the probe),
   * then probe via a throwaway tab. Decision rule: a sign-in signal WITHOUT
   * the expected page means signed out → raise-or-join the request (no
   * per-raise email; the debounce alarm schedules the ONE grouped morning
   * email). A fine page or a broken page does nothing here. The probe's
   * inputs resolve against NOW.
   */
  async function performEarlyCheck(workflowId: string, doc: WorkflowDocument, trigger: ScheduleTrigger, dateKey: string): Promise<void> {
    const probe = deps.probe
    if (probe === undefined) return // no probe wired (early-check tests that don't probe)
    // Once per site per day across all workflows (task 4.1): the claim is
    // the gate — the SECOND workflow sharing this site skips its probe.
    const claimed = await claimEarlyCheckDay(primarySiteOf(doc), dateKey)
    if (!claimed) return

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
      const now = deps.now()
      // Task 3.1 (decision 6): the schedule starts NOW — `enabledAt` is the
      // catch-up floor on approval (new, restored or imported workflows all
      // schedule through this click), and a re-approval of a new version
      // re-enables from its own approval moment. Fresh entries are never
      // paused: an explicit schedule click re-enables a paused schedule.
      const entry: ScheduleEntry = { version, enabledAt: now.toISOString() }
      await saveSchedule(workflowId, entry)
      // The schedule starts NOW: nothing earlier is owed, so the first
      // catch-up window begins at the scheduling moment.
      await saveScheduleWatermark(workflowId, now.toISOString())
      await armAlarm(workflowId, version)
      await recordScheduleChange(workflowId, version, true)
      // Task 9.13: the schedule state changed — the full-state registration
      // push to the backend can be (re-)scheduled (fire-and-forget; the sync
      // owns its own retries).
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
        if (entry.paused === true) continue // task 3.3: paused schedules hold no alarms and catch nothing up
        try {
          // Catch up FIRST (a restart mid-window must not lose the run),
          // then arm the next future occurrence.
          await catchUp(workflowId, entry.version)
          await armAlarm(workflowId, entry.version)
          // Task 4.1: the first service-worker start of a due day at or
          // after 06:00 IS the check moment — when Chrome opened at 09:00,
          // the 06:00 alarm was missed and the check runs now.
          const loaded = await loadTrigger(workflowId, entry.version)
          const due = loaded === null ? null : await earlyCheckDueNow(workflowId, loaded.trigger)
          if (loaded !== null && due !== null) {
            await performEarlyCheck(workflowId, loaded.doc, loaded.trigger, due.dateKey)
          }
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
      if (entry.paused === true) return // task 3.3: paused — no occurrences until the user resumes
      // ARM FIRST (fix-offline-and-recorder-review task 1.2 — design decision
      // 1's race note): between an alarm firing and the scheduler arming the
      // next one there is NO alarm, and `catchUp` below awaits storage reads
      // and enqueues — exactly the kind of yield a heartbeat beat can slip
      // into and report the schedule as missing. Normally the fire is AT its
      // due instant, so `nextOccurrence` from `now` returns the FOLLOWING
      // occurrence and this first arm is already final. In the early-fire
      // skew case (now still before the due time) this arm re-arms the
      // just-fired instant — harmless, because the catch-up below advances
      // the watermark and the arm AFTER it recomputes from that watermark.
      await armAlarm(workflowId, entry.version)
      await catchUp(workflowId, entry.version)
      // Final arm (idempotent): recomputes from the post-catch-up watermark,
      // which in the skew case sits past `now` — the pre-catch-up arm cannot
      // distinguish that case, so this one corrects it.
      await armAlarm(workflowId, entry.version)
    },

    /**
     * Task 6.5, retimed by task 4.1: the 06:00 alarm (or a stale re-fire).
     * Re-arm FIRST (idempotent — the next usable check instant), then probe
     * the site once through `performEarlyCheck`, which enforces the
     * once-per-site-per-day claim and skips when the due time came first.
     */
    async handleEarlyCheck(workflowId: string): Promise<void> {
      const entry = (await loadSchedules())[workflowId]
      if (entry === undefined) return // unscheduled: stale alarm
      if (entry.paused === true) return // paused: no checks either
      const loaded = await loadTrigger(workflowId, entry.version)
      if (loaded === null) return // no trigger (or version gone)
      const { doc, trigger } = loaded
      if (trigger.earlyCheck === false) {
        // Task 4.2: opted out — a version flip may leave a stale alarm
        // behind; clear it instead of re-arming.
        await deps.alarms.clear(earlyCheckAlarmName(workflowId))
        return
      }
      // Re-arm FIRST (idempotent): the next usable morning is armed even if
      // an early-fire re-entry or a probe error interrupts this one.
      await armEarlyCheck(workflowId, entry.version)
      const due = await earlyCheckDueNow(workflowId, trigger)
      if (due === null) return // stale alarm (not the due day, or the due time comes first)
      await performEarlyCheck(workflowId, doc, trigger, due.dateKey)
    },

    /**
     * Task 3.3: the side panel's Resume action. Clears the paused flag and
     * sets `enabledAt` to NOW (decision 6: due times while paused are not
     * occurrences — the clamp in catchUpAfter ignores them without
     * reporting them missed), then catches up + re-arms like a rebuild.
     */
    async resumeSchedule(workflowId: string): Promise<boolean> {
      const entry = (await loadSchedules())[workflowId]
      if (entry === undefined) return false
      await setSchedulePaused(workflowId, false, { enabledAt: deps.now().toISOString() })
      await catchUp(workflowId, entry.version)
      await armAlarm(workflowId, entry.version)
      // The backend payload changes (the schedule returns) — push must follow.
      deps.onSchedulesChanged?.()
      return true
    },

    async pauseWorkflowSchedule(workflowId: string): Promise<void> {
      const paused = await pauseWorkflowScheduleNow(workflowId, deps.alarms, deps.now())
      if (paused) deps.onSchedulesChanged?.()
    },

    async sendGroupedEarlyCheckEmail(): Promise<string[]> {
      return signIn.sendGroupedEarlyCheckEmail()
    },
  }
}

/**
 * The shared pause body (tasks 3.3 + 2.4's `pause_and_notify`, design
 * decision 7): flip the store flag, clear BOTH alarms (no occurrences while
 * paused), and record the side-panel notice. Exported so the RUNNER host
 * can pause the schedule the moment a run finalizes with
 * `pauseSchedule: true` — the scheduler instance is not involved in run
 * finalization. Returns false when nothing was scheduled here or the
 * schedule is already paused; the caller decides whether the schedules
 * sync must follow.
 */
export async function pauseWorkflowScheduleNow(workflowId: string, alarms: AlarmsDep, now: Date): Promise<boolean> {
  const entry = (await loadSchedules())[workflowId]
  if (entry === undefined || entry.paused === true) return false
  const record = await loadWorkflowRecord(workflowId)
  const name = record?.name ?? workflowId
  await setSchedulePaused(workflowId, true)
  await alarms.clear(workflowAlarmName(workflowId))
  await alarms.clear(earlyCheckAlarmName(workflowId))
  await addDeviceNotice(
    {
      kind: 'schedule-paused',
      workflowId,
      workflowName: name,
      text: `“${name}” failed and its schedule is paused — no more runs until you resume it on the workflow’s page.`,
    },
    now,
  )
  return true
}

/**
 * add-repair-flow (task 3.4, design decision 8): the CHRONIC pause — a
 * workflow whose repairs failed twice in a row is paused with the DISTINCT
 * `pausedReason: 'repair-exhausted'` and a notice asking the user to record
 * the job again. Mirrors `pauseWorkflowScheduleNow` (flag + both alarms
 * cleared + one device notice) except the reason and the wording: an
 * accepted repair may auto-resume an ordinary page-changed pause (task
 * 3.2), a repair-exhausted pause NEVER is. The change-log entry naming the
 * pause is the chronic counter's (`repair/chronic.ts`), not this helper's.
 */
export async function pauseForRepairExhausted(workflowId: string, alarms: AlarmsDep, now: Date): Promise<boolean> {
  const entry = (await loadSchedules())[workflowId]
  if (entry === undefined || entry.paused === true) return false
  const record = await loadWorkflowRecord(workflowId)
  const name = record?.name ?? workflowId
  await setSchedulePaused(workflowId, true, { pausedReason: 'repair-exhausted' })
  await alarms.clear(workflowAlarmName(workflowId))
  await alarms.clear(earlyCheckAlarmName(workflowId))
  await addDeviceNotice(
    {
      kind: 'repair-exhausted',
      workflowId,
      workflowName: name,
      text: `“${name}” kept breaking after repairs — its schedule is paused. Record the job again instead of repairing it.`,
    },
    now,
  )
  return true
}

/**
 * Storage-driven re-arm of ONE schedule's occurrence alarm (the heartbeat's
 * missing-alarm healing — fix-offline-and-recorder-review design decision
 * 1): after a contact REPORTED the schedule as missing an alarm, the device
 * re-arms it straight from the stores, so the schedule is healthy again
 * before its next due time. Module-level like `pauseWorkflowScheduleNow` —
 * the heartbeat module has no Scheduler instance.
 *
 * The eligibility filters mirror the heartbeat payload builder exactly
 * (scheduled, not paused, doc + version exist, locally approved, trigger
 * declared) — a schedule that holds no alarm BY CONTRACT (paused, approval
 * missing, no trigger) is not healed, so the next contact honestly reports
 * it again only when the contract expects an alarm. The arming mirrors the
 * private `armAlarm`: a watermark still in the future (an early-fire skew
 * catch-up that moved past `now`) wins as the window start, else `now` —
 * a re-arm can never resurrect an occurrence the host already handled.
 * Returns false when nothing was armed (the entry holds no alarm by
 * contract, or the cron cannot expand); the caller does not distinguish.
 */
export async function rearmScheduleAlarmFromStores(workflowId: string, alarms: AlarmsDep, now: Date): Promise<boolean> {
  const entry = (await loadSchedules())[workflowId]
  if (entry === undefined || entry.paused === true) return false
  const record = await loadWorkflowRecord(workflowId)
  const doc = record?.versions[entry.version]?.doc
  if (record === undefined || doc === undefined) return false
  if (record.approvals[entry.version] === undefined) return false // never claimed without a local approval
  if (doc.trigger === undefined) return false // no trigger → no alarm to re-arm
  const stored = (await loadScheduleWatermarks())[workflowId]
  const watermark = stored !== undefined ? new Date(Date.parse(stored)) : null
  const after = watermark !== null && watermark.getTime() > now.getTime() ? watermark : now
  const next = nextOccurrence(doc.trigger, workflowId, after)
  if (next === null) return false // unexpandable cron → nothing to arm
  alarms.create(workflowAlarmName(workflowId), { when: next.dueTime.getTime() })
  return true
}
