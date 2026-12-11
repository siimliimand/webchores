/**
 * The typed backend client (task 8.3, extended by task 9.13) — the
 * extension-side half of the pinned `/api/v1` contract:
 *
 * - `POST /api/v1/ingest` — body `{ entries }`; each entry mirrors the
 *   outbox union serialized (see `toIngestEntry` below for the exact field
 *   names). Replies `200 { accepted: n }`, idempotent PER ENTRY ID, so a
 *   re-delivery after a lost response is safe. `401` = the device token was
 *   revoked.
 * - `POST /api/v1/devices/pair` — NO auth; body `{ code }`; replies
 *   `200 { deviceToken, deviceId }`; `401` = invalid/expired/used code;
 *   `429` = rate limited.
 * - `POST /api/v1/sync/schedules` — body `{ schedules, withdrawn }` (the
 *   device's COMPLETE schedule state; task 9.13 sends `withdrawn: []` —
 *   absence IS the withdrawal). Replies `200 { ok: true }`.
 * - `POST /api/v1/sync/backup` — body `{ workflows }`, a full ACCOUNT-level
 *   replace. `GET /api/v1/sync/backup` returns the same shape back as the
 *   restore payload (approvals are METADATA there — restoring devices
 *   decide approval). Replies `200 { ok: true }` on POST.
 * - `POST /api/v1/sync/heartbeat` — the device contact call (design
 *   decision 1 of add-offline-aware-scheduling): body exactly
 *   `{ nextDue: [{ workflowClientId, nextDueTime }] }`, one entry ONLY for
 *   schedules the device holds an armed alarm for (plus additive
 *   `missing` and `acknowledgedFlagIds`). Replies
 *   `200 { withdrawnWorkflows: [...], pendingFlags: [...] }` (harden-run-
 *   correctness design decision 8; the pre-ownership `204` still reads as
 *   "nothing withdrawn"; a lagging backend's missing `pendingFlags` reads
 *   as []; `plan` + `entitlements` are ADDITIVE, add-billing — the device
 *   caches them for the side panel and the offline limits); any other
 *   status is an error. Heartbeats and ingest are NEVER refused for the
 *   plan (no 402 on this endpoint).
 *
 * Everything else — network error, 5xx, non-JSON body — is a RETRYABLE
 * failure: the delivery loop keeps the entries and tries again on its next
 * alarm. Errors are typed (`BackendError.kind`) so callers can distinguish
 * the honest, non-retryable 401/429 paths from the retryable ones.
 *
 * The wire status vocabulary here is the CONTRACT, not the device's: the
 * device says a trigger is `scheduled`, the contract says `schedule` — the
 * mapping lives in `toIngestEntry`. The ingest contract is LAST-WRITE-WINS
 * server-side per (device, runId): a waiting entry followed by the run's
 * terminal entry both arrive, the terminal state wins. That is why the
 * waiting entry carries no `endedAt` and the terminal one does.
 *
 * No stores imports beyond types: pure module, fake-fetch testable in
 * plain Node.
 */

import type { StepLogEntry as StoredStepLogEntry } from '@bwa/interpreter'
import type { ScheduleTrigger } from '@bwa/workflow-schema'
import { DEFAULT_BACKEND_URL } from './config'
import { isRunResultOutboxEntry, type OutboxEntry, type RunResultOutboxEntry, type VersionProvenance } from './stores'

/* ------------------------------------------------------------------ */
/* Wire types — the pinned API contract (exact field names)             */
/* ------------------------------------------------------------------ */

/** Terminal + waiting statuses over the wire; never `queued`/`running`. */
export type IngestRunStatus =
  | 'succeeded'
  | 'failed-and-notified'
  | 'expired-missed'
  | 'skipped-duplicate'
  | 'skipped-superseded'
  | 'stopped-by-user'
  | 'sign-in-requested'
  | 'ask-human'

/**
 * One per-step log entry over the WIRE — the mirror of the backend's
 * `stepLogEntrySchema` (strictObject: exact field names, no extras). Distinct
 * from the interpreter's stored `StepLogEntry` (run-state shape): the outbox
 * keeps the stored shape, and `toRunResultWireEntry` maps it field by field
 * (`endedAt`→`finishedAt`, `checkResults[].check`→`checks[].name`). NEVER page
 * content (task 8.1, pinned by tests on both sides).
 */
export interface StepLogEntry {
  stepId: string
  /** The executing step's type (navigate/type/click/…); 'unknown' from pre-type builds. */
  type: string
  status: string
  startedAt: string
  /** null while the step is still running (waiting entries carry the partial log). */
  finishedAt: string | null
  locatorMatched: string | null
  /**
   * add-repair-flow (task 1.1): the matched element's computed role and
   * accessible name — semantic identity only, never page content; nullable
   * like `locatorMatched` and always materialised by `toWireLogEntry`
   * (null when the adapter reported none). OPTIONAL in the type so payloads
   * predating the fields stay valid (the backend schema is `.optional()`
   * too).
   */
  matchedRole?: string | null
  matchedName?: string | null
  checks: Array<{ name: string; passed: boolean; expected?: string }>
  /** Doc-derived warnings (fallback locators, retries) — present only when non-empty. */
  warnings?: string[]
  /** Accepted by the contract but never set by the device today (failures are run-level). */
  error?: string
  /**
   * The free-string step outcome the backend accepts (add-readiness-check:
   * 'nothing-found'; add-repair-flow task 1.2: 'page-changed' on a step
   * whose failure waits for repair). Omitted on every other entry.
   */
  outcome?: string
  /**
   * add-soak-evidence-report (task 1.1): the capture method that produced a
   * download step's file ('fetch' | 'blob-catch' | 'watch'). Present only on
   * a successful download entry; the backend stores it on the step log row.
   */
  captureMethod?: string
}

/** One run result as the ingest endpoint receives it. */
export interface RunResultWireEntry {
  id: string
  /** Optional: an absent `kind` reads as `run-result` (legacy-safe). */
  kind?: 'run-result'
  runId: string
  /** The workflow's CLIENT-side id (the device's workflow store key). */
  workflowClientId: string
  /** The human name the default run notice quotes (task 8.4). */
  workflowName: string
  status: IngestRunStatus
  /** When the run started executing (first step's start; pre-start failures use the recording moment). */
  startedAt: string
  /** null while the run is only WAITING (last-write-wins: the terminal entry follows). */
  finishedAt: string | null
  /** The scheduled occurrence's due time; null for on-demand runs. */
  scheduledDueTime: string | null
  /** Contract vocabulary: the device's `scheduled` maps to `schedule`. */
  triggerKind: 'schedule' | 'on-demand'
  /** Terminal entries carry true — the backend emails the default notice from it (task 8.4). */
  noticeWanted: boolean
  /** The per-step log, mapped to the wire shape. NEVER page content (task 8.1, pinned by tests). */
  log: StepLogEntry[]
  /**
   * Present ONLY when `status === 'skipped-superseded'` (pinned contract,
   * add-offline-aware-scheduling): the occurrence that superseded this one —
   * its identity (`"${workflowClientId}@${dueTimeIso}"`) and due instant,
   * so the backend can name the run that actually happened.
   */
  supersededBy?: { id: string; dueTimeIso: string }
  /**
   * Watch-result fields (add-watch-workflows, additive): the new-item count
   * (a baseline check sends 0), the baseline marker (present ONLY on a
   * baseline check — "Baseline saved: N items") and the changed lines (ONLY
   * when the workflow declares includeChanges; device-capped at 50 lines /
   * 10 KB UTF-8 — the backend 400s on overflow). The backend stores the
   * fields transiently (run_change_lines, deleted after send, 72 h expiry)
   * and never copies the lines into runs or step_logs.
   */
  changeCount?: number
  baselineSavedCount?: number
  changeLines?: string[]
  /**
   * add-soak-evidence-report (task 1.1): the waiting page's origin — scheme +
   * host only. Present ONLY on a waiting entry (`sign-in-requested` /
   * `ask-human`); the backend rejects it on any other status and stores it
   * as the run wait's site.
   */
  waitingOrigin?: string
}

/** One "these sites need you to sign in" email request (the sign-in flow's entry). */
export interface SignInEmailWireEntry {
  id: string
  kind: 'sign-in-email'
  payload: {
    sites: string[]
    reason: 'run' | 'early-check'
    raisedAt: string
    extId?: string
  }
}

export type IngestEntry = RunResultWireEntry | SignInEmailWireEntry

/** The entitlement field names, as one runtime list (the strict shape check). */
const PLAN_ENTITLEMENT_KEYS: readonly (keyof PlanEntitlements)[] = [
  'emailNotices',
  'backup',
  'attachments',
  'watchEmails',
  'hostedAi',
]

/* ------------------------------------------------------------------ */
/* Wire types — sync + backup (task 9.13; the pinned contract rows 6–8)  */
/* ------------------------------------------------------------------ */

/**
 * One schedule registration as `POST /api/v1/sync/schedules` receives it.
 * The backend re-validates `trigger` with the SHARED `scheduleTriggerSchema`
 * (a drift is a 400) and stores it verbatim; the device is the source of
 * truth, so the payload is the device's COMPLETE schedule state and
 * `withdrawn` stays empty — absence from the payload IS the withdrawal.
 */
export interface ScheduleRegistrationWire {
  workflowClientId: string
  workflowName: string
  /** The workflow-schema trigger JSON, sent verbatim from the stored document. */
  trigger: ScheduleTrigger
  workflowVersion: number
}

export interface SyncSchedulesWirePayload {
  schedules: ScheduleRegistrationWire[]
  withdrawn: string[]
}

/**
 * One workflow as `POST /api/v1/sync/backup` receives it and `GET` returns
 * it (the same shape both ways, so a restore response could be POSTed back
 * unchanged). Versions are keyed by the decimal version STRING (JSON record
 * keys). `approvals` are METADATA only: GET aggregates them across the
 * account's devices, and a restoring device must NOT apply them — restored
 * versions arrive unapproved by spec.
 *
 * add-ratings-and-autonomy (task 5.1, additive): `autonomy` carries the
 * workflow's backed-up autonomy LEVEL (device state riding the backup,
 * design decision 1 — absent when the device never stored a level, so a
 * legacy restore falls back to the store default) and `ratings` the user's
 * per-run verdicts ([] for legacy payloads). `testCases` now carries the
 * workflow's ACTIVE case records verbatim (JSON-safe), not the v1 `[]`.
 */
export interface BackupWorkflowWire {
  clientId: string
  name: string
  /** version (as decimal string) → workflow document, verbatim. */
  versions: Record<string, unknown>
  activeVersion: number | null
  approvals: Record<string, { approvedAt: string }>
  testCases: unknown[]
  /** The backed-up autonomy level; absent when never stored (legacy-safe). */
  autonomy?: BackupAutonomyWire
  /** The workflow's ratings, oldest first; [] for legacy payloads. */
  ratings?: BackupRatingWire[]
  /**
   * Per-version provenance keyed by the DECIMAL VERSION STRING
   * (add-launch-metrics task 1.1 — the pinned wire contract): an ADDITIVE
   * OPTIONAL sibling of `versions` (that shape stays UNCHANGED), riding BOTH
   * ways — the push payload and the restore response. Values are
   * `{ source, route?, autoApplied? }` in camelCase. Versions absent from
   * the map are unknown/legacy; the device OMITS the map (or an entry)
   * rather than sending nulls. On restore, a version with no map entry
   * becomes source `restore` on the restoring device.
   */
  provenance?: Record<string, VersionProvenance>
}

/** The backed-up autonomy level (`add-ratings-and-autonomy`, design decision 1). */
export interface BackupAutonomyWire {
  level: 0 | 2 | 3
}

/**
 * One rating as the backup carries it (task 5.1). The workflow id is NOT on
 * the wire — the backup nests ratings inside their workflow — and the
 * restoring side re-attaches it from `clientId`.
 */
export interface BackupRatingWire {
  runId: string
  /** The workflow version the run executed (the history view groups by it). */
  version: number
  verdict: 'good' | 'needs-fix' | 'wrong'
  note?: string
  /** When the rating was given (ISO). */
  at: string
}

export interface SyncBackupWirePayload {
  workflows: BackupWorkflowWire[]
}

/**
 * One entry of the contact responses' `withdrawnWorkflows` list (pinned
 * wire shape, harden-run-correctness design decision 8 \u2014 mirrored from the
 * backend's `WithdrawnWorkflowRef`). The former owner disables its local
 * schedules for these and shows a notice; the list re-delivers on every
 * contact until its next schedules sync no longer carries the workflow
 * (that is the ack).
 */
export interface WithdrawnWorkflowRef {
  clientId: string
  name: string
  withdrawnAtIso: string
}

/**
 * One entry of the backup GET's `scheduleOwnerByWorkflow` map (pinned wire
 * shape, harden-run-correctness design decision 8 \u2014 mirrored from the
 * backend's `ScheduleOwnerRef`): the owning device of a workflow's LIVE
 * schedule registration, keyed by the workflow's device-local clientId.
 * Present only while some device owns the schedule.
 */
export interface ScheduleOwnerRef {
  deviceId: string
  deviceName: string
}

/**
 * The `GET /api/v1/sync/backup` restore payload (same shape as the POST
 * body) plus the read-only sibling map naming each scheduled workflow's
 * owning device (harden-run-correctness design decision 8 \u2014 the approval
 * screen's "This workflow is scheduled on <device>; approving moves it
 * here"). OPTIONAL (additive-field convention): payloads predating the
 * ownership wave omit the map \u2014 readers null-coalesce.
 */
export interface BackupRestorePayload extends SyncBackupWirePayload {
  scheduleOwnerByWorkflow?: Record<string, ScheduleOwnerRef>
}

/**
 * The approval screen's owner answer (task 5.2, design decision 8), read
 * from the backup GET's `scheduleOwnerByWorkflow` sibling map. No map entry
 * (or no map at all — payloads predating the ownership wave) → `ownedHere`
 * (the screen stays silent); otherwise the entry's device decides. An empty
 * `deviceName` stays omitted — the screen can only name a device it can
 * actually name.
 */
export function resolveScheduleOwner(
  map: Record<string, ScheduleOwnerRef> | undefined,
  workflowId: string,
  thisDeviceId: string | undefined,
): { ownedHere: boolean; deviceName?: string } {
  const owner = map?.[workflowId]
  if (owner === undefined || owner.deviceId === thisDeviceId) return { ownedHere: true }
  return {
    ownedHere: false,
    ...(owner.deviceName !== '' ? { deviceName: owner.deviceName } : {}),
  }
}

/**
 * One schedule's next due instant, as the device heartbeat (design decision
 * 1 of add-offline-aware-scheduling) reports it. Since
 * fix-offline-and-recorder-review the time is the pending alarm's
 * `scheduledTime` — the alarm Chrome ACTUALLY holds, not a recomputation
 * from the schedule store, which would paper over a deleted alarm.
 */
export interface HeartbeatNextDueEntry {
  workflowClientId: string
  /** The pending alarm's next fire instant, ISO UTC. */
  nextDueTime: string
}

/**
 * One unacknowledged run flag in the heartbeat reply (add-ratings-and-autonomy
 * task 5.4, design decision 7 — mirrored from the backend's pending-flags
 * rows). `runId` is the DEVICE's client run id (matches run history);
 * `id` is a uuid ack handle the device echoes in the NEXT beat's
 * `acknowledgedFlagIds`. Oldest first; the backend re-lists a flag until it
 * is acknowledged.
 */
export interface PendingRunFlagWire {
  id: string
  workflowClientId: string
  runId: string
  reason: string | null
}

/**
 * One pending connector draft as `GET /api/v1/connector/drafts` returns it
 * (add-chat-connector, pinned wire contract row 2): a workflow document the
 * user's connected chat app submitted for one of THIS account's shared
 * recordings. `document` arrives untrusted — the device re-validates it
 * with the real `validateWorkflow` before any import (design decision 5).
 * The list is UNACKNOWLEDGED drafts only; `POST /api/v1/connector/drafts/ack`
 * removes them server-side.
 */
export interface ConnectorDraftWire {
  /** The ack handle the device echoes in the ack call (contract 3). */
  id: string
  /** The shared recording the chat drafted from (server-side linkage). */
  recordingId: string
  /** The workflow's CLIENT-side id the draft belongs to (may be a NEW lineage). */
  workflowClientId: string
  /** The submitted workflow document — untrusted until device validation. */
  document: unknown
  /** When the chat submitted it (ISO). */
  createdAt: string
}

/** The `POST /api/v1/sync/heartbeat` body — `{ nextDue: [...], missing: [...] }`. */
export interface HeartbeatWirePayload {
  nextDue: HeartbeatNextDueEntry[]
  /**
   * The clientIds of schedules that SHOULD hold an alarm (locally approved,
   * trigger declared, not paused) but where `AlarmsDep.get` found none — the
   * device-lost-its-alarm signal, named explicitly instead of left to
   * absence-inference. The backend alerts each entry
   * (`missing-schedule-alarm`) and the device re-arms them right after this
   * contact, so `missing` is observed first, then healed.
   */
  missing: string[]
  /**
   * ADDITIVE (add-ratings-and-autonomy task 5.4, design decision 7): uuids
   * of `pendingFlags` the device APPLIED on an earlier beat — the ack.
   * Device-scoped; unknown ids are silently ignored server-side. Capped at
   * 100 per request; absent/empty when there is nothing to acknowledge
   * (legacy-safe omission).
   */
  acknowledgedFlagIds?: string[]
}

/* ------------------------------------------------------------------ */
/* Stored → wire mapping                                                */
/* ------------------------------------------------------------------ */

/** Runs before the entry-schema extension read JSON without the new fields; each read falls back honestly. */
function legacyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

function legacyLog(value: unknown): StoredStepLogEntry[] {
  return Array.isArray(value) ? (value as StoredStepLogEntry[]) : []
}

/**
 * One STORED (interpreter run-state) log entry → the wire shape, field by
 * field: `endedAt`→`finishedAt` (null when a legacy entry lacks it),
 * `checkResults[].check`→`checks[].name` (`expected` carried only when
 * present), `locatorMatched` materialised to null, warnings passed through
 * only when non-empty. Entries stored by pre-`type` builds read as
 * `type: 'unknown'` (the wire requires a non-empty type; the machine has
 * recorded the real type since the drift fix).
 */
function toWireLogEntry(step: StoredStepLogEntry): StepLogEntry {
  return {
    stepId: step.stepId,
    type: legacyString(step.type, 'unknown'),
    status: step.status,
    startedAt: step.startedAt,
    finishedAt: step.endedAt ?? null,
    locatorMatched: step.locatorMatched ?? null,
    // add-repair-flow (task 1.1): the matched element's semantic identity
    // (nullable, materialised like locatorMatched) — never page content.
    matchedRole: step.matchedRole ?? null,
    matchedName: step.matchedName ?? null,
    checks: (step.checkResults ?? []).map((c) => ({
      name: c.check,
      passed: c.passed,
      ...(c.expected !== undefined ? { expected: c.expected } : {}),
    })),
    ...(step.warnings !== undefined && step.warnings.length > 0 ? { warnings: step.warnings } : {}),
    // add-repair-flow (task 1.2): the free-string outcome ('nothing-found'
    // / 'page-changed') rides when the entry carries one.
    ...(step.outcome !== undefined ? { outcome: step.outcome } : {}),
    // add-soak-evidence-report (task 1.1): the download's structured capture
    // method rides when the entry carries one (download steps only).
    ...(step.captureMethod !== undefined ? { captureMethod: step.captureMethod } : {}),
  }
}

/**
 * One stored run-result entry → the wire shape. Returns null for entries
 * carrying an INTERNAL status (`queued`/`running`) — the device never
 * records those into the outbox, so hitting this is a bug: the delivery
 * loop logs loudly and drops the entry rather than fail-flushing forever.
 *
 * Legacy entries (written before the task-8.2 fields existed, never
 * delivered since nothing sent them) get honest defaults: the name falls
 * back to the client id, `startedAt` to the queue moment, `log` to empty —
 * the backend holds the terminal state either way.
 */
export function toRunResultWireEntry(entry: RunResultOutboxEntry): RunResultWireEntry | null {
  const status = entry.summary.status
  if (status === 'queued' || status === 'running') return null
  return {
    id: entry.id,
    runId: entry.runId,
    workflowClientId: entry.workflowId,
    workflowName: legacyString(entry.workflowName, entry.workflowId),
    status,
    startedAt: legacyString(entry.startedAt, entry.queuedAt),
    // A legacy terminal entry carried its end in summary.endedAt; waiting
    // legacy entries had none → null.
    finishedAt: typeof entry.finishedAt === 'string' ? entry.finishedAt : (entry.summary.endedAt ?? null),
    // Legacy entries carried no due time; the occurrence id alone cannot
    // reconstruct one, so null is the honest fallback.
    scheduledDueTime: typeof entry.scheduledDueTime === 'string' ? entry.scheduledDueTime : null,
    triggerKind: entry.triggerKind === 'scheduled' ? 'schedule' : 'on-demand',
    noticeWanted: entry.noticeWanted !== false, // default true (task 8.4)
    log: legacyLog(entry.log).map(toWireLogEntry),
    // Pinned ingest contract (add-offline-aware-scheduling task 2.1):
    // present ONLY on 'skipped-superseded' — the occurrence that superseded
    // this one, verbatim from the stored entry.
    ...(status === 'skipped-superseded' && entry.supersededBy !== undefined
      ? { supersededBy: { id: entry.supersededBy.id, dueTimeIso: entry.supersededBy.dueTimeIso } }
      : {}),
    // Watch-result fields (add-watch-workflows task 3.2): verbatim when the
    // stored entry carries them — absent on every Fetch result and on a
    // Watch run whose compare never passed (e.g. a broken page).
    ...(entry.changeCount !== undefined ? { changeCount: entry.changeCount } : {}),
    ...(entry.baselineSavedCount !== undefined ? { baselineSavedCount: entry.baselineSavedCount } : {}),
    ...(entry.changeLines !== undefined ? { changeLines: entry.changeLines } : {}),
    // add-soak-evidence-report (task 1.1): the waiting page's origin
    // (scheme + host only), verbatim from the stored entry — present only on
    // waiting entries, which is how the stored shape produces it.
    ...(entry.waitingOrigin !== undefined ? { waitingOrigin: entry.waitingOrigin } : {}),
  }
}

/** One stored outbox entry (either kind) → the wire shape; null for undeliverable run-results. */
export function toIngestEntry(entry: OutboxEntry): IngestEntry | null {
  if (isRunResultOutboxEntry(entry)) return toRunResultWireEntry(entry)
  // add-email-file-attachments (task 3.2): attachment uploads are NOT ingest
  // entries — the delivery loop handles them through the dedicated
  // /runs/attachments endpoint, never through this mapping (which would
  // otherwise drop them as undeliverable). Returning null is honest: ingest
  // must never see them.
  if (entry.kind === 'attachment-upload') return null
  return { id: entry.id, kind: 'sign-in-email', payload: entry.payload }
}

/* ------------------------------------------------------------------ */
/* Errors                                                               */
/* ------------------------------------------------------------------ */

export type BackendErrorKind =
  /** fetch rejected (DNS, offline, refused) — retry later. */
  | 'network'
  /** 401: revoked token (ingest) or invalid/expired/used code (pair). */
  | 'unauthorized'
  /** 410: the account this device token belonged to was DELETED (add-account-data-rights) — pairing is over for good. */
  | 'account-deleted'
  /**
   * 402: the account's plan does not include this SERVER feature
   * (add-billing, design decision 4 — "402 is a feature answer, not an auth
   * failure"). Carries the missing entitlement's name. NEVER an unpair
   * trigger: the pairing, the local stores and the local runs are all
   * untouched; the device answers with the upgrade link at the choice point
   * (and — for Watch change lines — re-delivers the run result WITHOUT the
   * lines, because ingest itself is never gated).
   */
  | 'plan-required'
  /** 429: rate limited — retry with patience. */
  | 'rate-limited'
  /** 5xx — retry later. */
  | 'server'
  /** 413: the attachment is over the backend's 10 MB cap (add-email-file-attachments) — permanent for that upload. */
  | 'too-large'
  /** Other 4xx — our request was malformed; retrying unchanged is futile, but entries stay queued. */
  | 'bad-request'

/** The plan names the contact replies carry (add-billing; `pilot` = full features). */
export type PlanName = 'free' | 'solo' | 'pilot'

/**
 * The server-feature flags a contact reply carries (add-billing). All
 * booleans ON PURPOSE: an unknown/absent flag must never silently read as
 * "allowed" on a gated call — the device renders prompts from EXACTLY these
 * five fields (a lagging backend's omission stays undefined, never true).
 */
export interface PlanEntitlements {
  emailNotices: boolean
  backup: boolean
  attachments: boolean
  watchEmails: boolean
  hostedAi: boolean
}

/** The entitlement names a `402 plan-required` answer can carry. */
export type PlanEntitlementName = keyof PlanEntitlements

/**
 * The pinned one-time panel notice for `410 account-deleted`
 * (add-account-data-rights) — the exact wording is part of the change's
 * contract, shared by the backend error text, the sync loops' settings
 * writes and the panel's reducer.
 */
export const ACCOUNT_DELETED_NOTICE = 'Your account was deleted. This computer keeps running your workflows locally.'

/** Typed failure of one backend call; `status` is null for network errors. */
export class BackendError extends Error {
  readonly kind: BackendErrorKind
  readonly status: number | null
  /**
   * ONLY on the `plan-required` kind (add-billing): the missing
   * entitlement's name exactly as the 402 body carried it (`'backup'`,
   * `'attachments'`, `'watchEmails'`); undefined when the body omitted it —
   * callers must treat undefined as "unknown feature", never as a match.
   */
  readonly entitlement?: string

  constructor(kind: BackendErrorKind, status: number | null, message: string, entitlement?: string) {
    super(message)
    this.name = 'BackendError'
    this.kind = kind
    this.status = status
    this.entitlement = entitlement
  }
}

export function isUnauthorizedError(error: unknown): error is BackendError {
  return error instanceof BackendError && error.kind === 'unauthorized'
}

/** The device token belonged to a deleted account (`410 account-deleted`): the pairing is over for good. */
export function isAccountDeletedError(error: unknown): error is BackendError {
  return error instanceof BackendError && error.kind === 'account-deleted'
}

/**
 * A `402 plan-required` answer (add-billing, design decision 4): a FEATURE
 * answer, never an auth failure — isPlanRequiredError is deliberately NOT
 * consulted by any unpair path (those check isUnauthorizedError /
 * isAccountDeletedError, i.e. 401/410 only). With `entitlement` given, it
 * matches only THAT feature's answer; without, any plan-required answer.
 */
export function isPlanRequiredError(error: unknown, entitlement?: string): error is BackendError {
  if (!(error instanceof BackendError) || error.kind !== 'plan-required') return false
  return entitlement === undefined || error.entitlement === entitlement
}

/**
 * The retryable-failure classification shared by the sync loops' outcome
 * unions (network/server/rate-limited/bad-request retry; everything else is
 * handled upstream). A `plan-required` kind reads as `network` HERE ONLY in
 * the sense of "keep the entries, retry on the cadence" — the loops that can
 * actually receive a 402 (backup push, attachment upload, ingest's
 * change-line re-delivery) intercept isPlanRequiredError BEFORE this helper.
 */
export function retryableFailureReason(error: unknown): 'network' | 'server' | 'rate-limited' | 'bad-request' {
  return error instanceof BackendError &&
    (error.kind === 'network' || error.kind === 'server' || error.kind === 'rate-limited' || error.kind === 'bad-request')
    ? error.kind
    : 'network'
}

export function isRateLimitedError(error: unknown): error is BackendError {
  return error instanceof BackendError && error.kind === 'rate-limited'
}

/** Honest, user-facing text for a pairing/flush failure (the panel renders it inline). */
export function backendErrorText(error: unknown): string {
  if (error instanceof BackendError) {
    switch (error.kind) {
      case 'unauthorized':
        return 'The backend rejected the request (401): for a pairing code that means it is invalid, expired, or already used; for a device token it means access was revoked.'
      case 'account-deleted':
        return ACCOUNT_DELETED_NOTICE
      case 'plan-required':
        return 'This feature is not part of the current plan. The pairing and everything stored on this computer are untouched.'
      case 'rate-limited':
        return 'Too many requests — the backend is rate-limiting (429). Wait a minute and try again.'
      case 'server':
        return 'The backend could not process the request (server error). It will retry automatically.'
      case 'too-large':
        return 'The file is larger than the 10 MB attachment cap, so it was not uploaded — it stays in your Downloads folder.'
      case 'bad-request':
        return 'The backend rejected the request as malformed. Check the input (a pairing code looks like XXXX-XXXX) and try again.'
      case 'network':
        return 'The backend could not be reached. Entries stay queued and delivery retries automatically.'
    }
  }
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------ */
/* Client                                                               */
/* ------------------------------------------------------------------ */

/** Injectable for tests; the service worker passes nothing (ambient fetch). */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface BackendClientDeps {
  /** Base URL; defaults to `DEFAULT_BACKEND_URL` (settings override per device). */
  backendUrl?: string
  /** The device token provider — ingest authenticates with it, pair does not. */
  token?: () => Promise<string | null>
  fetch?: FetchLike
}

export interface BackendClient {
  /** `POST /api/v1/ingest`. Throws WITHOUT calling when no token is available. */
  ingest(entries: IngestEntry[]): Promise<{ accepted: number }>
  /** `POST /api/v1/devices/pair` (no auth). */
  pair(code: string): Promise<{ deviceToken: string; deviceId: string }>
  /** `POST /api/v1/sync/schedules` — full-state registration replace per device. Bearer deviceToken. Replies `200 { ok, withdrawnWorkflows }`. */
  registerSchedules(
    payload: SyncSchedulesWirePayload,
  ): Promise<{ ok: boolean; withdrawnWorkflows: WithdrawnWorkflowRef[] }>
  /** `POST /api/v1/sync/backup` — full-state ACCOUNT-level backup replace. Bearer deviceToken. */
  pushBackup(payload: SyncBackupWirePayload): Promise<{ ok: boolean }>
  /** `GET /api/v1/sync/backup` — the restore payload. Bearer deviceToken. */
  fetchBackup(): Promise<BackupRestorePayload>
  /**
   * `POST /api/v1/sync/heartbeat` — the periodic device contact (design
   * decision 1 of add-offline-aware-scheduling). Bearer deviceToken.
   * Replies `200 { withdrawnWorkflows: [...], pendingFlags: [...] }`
   * (harden-run-correctness design decision 8 — was `204` empty before the
   * ownership wave; a bare `204` still reads as "nothing withdrawn" for a
   * lagging backend; `pendingFlags` is ADDITIVE (add-ratings-and-autonomy
   * task 5.4) and reads as [] when a lagging backend omits it; `plan` +
   * `entitlements` are ADDITIVE (add-billing — the device learns its plan at
   * each contact) and read as undefined when omitted). Anything else throws
   * `BackendError` — and a heartbeat is NEVER refused for the plan (no 402
   * can arrive here).
   */
  heartbeat(payload: HeartbeatWirePayload): Promise<{
    ok: boolean
    withdrawnWorkflows: WithdrawnWorkflowRef[]
    pendingFlags: PendingRunFlagWire[]
    /**
     * ADDITIVE (add-billing): the account's plan and server-feature flags —
     * present when this reply carried them, undefined when a lagging backend
     * omitted them (the device then KEEPS its cached values; it never
     * invents defaults from an omission). Heartbeats are never refused for
     * the plan, so no 402 handling here.
     */
    plan?: PlanName
    entitlements?: PlanEntitlements
    /**
     * ADDITIVE (add-hosted-ai-drafting task 3.1): whether the HOSTED drafting
     * route is switched on server-side (AI_VENDOR set). False hides the
     * route picker entry; undefined (a lagging backend) keeps the cached
     * value as is. The relay's `503 hosted-ai-off` stays the backstop.
     */
    hostedAiAvailable?: boolean
    /**
     * ADDITIVE (add-chat-connector contract 5): how many UNACKNOWLEDGED
     * connector drafts wait for this account. `> 0` sends the device into
     * the pull-and-acknowledge step (host/connector-pull.ts) right after
     * the contact; a lagging backend's omission reads as undefined → no
     * pull (the count re-announces on the next contact anyway).
     */
    pendingDrafts?: number
    /**
     * ADDITIVE (add-guided-builder task 4.4): the account's hosted-AI
     * trial snapshot for the builder's route picker. Accepted only in the
     * exact shape; a lagging backend's omission reads as undefined → the
     * device keeps its cached snapshot as is.
     */
    trial?: { state: 'unused' | 'in-progress' | 'used'; costUsd: number }
  }>
  /**
   * `POST /api/v1/connector/recordings` (add-chat-connector contract 1) —
   * share one masked recording with the account so the connected chat app
   * can draft from it. Bearer deviceToken; body exactly
   * `{ workflowClientId, name, text }` where `text` is the route-D payload
   * EXACTLY as previewed (privacy-compliance spec: the stored recording is
   * byte-identical to the previewed text). Replies `201
   * { recordingId, createdAt }`. Sharing twice for the same workflow is
   * allowed and idempotent from the user's view (the server replaces).
   */
  shareRecording(params: { workflowClientId: string; name: string; text: string }): Promise<{ recordingId: string; createdAt: string }>
  /**
   * `GET /api/v1/connector/drafts` (contract 2) — the account's
   * UNACKNOWLEDGED connector drafts. Bearer deviceToken; replies
   * `200 { drafts: [...] }`.
   */
  listConnectorDrafts(): Promise<{ drafts: ConnectorDraftWire[] }>
  /**
   * `POST /api/v1/connector/drafts/ack` (contract 3) — acknowledge pulled
   * drafts; the server deletes them (and tombstones the recording with a
   * 1 h grace on the first ack). Bearer deviceToken; body `{ ids }`;
   * replies `200 { ok: true }`.
   */
  ackConnectorDrafts(ids: string[]): Promise<{ ok: boolean }>
  /**
   * `DELETE /api/v1/connector/recordings/:id` (contract 4) — delete one
   * shared recording (the user deleted the workflow that owned it, or the
   * recording is no longer wanted). Bearer deviceToken; replies
   * `200 { ok: true }`.
   */
  deleteSharedRecording(recordingId: string): Promise<{ ok: boolean }>
  /**
   * `POST /api/v1/runs/attachments` (add-email-file-attachments task 3.2) —
   * one run's captured file for the notice email. Bearer deviceToken; body
   * exactly `{ runId, stepId, filename, mime, bytesBase64 }` (runId is the
   * CLIENT run id). Replies `200 { accepted: true }` — idempotent per
   * (run, step), so a retry after a lost response is safe. `413
   * { error: 'attachment-too-large' }` maps to the typed `too-large` kind
   * (the extension pre-caps at 10 MB, so this is a second guard);
   * `404 { error: 'run-not-found' }` and `400` map to `bad-request`;
   * `401` to `unauthorized` (the flush loop's existing unpair path).
   */
  uploadAttachment(params: { runId: string; stepId: string; filename: string; mime: string; bytesBase64: string }): Promise<{ accepted: boolean }>
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown
  } catch {
    return undefined
  }
}

function errorForStatus(status: number, body: unknown): BackendError {
  const kind: BackendErrorKind =
    status === 401
      ? 'unauthorized'
      : status === 410
        ? 'account-deleted'
        : status === 402
          ? 'plan-required'
          : status === 413
            ? 'too-large'
            : status === 429
              ? 'rate-limited'
              : status >= 500
                ? 'server'
                : 'bad-request'
  // The plan-required body names the missing entitlement (`{ error:
  // 'plan-required', entitlement: 'backup' }`, add-billing) — carried on the
  // error ONLY when it is a non-empty string; a wrong-shaped body stays an
  // honest "unknown feature" (entitlement undefined), never a guessed name.
  const entitlement =
    kind === 'plan-required' &&
    body !== undefined &&
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { entitlement?: unknown }).entitlement === 'string' &&
    (body as { entitlement: string }).entitlement !== ''
      ? (body as { entitlement: string }).entitlement
      : undefined
  const detail =
    body !== undefined && typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
      ? `: ${(body as { error: string }).error}`
      : ''
  return new BackendError(kind, status, `Backend responded ${status}${detail}`, entitlement)
}

export function createBackendClient(deps: BackendClientDeps): BackendClient {
  const base = deps.backendUrl ?? DEFAULT_BACKEND_URL
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init))

  async function request(path: string, init: RequestInit): Promise<unknown> {
    let response: Response
    try {
      response = await doFetch(joinUrl(base, path), init)
    } catch (error) {
      throw new BackendError(
        'network',
        null,
        `The backend could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const body = await readBody(response)
    if (!response.ok) throw errorForStatus(response.status, body)
    return body
  }

  async function requireToken(): Promise<string> {
    const token = deps.token ? await deps.token() : null
    if (token === null || token === '') {
      // The sync loops skip their calls while unpaired; this guard keeps a
      // mis-wired caller from ever sending unauthenticated traffic.
      throw new BackendError('unauthorized', null, 'No device token is stored — pair the device first.')
    }
    return token
  }

  return {
    async ingest(entries: IngestEntry[]): Promise<{ accepted: number }> {
      const token = await requireToken()
      const body = await request('/api/v1/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ entries }),
      })
      const accepted = typeof body === 'object' && body !== null ? (body as { accepted?: unknown }).accepted : undefined
      if (typeof accepted !== 'number') {
        throw new BackendError('server', 200, 'The ingest reply did not carry an `accepted` count.')
      }
      return { accepted }
    },

    async pair(code: string): Promise<{ deviceToken: string; deviceId: string }> {
      const body = await request('/api/v1/devices/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      })
      const tokens = typeof body === 'object' && body !== null ? (body as { deviceToken?: unknown; deviceId?: unknown }) : undefined
      if (tokens === undefined || typeof tokens.deviceToken !== 'string' || typeof tokens.deviceId !== 'string') {
        throw new BackendError('server', 200, 'The pairing reply did not carry `deviceToken` and `deviceId`.')
      }
      return { deviceToken: tokens.deviceToken, deviceId: tokens.deviceId }
    },

    async registerSchedules(
      payload: SyncSchedulesWirePayload,
    ): Promise<{ ok: boolean; withdrawnWorkflows: WithdrawnWorkflowRef[] }> {
      const token = await requireToken()
      const body = await request('/api/v1/sync/schedules', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      })
      const ok = typeof body === 'object' && body !== null ? (body as { ok?: unknown }).ok : undefined
      if (ok !== true) {
        throw new BackendError('server', 200, 'The schedules reply did not acknowledge with `ok: true`.')
      }
      // The withdrawn list (harden-run-correctness design decision 8):
      // non-empty exactly when this payload still named a schedule another
      // device owns (those entries were dropped as stale). Absent → empty.
      const withdrawn =
        typeof body === 'object' && body !== null
          ? (body as { withdrawnWorkflows?: unknown }).withdrawnWorkflows
          : undefined
      return {
        ok: true,
        withdrawnWorkflows: Array.isArray(withdrawn) ? (withdrawn as WithdrawnWorkflowRef[]) : [],
      }
    },

    async pushBackup(payload: SyncBackupWirePayload): Promise<{ ok: boolean }> {
      const token = await requireToken()
      const body = await request('/api/v1/sync/backup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      })
      const ok = typeof body === 'object' && body !== null ? (body as { ok?: unknown }).ok : undefined
      if (ok !== true) {
        throw new BackendError('server', 200, 'The backup reply did not acknowledge with `ok: true`.')
      }
      return { ok: true }
    },

    async fetchBackup(): Promise<BackupRestorePayload> {
      const token = await requireToken()
      const body = await request('/api/v1/sync/backup', {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      })
      const workflows = typeof body === 'object' && body !== null ? (body as { workflows?: unknown }).workflows : undefined
      if (!Array.isArray(workflows)) {
        throw new BackendError('server', 200, 'The backup reply did not carry a `workflows` array.')
      }
      // The read-only owner map (design decision 8): per scheduled workflow,
      // the device that owns its schedule. Absent (legacy backend) → absent.
      const owners =
        typeof body === 'object' && body !== null ? (body as { scheduleOwnerByWorkflow?: unknown }).scheduleOwnerByWorkflow : undefined
      return {
        workflows: workflows as BackupWorkflowWire[],
        ...(owners !== undefined && typeof owners === 'object' && owners !== null
          ? { scheduleOwnerByWorkflow: owners as Record<string, ScheduleOwnerRef> }
          : {}),
      }
    },

    async heartbeat(payload: HeartbeatWirePayload): Promise<{
      ok: boolean
      withdrawnWorkflows: WithdrawnWorkflowRef[]
      pendingFlags: PendingRunFlagWire[]
      plan?: PlanName
      entitlements?: PlanEntitlements
      /** ADDITIVE (add-hosted-ai-drafting task 3.1): the route-on flag, when this reply carried it. */
      hostedAiAvailable?: boolean
      /**
       * ADDITIVE (add-guided-builder task 4.4): the account's hosted-AI
       * trial snapshot for the builder's route picker, when this reply
       * carried it. Accepted only in the exact shape — a lagging backend's
       * omission (or a wrong shape) stays undefined, so the device keeps
       * its previous cache instead of guessing.
       */
      trial?: { state: 'unused' | 'in-progress' | 'used'; costUsd: number }
    }> {
      const token = await requireToken()
      // The pinned heartbeat contract (harden-run-correctness design
      // decision 8) is `200 { withdrawnWorkflows: [...] }`; a bare `204`
      // (the pre-ownership reply) reads as "nothing withdrawn". Anything
      // else is the typed error. `pendingFlags` (add-ratings-and-autonomy
      // task 5.4) and `plan` + `entitlements` (add-billing) are additive:
      // a lagging backend's omission reads as [] / undefined.
      let response: Response
      try {
        response = await doFetch(joinUrl(base, '/api/v1/sync/heartbeat'), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify(payload),
        })
      } catch (error) {
        throw new BackendError(
          'network',
          null,
          `The backend could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (!response.ok) throw errorForStatus(response.status, await readBody(response))
      if (response.status === 204) return { ok: true, withdrawnWorkflows: [], pendingFlags: [] }
      const body = await readBody(response)
      const withdrawn = typeof body === 'object' && body !== null ? (body as { withdrawnWorkflows?: unknown }).withdrawnWorkflows : undefined
      if (!Array.isArray(withdrawn)) {
        throw new BackendError(
          'server',
          response.status,
          'The heartbeat reply did not carry a `withdrawnWorkflows` list.',
        )
      }
      const pendingFlags = typeof body === 'object' && body !== null ? (body as { pendingFlags?: unknown }).pendingFlags : undefined
      // The plan fields (add-billing): accepted ONLY in their exact shape —
      // a plan name in the union, an entitlements object whose five fields
      // are ALL booleans. Anything else (a lagging/aliased backend) stays
      // undefined so the device keeps its previous cache instead of
      // guessing.
      const record = typeof body === 'object' && body !== null ? (body as { plan?: unknown; entitlements?: unknown }) : undefined
      const plan = record?.plan === 'free' || record?.plan === 'solo' || record?.plan === 'pilot' ? record.plan : undefined
      const rawEntitlements = record?.entitlements
      const entitlements =
        typeof rawEntitlements === 'object' &&
        rawEntitlements !== null &&
        PLAN_ENTITLEMENT_KEYS.every((key) => typeof (rawEntitlements as Record<string, unknown>)[key] === 'boolean')
          ? (rawEntitlements as PlanEntitlements)
          : undefined
      // add-hosted-ai-drafting (task 3.1, additive): the route-on flag.
      // Accepted only as an exact boolean — a lagging backend's omission
      // stays undefined (the cache is kept as is, never guessed).
      const rawHosted =
        typeof body === 'object' && body !== null
          ? (body as { hostedAiAvailable?: unknown }).hostedAiAvailable
          : undefined
      const hostedAiAvailable = typeof rawHosted === 'boolean' ? rawHosted : undefined
      // add-chat-connector (contract 5, additive): the pending-draft count.
      // Accepted only as an exact number — an omission stays undefined (no
      // pull), a wrong shape is never coerced into a pull trigger.
      const rawPendingDrafts =
        typeof body === 'object' && body !== null ? (body as { pendingDrafts?: unknown }).pendingDrafts : undefined
      const pendingDrafts = typeof rawPendingDrafts === 'number' && Number.isFinite(rawPendingDrafts) ? rawPendingDrafts : undefined
      // add-guided-builder (task 4.4, additive): the trial snapshot.
      // Accepted only in the exact shape — state in the union AND a finite
      // costUsd; anything else stays undefined (cache kept as is).
      const rawTrial =
        typeof body === 'object' && body !== null ? (body as { trial?: unknown }).trial : undefined
      const trial =
        typeof rawTrial === 'object' &&
        rawTrial !== null &&
        typeof (rawTrial as Record<string, unknown>).state === 'string' &&
        ['unused', 'in-progress', 'used'].includes((rawTrial as Record<string, unknown>).state as string) &&
        typeof (rawTrial as Record<string, unknown>).costUsd === 'number' &&
        Number.isFinite((rawTrial as Record<string, unknown>).costUsd as number)
          ? (rawTrial as { state: 'unused' | 'in-progress' | 'used'; costUsd: number })
          : undefined
      return {
        ok: true,
        withdrawnWorkflows: withdrawn as WithdrawnWorkflowRef[],
        pendingFlags: Array.isArray(pendingFlags) ? (pendingFlags as PendingRunFlagWire[]) : [],
        ...(plan !== undefined ? { plan } : {}),
        ...(entitlements !== undefined ? { entitlements } : {}),
        ...(hostedAiAvailable !== undefined ? { hostedAiAvailable } : {}),
        ...(pendingDrafts !== undefined ? { pendingDrafts } : {}),
        ...(trial !== undefined ? { trial } : {}),
      }
    },

    async uploadAttachment(params: { runId: string; stepId: string; filename: string; mime: string; bytesBase64: string }): Promise<{ accepted: boolean }> {
      const token = await requireToken()
      // The PINNED contract (add-email-file-attachments): strict JSON body —
      // exactly these five fields; 200 `{accepted: true}`; 413/404/401/400
      // mapped to their typed kinds by `errorForStatus`.
      const body = await request('/api/v1/runs/attachments', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          runId: params.runId,
          stepId: params.stepId,
          filename: params.filename,
          mime: params.mime,
          bytesBase64: params.bytesBase64,
        }),
      })
      const accepted = typeof body === 'object' && body !== null ? (body as { accepted?: unknown }).accepted : undefined
      if (accepted !== true) {
        throw new BackendError('server', 200, 'The attachment reply did not acknowledge with `accepted: true`.')
      }
      return { accepted: true }
    },

    async shareRecording(params: {
      workflowClientId: string
      name: string
      text: string
    }): Promise<{ recordingId: string; createdAt: string }> {
      const token = await requireToken()
      // The PINNED contract (add-chat-connector row 1): strict body — exactly
      // these three fields, `text` verbatim (never re-serialised by the
      // client); `request()` accepts the 201 (any 2xx) and maps 401/410/5xx
      // through `errorForStatus` like every other call.
      const body = await request('/api/v1/connector/recordings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ workflowClientId: params.workflowClientId, name: params.name, text: params.text }),
      })
      const record = typeof body === 'object' && body !== null ? (body as { recordingId?: unknown; createdAt?: unknown }) : undefined
      if (record === undefined || typeof record.recordingId !== 'string' || record.recordingId === '' || typeof record.createdAt !== 'string') {
        throw new BackendError('server', 201, 'The share reply did not carry `recordingId` and `createdAt`.')
      }
      return { recordingId: record.recordingId, createdAt: record.createdAt }
    },

    async listConnectorDrafts(): Promise<{ drafts: ConnectorDraftWire[] }> {
      const token = await requireToken()
      const body = await request('/api/v1/connector/drafts', {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      })
      const drafts = typeof body === 'object' && body !== null ? (body as { drafts?: unknown }).drafts : undefined
      if (!Array.isArray(drafts)) {
        throw new BackendError('server', 200, 'The connector-drafts reply did not carry a `drafts` array.')
      }
      return { drafts: drafts as ConnectorDraftWire[] }
    },

    async ackConnectorDrafts(ids: string[]): Promise<{ ok: boolean }> {
      const token = await requireToken()
      const body = await request('/api/v1/connector/drafts/ack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ ids }),
      })
      const ok = typeof body === 'object' && body !== null ? (body as { ok?: unknown }).ok : undefined
      if (ok !== true) {
        throw new BackendError('server', 200, 'The connector-draft ack reply did not acknowledge with `ok: true`.')
      }
      return { ok: true }
    },

    async deleteSharedRecording(recordingId: string): Promise<{ ok: boolean }> {
      const token = await requireToken()
      const body = await request(`/api/v1/connector/recordings/${encodeURIComponent(recordingId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      })
      const ok = typeof body === 'object' && body !== null ? (body as { ok?: unknown }).ok : undefined
      if (ok !== true) {
        throw new BackendError('server', 200, 'The recording-delete reply did not acknowledge with `ok: true`.')
      }
      return { ok: true }
    },
  }
}
