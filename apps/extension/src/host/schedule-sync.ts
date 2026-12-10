/**
 * The schedule-registration sync (task 9.13): the schedules store → backend
 * pipeline. THE missing leg of missed-run protection: without this push the
 * server never learns the device's schedules, so its expected-run horizon
 * stays empty and no missed-run email can ever fire.
 *
 * SEMANTICS (mirroring `apps/backend/src/sync/registrations.ts`): the payload
 * is the device's COMPLETE schedule state (the schedules store IS the full
 * state — entries exist only while a workflow is scheduled) and `withdrawn`
 * is always empty: the server withdraws whatever the payload does not
 * mention. Disabled = unscheduled = absent. Every push is a full-state
 * replace, so retries are idempotent.
 *
 * FAILURE SEMANTICS ARE THE POINT: a silently-failed push leaves missed-run
 * protection DORMANT. Therefore every mutation marks a PERSISTED dirty flag
 * (settings.schedulesDirty) before anything is attempted, the push retries
 * on the flush cadence (own one-shot alarms shaped exactly like
 * delivery.ts), failures persist `schedulesSyncError` for the panel's
 * delivery-status reply, and success clears both. Unpaired → skip (like
 * delivery).
 *
 * ALARMS (all one-shot, MV3-friendly — rebuilt on worker start):
 * - `schedules-sync` every 15 MINUTES (re-armed after EVERY attempt; the
 *   fixed cadence is the v1 backoff, as with the outbox flush);
 * - `schedules-sync-soon` 30 SECONDS after any schedule mutation (the
 *   debounce, armed IF-ABSENT so a burst cannot postpone it forever);
 * - a (dirty-gated) attempt on every SERVICE-WORKER START.
 */

import { ACCOUNT_DELETED_NOTICE, backendErrorText, createBackendClient, isAccountDeletedError, isUnauthorizedError, retryableFailureReason, type SyncSchedulesWirePayload, type ScheduleRegistrationWire } from '../lib/backend'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { clearPlanCache, isPairedSettings, loadSchedules, loadSettings, loadWorkflows, updateSettings, type ScheduleStore, type WorkflowStore } from '../lib/stores'
import { applyWithdrawnWorkflows } from './withdrawals'
import type { AlarmsDep } from './types'

/* ------------------------------------------------------------------ */
/* Alarm names + tuning constants                                       */
/* ------------------------------------------------------------------ */

/** The 15-minute retry cadence (`schedules-sync`), re-armed after each attempt. */
export const SCHEDULES_SYNC_ALARM = 'schedules-sync'
/** The 30-second post-mutation debounce (`schedules-sync-soon`). */
export const SCHEDULES_SYNC_SOON_ALARM = 'schedules-sync-soon'

export const SCHEDULES_SYNC_INTERVAL_MS = 15 * 60 * 1000
export const SCHEDULES_SYNC_DEBOUNCE_MS = 30 * 1000

/* ------------------------------------------------------------------ */
/* Payload builder (pure — the schedules store IS the full state)        */
/* ------------------------------------------------------------------ */

/**
 * The full-state registration payload from a workflow-store + schedules-
 * store snapshot. One entry per scheduled workflow whose scheduled version
 * still exists, is approved and declares a trigger — sent verbatim. An
 * entry that cannot be built (deleted doc, unapproved stray) is OMITTED:
 * server-side absence withdraws it, which is the honest state (the device
 * can no longer run that schedule anyway). `withdrawn` is always empty.
 */
export function buildSchedulesPayload(workflows: WorkflowStore, schedules: ScheduleStore): SyncSchedulesWirePayload {
  const registrations: ScheduleRegistrationWire[] = []
  for (const [workflowId, entry] of Object.entries(schedules)) {
    if (entry.paused === true) continue // paused: no armed alarm, no server-side schedule to protect (task 3.3)
    const record = workflows[workflowId]
    const doc = record?.versions[entry.version]?.doc
    if (record === undefined || doc === undefined) continue
    if (record.approvals[entry.version] === undefined) continue // never registered without a local approval
    if (doc.trigger === undefined) continue // no trigger → no server-side schedule to protect
    registrations.push({
      workflowClientId: workflowId,
      workflowName: record.name,
      trigger: doc.trigger,
      workflowVersion: entry.version,
    })
  }
  return { schedules: registrations, withdrawn: [] }
}

/* ------------------------------------------------------------------ */
/* Outcomes                                                             */
/* ------------------------------------------------------------------ */

export type ScheduleSyncOutcome =
  | { outcome: 'clean' }
  | { outcome: 'unpaired' }
  | { outcome: 'synced'; registered: number }
  | { outcome: 'unauthorized' }
  | { outcome: 'account-deleted' }
  | { outcome: 'failed'; reason: 'network' | 'server' | 'rate-limited' | 'bad-request'; message: string }

/* ------------------------------------------------------------------ */
/* The sync module                                                      */
/* ------------------------------------------------------------------ */

export interface ScheduleSyncDeps {
  /** Injected clock. */
  now(): Date
  alarms: AlarmsDep
  /** Injectable fetch (tests). Default: the ambient fetch (the service worker). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Test seam for the base URL; default: the settings' backendUrl ?? DEFAULT_BACKEND_URL. */
  backendUrl?: string
}

export interface ScheduleSync {
  /**
   * A schedule changed (schedule/unschedule — the scheduler's choke points):
   * mark the persisted dirty flag and arm the 30 s debounce, if not pending.
   * Fire-and-forget safe; NEVER throws to the caller.
   */
  onSchedulesChanged(): void
  /**
   * One full-state push attempt. Dirty-gated unless forced (pairing's
   * initial sync forces): a clean device has nothing to say and the server
   * already holds its exact state (full-state replace is idempotent).
   */
  pushNow(opts?: { force?: boolean }): Promise<ScheduleSyncOutcome>
  /**
   * `chrome.alarms.onAlarm` handler for both sync alarms: one dirty-gated
   * push, then re-arm the 15-minute cadence. Returns null for alarms this
   * module does not own.
   */
  handleSyncAlarm(name: string): Promise<ScheduleSyncOutcome | null>
  /**
   * Service-worker start path: re-arm the cadence, then attempt one push
   * when the last attempt failed or the dirty flag is set (the flag covers
   * both — a failed attempt keeps it set).
   */
  onWorkerStart(): Promise<ScheduleSyncOutcome>
}

export function createScheduleSync(deps: ScheduleSyncDeps): ScheduleSync {
  /**
   * Bumped on every mutation, read before a push and compared after: a
   * mutation that lands WHILE a push is in flight must not be clobbered by
   * the success-clear (the single-threaded worker still interleaves awaits).
   */
  let dirtyGeneration = 0

  /** Arm the next 15-minute cadence (one-shot; re-armed after every attempt). */
  function armNextSync(): void {
    deps.alarms.create(SCHEDULES_SYNC_ALARM, { when: deps.now().getTime() + SCHEDULES_SYNC_INTERVAL_MS })
  }

  /** Arm the debounce alarm only when none is pending (a burst never postpones it). */
  async function armDebounceIfAbsent(): Promise<void> {
    if (deps.alarms.get !== undefined) {
      const pending = await deps.alarms.get(SCHEDULES_SYNC_SOON_ALARM)
      if (pending !== undefined) return
    }
    deps.alarms.create(SCHEDULES_SYNC_SOON_ALARM, { when: deps.now().getTime() + SCHEDULES_SYNC_DEBOUNCE_MS })
  }

  function onSchedulesChanged(): void {
    dirtyGeneration += 1
    void (async () => {
      await updateSettings({ schedulesDirty: true })
      await armDebounceIfAbsent()
    })().catch((error: unknown) => {
      console.error('[bwa] marking the schedules dirty flag failed', error)
    })
  }

  async function pushNow(opts?: { force?: boolean }): Promise<ScheduleSyncOutcome> {
    const settings = await loadSettings()
    if (!opts?.force && settings.schedulesDirty !== true) return { outcome: 'clean' }
    if (!isPairedSettings(settings)) {
      // Unpaired: nothing to authenticate with. The dirty flag stays — the
      // pair-then-sync path (force) delivers the full state.
      return { outcome: 'unpaired' }
    }
    const generationAtStart = dirtyGeneration
    const [workflows, schedules] = await Promise.all([loadWorkflows(), loadSchedules()])
    const payload = buildSchedulesPayload(workflows, schedules)
    const backendUrl = deps.backendUrl ?? settings.backendUrl ?? DEFAULT_BACKEND_URL
    const backend = createBackendClient({ backendUrl, fetch: deps.fetch, token: async () => settings.deviceToken ?? null })
    try {
      const result = await backend.registerSchedules(payload)
      // Harden-run-correctness task 5.2 (design decision 8): non-empty
      // exactly when THIS payload still named a schedule another device
      // owns (those entries were dropped as stale) — disable them locally
      // (+ side-panel notice). Re-marking dirty via onSchedulesChanged is
      // the ack: the NEXT push omits the workflow and the backend stops
      // re-delivering the withdrawal.
      if (result.withdrawnWorkflows.length > 0) {
        await applyWithdrawnWorkflows(result.withdrawnWorkflows, {
          now: deps.now(),
          alarms: deps.alarms,
          onSchedulesChanged: () => onSchedulesChanged(),
        })
      }
      if (dirtyGeneration === generationAtStart) {
        // No mutation raced the attempt: the server now holds exactly the
        // store's state — clear dirty + the honest error. (A withdrawal
        // above re-marked dirty through the generation bump, so the flag
        // survives for the ack push.)
        await updateSettings({ schedulesDirty: false, schedulesSyncError: undefined })
      }
      return { outcome: 'synced', registered: payload.schedules.length }
    } catch (error) {
      if (isAccountDeletedError(error)) {
        // The account was deleted (410, add-account-data-rights — see
        // host/delivery.ts): clear the pairing like the 401 path and flag
        // the deletion; the dirty flag stays, harmless while unpaired.
        // The plan cache dies with the pairing (add-billing).
        await clearPlanCache()
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          accountDeleted: true,
          accountDeletedNoticeSeen: false,
          schedulesSyncError: ACCOUNT_DELETED_NOTICE,
        })
        return { outcome: 'account-deleted' }
      }
      if (isUnauthorizedError(error)) {
        // Token revoked: clear it and reflect `paired: false` (the panel
        // reflects it); the dirty flag stays for the next pairing. The plan
        // cache dies with the pairing (add-billing).
        await clearPlanCache()
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          schedulesSyncError: 'Device access was revoked by the backend — pair this device again.',
        })
        return { outcome: 'unauthorized' }
      }
      // `retryableFailureReason` keeps the outcome union honest now that
      // 'plan-required' joined BackendErrorKind (add-billing): a 402 cannot
      // arrive on schedule registration (never gated), and any error here
      // retries on the cadence without ever touching the pairing.
      const reason = retryableFailureReason(error)
      const message = backendErrorText(error)
      await updateSettings({ schedulesSyncError: message })
      return { outcome: 'failed', reason, message }
    }
  }

  return {
    onSchedulesChanged,

    pushNow,

    async handleSyncAlarm(name: string): Promise<ScheduleSyncOutcome | null> {
      if (name !== SCHEDULES_SYNC_ALARM && name !== SCHEDULES_SYNC_SOON_ALARM) return null
      const outcome = await pushNow()
      // Re-arm AFTER the attempt (success or failure): the 15-minute
      // cadence restarts from now, exactly the v1 backoff.
      armNextSync()
      return outcome
    },

    async onWorkerStart(): Promise<ScheduleSyncOutcome> {
      // Catch-up arming: alarms are wiped on extension updates, so the
      // cadence is rebuilt on every start path (one-shot idempotent).
      armNextSync()
      return pushNow()
    },
  }
}
