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
 * builder (unit-tested), an outcome union, never-throws handlers. Unpaired →
 * no-op (nothing to authenticate with). Failures persist `heartbeatError` in
 * the device settings (cleared on success — a silent dead contact loop would
 * read as "computer off" to the backend) and NEVER crash the worker.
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
} from '../lib/backend'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { isPairedSettings, loadSchedules, loadSettings, loadWorkflows, updateSettings, type ScheduleStore, type WorkflowStore } from '../lib/stores'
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
  /** One contact attempt right now (e.g. after pairing). */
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
    const backendUrl = deps.backendUrl ?? settings.backendUrl ?? DEFAULT_BACKEND_URL
    const backend = createBackendClient({ backendUrl, fetch: deps.fetch, token: async () => settings.deviceToken ?? null })
    try {
      const result = await backend.heartbeat(payload)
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
      return { outcome: 'sent', schedules: payload.nextDue.length }
    } catch (error) {
      if (isAccountDeletedError(error)) {
        // The account was deleted (410, add-account-data-rights — see
        // host/delivery.ts): clear the pairing like the 401 path below and
        // flag the deletion for the panel's one-time notice.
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
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          heartbeatError: 'Device access was revoked by the backend — pair this device again.',
        })
        return { outcome: 'unauthorized' }
      }
      const message = backendErrorText(error)
      await updateSettings({ heartbeatError: message })
      return { outcome: 'failed', message }
    }
  }

  return {
    beatNow,

    async handleHeartbeatAlarm(name: string): Promise<HeartbeatOutcome | null> {
      if (name !== HEARTBEAT_ALARM) return null
      // The periodic alarm keeps firing on its own — no re-arm needed.
      return beatNow()
    },

    async onWorkerStart(): Promise<HeartbeatOutcome> {
      // Catch-up arming: alarms are wiped on extension updates, so the
      // cadence is rebuilt on every start path (idempotent).
      armNextBeat()
      return beatNow()
    },
  }
}
