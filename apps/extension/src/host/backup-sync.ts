/**
 * The account backup push (task 9.13): the workflow store → backend backup.
 *
 * SEMANTICS (mirroring `apps/backend/src/sync/backup.ts`): POST is a
 * FULL-STATE replace at the ACCOUNT level — workflows are upserted by
 * (account, clientId) with ALL their versions (versions absent from the
 * payload are deleted server-side), and account workflows the payload does
 * NOT mention are soft-deleted. So the payload is built from the ENTIRE
 * workflow store: every record, every version's doc verbatim, the device-
 * reported activeVersion, the per-version approval records keyed by version
 * (metadata; the backend aggregates across devices on GET) and the
 * workflow-level autonomy data — ACTIVE test cases verbatim, ratings and
 * the backed-up level (add-ratings-and-autonomy task 5.1). Full-state
 * replace makes retries idempotent.
 *
 * TRIGGERS: workflow mutations that change backed-up state — import and
 * version approval (approval state changed) and, since
 * add-ratings-and-autonomy, rating / flag / test-case-retirement handlers
 * (ratings, active cases and the LEVEL ride the backup) — mark a PERSISTED
 * dirty flag and arm the 30 s debounce (arm-if-absent, mirroring
 * outbox-flush-soon); pairing pushes the initial full state; failures retry
 * on the 15-minute cadence and persist `backupSyncError` for the panel's
 * delivery-status reply. Success clears dirty + error. Unpaired → skip
 * (like delivery).
 *
 * ALARMS: `backup-sync` every 15 MINUTES (re-armed after every attempt) and
 * `backup-sync-soon` 30 SECONDS after a mutation — the delivery.ts shape.
 */

import { ACCOUNT_DELETED_NOTICE, backendErrorText, createBackendClient, isAccountDeletedError, isPlanRequiredError, isUnauthorizedError, retryableFailureReason, type SyncBackupWirePayload, type BackupRatingWire, type BackupWorkflowWire } from '../lib/backend'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import {
  clearPlanCache,
  isPairedSettings,
  loadAutonomyStates,
  loadPlan,
  loadRatings,
  loadSettings,
  loadTestCases,
  loadWorkflows,
  patchPlanEntitlement,
  updateSettings,
  type AutonomyState,
  type RatingRecord,
  type TestCaseRecord,
  type VersionProvenance,
  type WorkflowStore,
} from '../lib/stores'
import type { AlarmsDep } from './types'

/* ------------------------------------------------------------------ */
/* Alarm names + tuning constants                                       */
/* ------------------------------------------------------------------ */

/** The 15-minute retry cadence (`backup-sync`), re-armed after each attempt. */
export const BACKUP_SYNC_ALARM = 'backup-sync'
/** The 30-second post-mutation debounce (`backup-sync-soon`). */
export const BACKUP_SYNC_SOON_ALARM = 'backup-sync-soon'

export const BACKUP_SYNC_INTERVAL_MS = 15 * 60 * 1000
export const BACKUP_SYNC_DEBOUNCE_MS = 30 * 1000

/* ------------------------------------------------------------------ */
/* Payload builder (pure — the workflow store IS the full state)         */
/* ------------------------------------------------------------------ */

/**
 * The full account backup payload from a workflow-store snapshot: EVERY
 * record with ALL its versions (decimal-string keys, docs verbatim), the
 * active version (null while nothing is approved/active), per-version
 * approval metadata keyed by the version string, and — add-ratings-and-
 * autonomy task 5.1 (design decisions 1/5) — the workflow-level AUTONOMY
 * data: its ACTIVE test cases verbatim (JSON-safe `TestCaseRecord`s; a
 * retired case stays local history and does not ride the backup), its
 * ratings (the wire shape without the workflow id — the backup nests them
 * per workflow) and its backed-up autonomy LEVEL (absent when the device
 * never stored a level — the store default is NOT invented here). The
 * ratings/test-case/autonomy stores are passed in as plain maps so the
 * builder stays a PURE function of its inputs (unit-testable without a
 * driver). Unapproved drafts are INCLUDED — the account-level replace would
 * otherwise soft-delete them server-side.
 */
export interface BackupAutonomyData {
  /** workflowId → rating records (oldest first), as `loadRatings()` returns them. */
  ratings: Record<string, RatingRecord[]>
  /** workflowId → test-case records (active + retired), as `loadTestCases()` returns them. */
  testCases: Record<string, TestCaseRecord[]>
  /** workflowId → the STORED autonomy state; a missing entry stays absent on the wire. */
  autonomyStates: Record<string, AutonomyState>
}

export function buildBackupPayload(workflows: WorkflowStore, data: BackupAutonomyData): SyncBackupWirePayload {
  const out: BackupWorkflowWire[] = []
  for (const record of Object.values(workflows)) {
    const versions: Record<string, unknown> = {}
    // add-launch-metrics task 1.1: the per-version provenance rides the
    // item as the pinned ADDITIVE OPTIONAL map keyed by the decimal version
    // string (the `versions` shape stays UNCHANGED). Entries without
    // provenance are simply absent from the map, and the map itself is
    // OMITTED when no version carries one — never nulls.
    const provenance: Record<string, VersionProvenance> = {}
    for (const [versionKey, entry] of Object.entries(record.versions)) {
      versions[versionKey] = entry.doc
      if (entry.provenance !== undefined) provenance[versionKey] = entry.provenance
    }
    const approvals: Record<string, { approvedAt: string }> = {}
    for (const [versionKey, approval] of Object.entries(record.approvals)) {
      approvals[versionKey] = { approvedAt: approval.approvedAt }
    }
    // The ACTIVE cases ride the backup (design decision 5: the gate replays
    // active cases; retired ones are recorded history, kept device-local).
    const activeTestCases = (data.testCases[record.id] ?? []).filter((testCase) => testCase.active)
    // Ratings minus the workflowId (re-attached on restore from `clientId`).
    const ratings: BackupRatingWire[] = (data.ratings[record.id] ?? []).map((rating) => ({
      runId: rating.runId,
      version: rating.version,
      verdict: rating.verdict,
      ...(rating.note !== undefined ? { note: rating.note } : {}),
      at: rating.at,
    }))
    const storedAutonomy = data.autonomyStates[record.id]
    out.push({
      clientId: record.id,
      name: record.name,
      versions,
      activeVersion: record.activeVersion ?? null,
      approvals,
      testCases: activeTestCases,
      // Always present ([] for a workflow with no ratings — the contract's
      // legacy-safe read), so a restore never has to null-coalesce.
      ratings,
      // Absent when never stored — the store default must not be invented.
      ...(storedAutonomy !== undefined ? { autonomy: { level: storedAutonomy.level } } : {}),
      // add-launch-metrics task 1.1: absent entirely when no version of
      // this workflow carries provenance (a hand-seeded legacy store).
      ...(Object.keys(provenance).length > 0 ? { provenance } : {}),
    })
  }
  return { workflows: out }
}

/* ------------------------------------------------------------------ */
/* Outcomes                                                             */
/* ------------------------------------------------------------------ */

export type BackupSyncOutcome =
  | { outcome: 'clean' }
  | { outcome: 'unpaired' }
  | { outcome: 'synced'; pushed: number }
  | { outcome: 'unauthorized' }
  | { outcome: 'account-deleted' }
  /**
   * add-billing: the cached entitlements say the account's plan does not
   * include backup — the POST is SKIPPED LOCALLY (no round trip; the dirty
   * flag stays, so an upgrade flows on a later cycle). Never an unpair.
   */
  | { outcome: 'plan-required'; entitlement: 'backup' }
  | { outcome: 'failed'; reason: 'network' | 'server' | 'rate-limited' | 'bad-request'; message: string }

/* ------------------------------------------------------------------ */
/* The sync module                                                      */
/* ------------------------------------------------------------------ */

export interface BackupSyncDeps {
  /** Injected clock. */
  now(): Date
  alarms: AlarmsDep
  /** Injectable fetch (tests). Default: the ambient fetch (the service worker). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Test seam for the base URL; default: the settings' backendUrl ?? DEFAULT_BACKEND_URL. */
  backendUrl?: string
}

export interface BackupSync {
  /**
   * Backed-up state changed (import, version approval): mark the persisted
   * dirty flag and arm the 30 s debounce, if not pending. Fire-and-forget
   * safe; NEVER throws to the caller.
   */
  onWorkflowsChanged(): void
  /** One full push attempt. Dirty-gated unless forced (pairing's initial sync). */
  pushNow(opts?: { force?: boolean }): Promise<BackupSyncOutcome>
  /** `chrome.alarms.onAlarm` handler for both sync alarms (null for foreign names). */
  handleSyncAlarm(name: string): Promise<BackupSyncOutcome | null>
  /** Service-worker start path: re-arm the cadence, push when dirty. */
  onWorkerStart(): Promise<BackupSyncOutcome>
}

export function createBackupSync(deps: BackupSyncDeps): BackupSync {
  /** Mutation counter guarding the success-clear against in-flight races (see schedule-sync.ts). */
  let dirtyGeneration = 0

  function armNextSync(): void {
    deps.alarms.create(BACKUP_SYNC_ALARM, { when: deps.now().getTime() + BACKUP_SYNC_INTERVAL_MS })
  }

  async function armDebounceIfAbsent(): Promise<void> {
    if (deps.alarms.get !== undefined) {
      const pending = await deps.alarms.get(BACKUP_SYNC_SOON_ALARM)
      if (pending !== undefined) return
    }
    deps.alarms.create(BACKUP_SYNC_SOON_ALARM, { when: deps.now().getTime() + BACKUP_SYNC_DEBOUNCE_MS })
  }

  function onWorkflowsChanged(): void {
    dirtyGeneration += 1
    void (async () => {
      await updateSettings({ backupDirty: true })
      await armDebounceIfAbsent()
    })().catch((error: unknown) => {
      console.error('[bwa] marking the backup dirty flag failed', error)
    })
  }

  async function pushNow(opts?: { force?: boolean }): Promise<BackupSyncOutcome> {
    const settings = await loadSettings()
    if (!opts?.force && settings.backupDirty !== true) return { outcome: 'clean' }
    if (!isPairedSettings(settings)) {
      // Unpaired: nothing to authenticate with. The dirty flag stays — the
      // pair-then-sync path (force) delivers the full state.
      return { outcome: 'unpaired' }
    }
    // add-billing: a paired device whose cached entitlements say NO backup
    // skips the push LOCALLY — the round trip is never even attempted (the
    // backend would answer 402 plan-required; the device already knows the
    // answer from its last contact, including while offline). The dirty
    // flag stays, so the push happens on the first cycle after an upgrade.
    // The offline limits are exactly the cache: nothing contacts the
    // backend to ask.
    const plan = await loadPlan()
    // Only a KNOWN plan skips locally: before the first contact (no cache,
    // e.g. the force push right after pairing) the backend decides.
    if (plan.known && !plan.entitlements.backup) return { outcome: 'plan-required', entitlement: 'backup' }
    const generationAtStart = dirtyGeneration
    // The autonomy data rides the payload (add-ratings-and-autonomy task
    // 5.1): ratings, test cases and the stored levels are backed-up state,
    // loaded alongside the workflow store (one read per store).
    const [workflows, ratings, testCases, autonomyStates] = await Promise.all([
      loadWorkflows(),
      loadRatings(),
      loadTestCases(),
      loadAutonomyStates(),
    ])
    const payload = buildBackupPayload(workflows, { ratings, testCases, autonomyStates })
    const backendUrl = deps.backendUrl ?? settings.backendUrl ?? DEFAULT_BACKEND_URL
    const backend = createBackendClient({ backendUrl, fetch: deps.fetch, token: async () => settings.deviceToken ?? null })
    try {
      await backend.pushBackup(payload)
      if (dirtyGeneration === generationAtStart) {
        await updateSettings({ backupDirty: false, backupSyncError: undefined })
      }
      return { outcome: 'synced', pushed: payload.workflows.length }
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
          backupSyncError: ACCOUNT_DELETED_NOTICE,
        })
        return { outcome: 'account-deleted' }
      }
      if (isUnauthorizedError(error)) {
        // Token revoked (the plan cache dies with the pairing, add-billing;
        // a 402 plan-required NEVER lands here — the gate above answers it
        // before the call, and a 402 that slipped through is a graceful
        // backoff below).
        await clearPlanCache()
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          backupSyncError: 'Device access was revoked by the backend — pair this device again.',
        })
        return { outcome: 'unauthorized' }
      }
      if (isPlanRequiredError(error)) {
        // add-billing: a 402 plan-required is a FEATURE answer — the
        // pairing and the local stores stay untouched; this cycle backs off
        // gracefully (the honest text persists) and the next cycle retries.
        // The cache said the entitlement was on (that is why the call went
        // out): patch it so the gate skips the call until the plan changes.
        await patchPlanEntitlement('backup', false)
        await updateSettings({ backupSyncError: 'Account backup is not part of the current plan — it will sync after an upgrade.' })
        return { outcome: 'plan-required', entitlement: 'backup' }
      }
      const reason = retryableFailureReason(error)
      const message = backendErrorText(error)
      await updateSettings({ backupSyncError: message })
      return { outcome: 'failed', reason, message }
    }
  }

  return {
    onWorkflowsChanged,

    pushNow,

    async handleSyncAlarm(name: string): Promise<BackupSyncOutcome | null> {
      if (name !== BACKUP_SYNC_ALARM && name !== BACKUP_SYNC_SOON_ALARM) return null
      const outcome = await pushNow()
      armNextSync()
      return outcome
    },

    async onWorkerStart(): Promise<BackupSyncOutcome> {
      armNextSync()
      return pushNow()
    },
  }
}
