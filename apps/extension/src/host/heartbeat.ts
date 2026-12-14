/**
 * The device heartbeat (task 2.2 — design decision 1 of
 * add-offline-aware-scheduling): a lightweight contact call every 15 minutes
 * while Chrome runs, plus once at service-worker start. Chrome may run for
 * hours without a result to send, and every authenticated device call
 * updates the backend's `devices.lastSeenAt` — this cadence keeps that fact
 * fresh on a running Chrome (a switched-off computer sends nothing and reads
 * as offline, which is exactly the signal the backend classifies with).
 *
 * THE PAYLOAD IS THE POINT: per locally approved schedule, the time of the
 * alarm Chrome ACTUALLY holds, read through `AlarmsDep.get(workflowAlarmName(id))`
 * (fix-offline-and-recorder-review design decision 1) — a stored schedule is
 * NOT proof of an armed alarm, so the payload reads chrome.alarms instead of
 * recomputing from the schedules store. Schedules the filter chain expects an
 * alarm for but Chrome does not hold are listed in `missing`; after the
 * contact is SENT, `beatNow` re-arms them from storage (the backend must
 * learn the alarm was lost BEFORE the device heals it, or a lost alarm could
 * never be observed). The backend compares the contact against its own
 * expected runs and alerts the missing ones at once.
 *
 * STRUCTURE follows schedule-sync.ts: alarm-name constants, a pure payload
 * builder (unit-tested), an outcome union, never-throws handlers, and a
 * SINGLE-FLIGHT beat (concurrent start paths share one contact — the
 * lifecycle wiring fires `onWorkerStart` more than once per worker start).
 * Unpaired →
 * no-op (nothing to authenticate with). Failures persist `heartbeatError` in
 * the device settings (cleared on success — a silent dead contact loop would
 * read as "computer off" to the backend) and NEVER crash the worker.
 *
 * SERVER FLAGS (add-ratings-and-autonomy task 5.4, design decision 7): the
 * reply's ADDITIVE `pendingFlags` lists unacknowledged web-app flags for
 * this device (oldest first). Each is applied DEMOTE-ONLY after the contact
 * — a known run loses one rung through `setRunFlag(source: 'server')`, an
 * unknown run is acknowledged and ignored — and its uuid joins the
 * persisted `pendingFlagAcks` ledger, which the NEXT beat's request carries
 * as `acknowledgedFlagIds` and a successful contact clears (the backend
 * re-lists flags until acked, the withdrawals' re-delivery semantics). No
 * server message can ever RAISE a level.
 *
 * CONNECTOR DRAFTS (add-chat-connector task 4.2): the reply's ADDITIVE
 * `pendingDrafts` count sends the device into the pull-and-acknowledge step
 * (host/connector-pull.ts) after every other reply field is processed —
 * never blocking the contact, 401/410 through the unpair paths below,
 * everything else retried by the next beat (the unacked count re-announces).
 *
 * The alarm is a true `chrome.alarms` PERIODIC alarm (`periodInMinutes`, not
 * a re-armed one-shot like the sync loops): the contact must keep flowing
 * even when an attempt dies with the service worker.
 */

import {
  ACCOUNT_DELETED_NOTICE,
  backendErrorText,
  createBackendClient,
  isAccountDeletedError,
  isUnauthorizedError,
  type HeartbeatNextDueEntry,
  type HeartbeatWirePayload,
  type PendingRunFlagWire,
} from '../lib/backend'
import { clearPlanCache, savePlanCache } from '../lib/stores'
import { pullConnectorDrafts } from './connector-pull'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import {
  isPairedSettings,
  loadRunHistory,
  loadSchedules,
  loadSettings,
  loadWorkflows,
  setRunFlag,
  updateSettings,
  type ScheduleStore,
  type WorkflowStore,
} from '../lib/stores'
import { applyWithdrawnWorkflows } from './withdrawals'
import { rearmScheduleAlarmFromStores, workflowAlarmName } from './scheduler'
import type { AlarmsDep } from './types'

/* ------------------------------------------------------------------ */
/* Alarm name + tuning constants                                        */
/* ------------------------------------------------------------------ */

/** The 15-minute periodic contact alarm (`heartbeat`), armed at worker start. */
export const HEARTBEAT_ALARM = 'heartbeat'

/** The contact cadence in minutes (design decision 1; the soak decides whether 30 is enough). */
export const HEARTBEAT_INTERVAL_MINUTES = 15

/**
 * The `acknowledgedFlagIds` wire cap (add-ratings-and-autonomy task 5.4 —
 * the backend contract accepts at most 100 uuids per request). A longer
 * backlog stays persisted (`pendingFlagAcks`) and flows over later beats —
 * the backend re-lists flags until acked, so nothing is lost.
 */
export const PENDING_FLAG_ACK_LIMIT = 100

/* ------------------------------------------------------------------ */
/* Payload builder (reads the alarms — the store is NOT the armed set)  */
/* ------------------------------------------------------------------ */

/**
 * The heartbeat payload from a workflow-store + schedules-store snapshot and
 * the alarms Chrome holds. One entry per scheduled workflow whose scheduled
 * version still exists, is approved and declares a trigger — exactly the set
 * an armed alarm EXISTS for (the same filters as the registration payload,
 * since the backend compares against what it registered). For each such
 * schedule the due time is the pending alarm's `scheduledTime` — NOT a
 * `nextOccurrence` recomputation, which would paper over a deleted alarm
 * (the defect this fixes). A schedule in that set WITHOUT a pending alarm is
 * reported in `missing` instead: honest absence, alerted by the backend and
 * re-armed by `beatNow` once the contact is through. Entries outside the
 * filter set (paused, unapproved, no doc, no trigger) hold no alarm by
 * contract and appear in neither list.
 */
export async function buildHeartbeatNextDue(workflows: WorkflowStore, schedules: ScheduleStore, alarms: AlarmsDep): Promise<HeartbeatWirePayload> {
  const nextDue: HeartbeatNextDueEntry[] = []
  const missing: string[] = []
  for (const [workflowId, entry] of Object.entries(schedules)) {
    if (entry.paused === true) continue // paused: no armed alarm exists (task 3.3 of harden-run-correctness)
    const record = workflows[workflowId]
    const doc = record?.versions[entry.version]?.doc
    if (record === undefined || doc === undefined) continue
    if (record.approvals[entry.version] === undefined) continue // never claimed without a local approval
    if (doc.trigger === undefined) continue // no trigger → no armed alarm to report
    const alarm = await alarms.get(workflowAlarmName(workflowId))
    if (alarm === undefined) {
      // The schedule expects an alarm and Chrome holds none: name it (the
      // backend alerts it; the beat re-arms it after this contact).
      missing.push(workflowId)
      continue
    }
    nextDue.push({ workflowClientId: workflowId, nextDueTime: new Date(alarm.scheduledTime).toISOString() })
  }
  return { nextDue, missing }
}

/* ------------------------------------------------------------------ */
/* Server flags (add-ratings-and-autonomy task 5.4, design decision 7)  */
/* ------------------------------------------------------------------ */

/**
 * Apply the beat's `pendingFlags` (design decision 7 — a web-app flag "can
 * only demote, never promote"): per flag, the workflow must be known
 * locally and the run must exist in run history — anything else is
 * ACK-AND-IGNORED (a server-side flag naming a run this device does not
 * know carries no local truth, and acknowledging it is what stops the
 * re-delivery). A known run is demoted exactly one rung through the wave-1
 * store API (`setRunFlag` with `source: 'server'`, which can never raise
 * the level — level 0 stays 0) and its flag record makes the run surface as
 * a rating request in the status snapshot. Returns EVERY processed flag's
 * ack id — applied or ignored, both stop the backend's re-listing.
 */
export async function applyServerFlags(flags: readonly PendingRunFlagWire[], now: Date): Promise<string[]> {
  if (flags.length === 0) return []
  const [workflows, history] = await Promise.all([loadWorkflows(), loadRunHistory()])
  const acknowledged: string[] = []
  for (const flag of flags) {
    const known = workflows[flag.workflowClientId] !== undefined
    const run = known ? history.filter((record) => record.runId === flag.runId && record.workflowId === flag.workflowClientId).at(-1) : undefined
    if (run === undefined) {
      // Unknown run (or unknown workflow): ack-and-ignore — NO local change,
      // no level move, no event (decision 7's compromised-server answer).
      acknowledged.push(flag.id)
      continue
    }
    await setRunFlag(flag.runId, {
      workflowId: flag.workflowClientId,
      ...(flag.reason !== null ? { reason: flag.reason } : {}),
      source: 'server',
      at: now.toISOString(),
    })
    acknowledged.push(flag.id)
  }
  return acknowledged
}

/* ------------------------------------------------------------------ */
/* Outcomes                                                             */
/* ------------------------------------------------------------------ */

export type HeartbeatOutcome =
  | { outcome: 'sent'; schedules: number }
  | { outcome: 'unpaired' }
  | { outcome: 'unauthorized' }
  | { outcome: 'account-deleted' }
  | { outcome: 'failed'; message: string }

/* ------------------------------------------------------------------ */
/* The heartbeat module                                                 */
/* ------------------------------------------------------------------ */

export interface HeartbeatDeps {
  /** Injected clock — re-arms healed schedules from "now" (the payload no longer computes occurrences). */
  now(): Date
  alarms: AlarmsDep
  /** Injectable fetch (tests). Default: the ambient fetch (the service worker). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Test seam for the base URL; default: the settings' backendUrl ?? DEFAULT_BACKEND_URL. */
  backendUrl?: string
  /**
   * Called when a contact response withdrew schedules from this device
   * (harden-run-correctness task 5.2, design decision 8): the backend
   * payload changed, so the full-state registration push must follow
   * (the ack). Fire-and-forget by contract. Absent → no sync.
   */
  onSchedulesChanged?: () => void
  /**
   * ADDITIVE (add-ratings-and-autonomy task 5.4): called when an applied
   * server flag changed the LEVEL — device state riding the backup
   * (design decision 1), so the account backup push must follow. Fire-and-
   * forget by contract; absent → no push (the next dirty-state push carries
   * the level anyway).
   */
  onBackupChanged?: () => void
}

export interface Heartbeat {
  /**
   * Service-worker start path: (re-)arm the 15-minute periodic alarm, then
   * post one contact immediately (design decision 1). Idempotent —
   * re-creating a same-named periodic alarm replaces it.
   */
  onWorkerStart(): Promise<HeartbeatOutcome>
  /**
   * `chrome.alarms.onAlarm` handler for the heartbeat alarm: one contact
   * attempt (the periodic alarm keeps firing on its own). Returns null for
   * alarms this module does not own.
   */
  handleHeartbeatAlarm(name: string): Promise<HeartbeatOutcome | null>
  /**
   * One contact attempt right now (e.g. after pairing). Single-flight: while
   * a beat is already in flight this returns THAT beat's outcome instead of
   * starting a second concurrent contact.
   */
  beatNow(): Promise<HeartbeatOutcome>
}

export function createHeartbeat(deps: HeartbeatDeps): Heartbeat {
  /** Arm the periodic cadence (chrome.alarms replaces same-named alarms). */
  function armNextBeat(): void {
    deps.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_INTERVAL_MINUTES })
  }

  async function beatNow(): Promise<HeartbeatOutcome> {
    const settings = await loadSettings()
    if (!isPairedSettings(settings)) {
      // Unpaired: nothing to authenticate with, and the local-only build
      // never contacts a backend — a silent no-op by contract.
      return { outcome: 'unpaired' }
    }
    const [workflows, schedules] = await Promise.all([loadWorkflows(), loadSchedules()])
    const payload = await buildHeartbeatNextDue(workflows, schedules, deps.alarms)
    // The flag-ack ledger (add-ratings-and-autonomy task 5.4): ids APPLIED
    // on an earlier beat ride this request (≤100, oldest first — the wire
    // cap); a successful contact clears exactly the sent ones. A failed
    // beat never touches the ledger, so the ack is retried with the flag
    // still listed (the backend re-delivers until acked, like withdrawals).
    const acksSent = (settings.pendingFlagAcks ?? []).slice(0, PENDING_FLAG_ACK_LIMIT)
    const wirePayload: HeartbeatWirePayload = {
      ...payload,
      ...(acksSent.length > 0 ? { acknowledgedFlagIds: acksSent } : {}),
    }
    const backendUrl = deps.backendUrl ?? settings.backendUrl ?? DEFAULT_BACKEND_URL
    const backend = createBackendClient({ backendUrl, fetch: deps.fetch, token: async () => settings.deviceToken ?? null })
    try {
      const result = await backend.heartbeat(wirePayload)
      await updateSettings({ heartbeatError: undefined })
      // The contact is THROUGH: heal the alarms it just reported missing
      // (fix-offline-and-recorder-review design decision 1). Strictly AFTER
      // the contact by contract — re-arming first would let a lost alarm
      // heal before the backend ever learned about it, and the defect this
      // fixes is exactly such a silent heal. The re-arm reads the schedule
      // from storage (the same eligibility filters the builder applies), so
      // a schedule paused or unscheduled since the snapshot arms nothing and
      // the next contact simply stops listing it. Failures arm nothing and
      // are retried by the next beat's report.
      for (const workflowId of payload.missing) {
        await rearmScheduleAlarmFromStores(workflowId, deps.alarms, deps.now())
      }
      // Harden-run-correctness task 5.2 (design decision 8): the contact
      // response lists schedules withdrawn from this device by ownership
      // moves — disable them locally (+ side-panel notice). The list
      // re-delivers until this device's next schedules sync omits the
      // workflow, which `onSchedulesChanged` triggers (the ack).
      if (result.withdrawnWorkflows.length > 0) {
        await applyWithdrawnWorkflows(result.withdrawnWorkflows, {
          now: deps.now(),
          alarms: deps.alarms,
          onSchedulesChanged: deps.onSchedulesChanged,
        })
      }
      // Server flags (add-ratings-and-autonomy task 5.4, design decision
      // 7): apply DEMOTE-ONLY (unknown runs ack-and-ignored), ack AFTER the
      // apply — the next beat's request carries these ids and its success
      // clears them (the backend re-lists flags until acked, so a lost
      // response re-applies; a flag re-applied demotes the same one rung).
      const appliedNow = await applyServerFlags(result.pendingFlags, deps.now())
      const remainingAcks = (settings.pendingFlagAcks ?? []).filter((id) => !acksSent.includes(id))
      const nextAcks = [...remainingAcks, ...appliedNow]
      await updateSettings({ pendingFlagAcks: nextAcks.length > 0 ? nextAcks : undefined })
      // An applied flag moved a level (backed-up state) — the backup follows.
      if (appliedNow.length > 0) deps.onBackupChanged?.()
      // add-billing ("the device learns its plan at each contact"): cache
      // the reply's plan + entitlements for the panel and the offline
      // limits. A lagging backend omits the fields — the cache is then LEFT
      // AS IS (never reset from an omission). A granted entitlement also
      // clears a recorded runtime upgrade notice (savePlanCache).
      // add-hosted-ai-drafting (task 3.1): the reply's hostedAiAvailable
      // route flag rides along the same way — cached when carried, kept as
      // is when a lagging backend omits it.
      if (result.plan !== undefined && result.entitlements !== undefined && settings.deviceId !== undefined) {
        await savePlanCache(settings.deviceId, result.plan, result.entitlements, deps.now().toISOString(), {
          hostedAiAvailable: result.hostedAiAvailable,
          // add-guided-builder (task 4.4): the trial snapshot rides the same
          // way — cached when carried, kept as is when a lagging backend
          // omits it.
          trial: result.trial,
        })
      }
      // add-chat-connector (task 4.2, design decision 5): the reply's
      // `pendingDrafts` announces chat-connector drafts — pull them NOW,
      // after every other reply field is processed (flags above, plan cache
      // above; the withdrawal + re-arm steps come earlier still), so this
      // step can never change how the contact itself behaves. 401/410
      // PROPAGATE into the catch below (the established unpair paths);
      // every retryable failure is logged and left to the next beat — the
      // server keeps the drafts unacked, so `pendingDrafts` stays > 0 and
      // the pull re-runs on the next contact (offline-first: no queue, no
      // extra state — the count IS the retry mechanism).
      if (result.pendingDrafts !== undefined && result.pendingDrafts > 0) {
        try {
          const pull = await pullConnectorDrafts({ backend, now: deps.now })
          // An import changed the workflow store (backed-up state) — the
          // account backup push follows, exactly like every other import
          // path (task 9.13). Skips and invalid acks change nothing, so
          // they push nothing.
          if (pull.imported > 0) deps.onBackupChanged?.()
        } catch (error) {
          if (isUnauthorizedError(error) || isAccountDeletedError(error)) throw error
          console.error('[bwa] connector draft pull failed — the next heartbeat retries', error)
        }
      }
      return { outcome: 'sent', schedules: payload.nextDue.length }
    } catch (error) {
      if (isAccountDeletedError(error)) {
        // The account was deleted (410, add-account-data-rights — see
        // host/delivery.ts): clear the pairing like the 401 path below and
        // flag the deletion for the panel's one-time notice. The plan cache
        // dies with the pairing (add-billing): an unpaired device shows no
        // plan and answers no prompts.
        await clearPlanCache()
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          accountDeleted: true,
          accountDeletedNoticeSeen: false,
          heartbeatError: ACCOUNT_DELETED_NOTICE,
        })
        return { outcome: 'account-deleted' }
      }
      if (isUnauthorizedError(error)) {
        // Token revoked: clear it and reflect `paired: false` (the panel
        // reflects it) — same handling as the schedule-registration sync.
        // The plan cache dies with the pairing (add-billing).
        await clearPlanCache()
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          heartbeatError: 'Device access was revoked by the backend — pair this device again.',
        })
        return { outcome: 'unauthorized' }
      }
      // A 402 plan-required CANNOT arrive on a heartbeat (the contact is
      // never gated — the backend answers it for every plan), and no other
      // failure ever touches the pairing or the plan cache.
      const message = backendErrorText(error)
      await updateSettings({ heartbeatError: message })
      return { outcome: 'failed', message }
    }
  }

  /**
   * SINGLE-FLIGHT: at most one beat in flight, later callers await it. The
   * worker-start wiring fires `onWorkerStart` from every lifecycle path there
   * is (background.ts: the top-level revival path AND `onStartup` /
   * `onInstalled` fire on the same worker start), so a browser start or an
   * extension update ran TWO concurrent beats — and on exactly those events
   * the schedule alarms were just wiped, so BOTH beats built their payloads
   * before either heal re-armed, both reported the same schedules in
   * `missing`, and the backend's `missing-schedule-alarm` channel fired twice
   * per schedule for one lost-alarm event (the design's steady state is ONE
   * alert per report: "loud on every beat before the heal"). The post-contact
   * duties were all idempotent by deliberate design (withdrawals, flags,
   * drafts) — keeping ONE beat makes them run once instead of leaning on
   * that idempotence. The slot clears on settle, so the 15-minute periodic
   * cadence and sequential beats start fresh contacts as before.
   */
  let inFlight: Promise<HeartbeatOutcome> | null = null
  function beat(): Promise<HeartbeatOutcome> {
    if (inFlight !== null) return inFlight
    const running = beatNow().finally(() => {
      if (inFlight === running) inFlight = null
    })
    inFlight = running
    return running
  }

  return {
    beatNow: beat,

    async handleHeartbeatAlarm(name: string): Promise<HeartbeatOutcome | null> {
      if (name !== HEARTBEAT_ALARM) return null
      // The periodic alarm keeps firing on its own — no re-arm needed.
      return beat()
    },

    async onWorkerStart(): Promise<HeartbeatOutcome> {
      // Catch-up arming: alarms are wiped on extension updates, so the
      // cadence is rebuilt on every start path (idempotent). ALWAYS armed,
      // even when this start joins a beat already in flight — the cadence
      // does not depend on the contact.
      armNextBeat()
      return beat()
    },
  }
}
