/**
 * On-device stores over chrome.storage.local (task 4.2, design.md decision 4).
 *
 * All persistence goes through the injected `StorageDriver` (storage.ts) —
 * never `chrome.*` directly. Unit tests run the whole module against
 * `MemoryDriver` in plain Node; the service worker runs it against
 * `chromeStorageDriver` (set once at startup; it is the default).
 *
 * ATOMICITY ASSUMPTION (single-writer service worker): every mutation of an
 * on-device store happens in the MV3 service worker — the side panel only
 * sends protocol messages, content scripts only reply. Inside one worker JS
 * is single-threaded; the per-key promise-chain mutex (`withStoreLock`)
 * additionally serialises read-modify-write pairs so two mutations of the
 * same store can never interleave between read and write. chrome.storage has
 * no transactions; we do not claim cross-context atomicity because there is
 * no second writer.
 *
 * JSON CAVEAT: chrome.storage serialises values to JSON, so the numeric keys
 * of `versions` / `approvals` come back as strings. Every access here uses
 * `record[version]` (numeric access coerces to the string key), and helpers
 * returning the record keep that shape — never iterate the keys without
 * `Number(key)`. The MemoryDriver enforces the same behaviour in tests.
 */

import type { RunState, StepLogEntry } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { getStorageDriver } from './storage'
import { StoreError } from './errors'

/** Storage keys in chrome.storage.local. Exported so hosts/tests share them. */
export const STORAGE_KEYS = {
  workflows: 'workflows',
  runQueue: 'runQueue',
  activeRun: 'activeRun',
  waitingRuns: 'waitingRuns',
  runHistory: 'runHistory',
  succeededKeys: 'succeededKeys',
  resultOutbox: 'resultOutbox',
  killSwitch: 'killSwitch',
  devFlags: 'devFlags',
  schedules: 'schedules',
  scheduleWatermarks: 'scheduleWatermarks',
  signInRequests: 'signInRequests',
  /** Sites whose sign-in was observed resolved and whose waiting runs still owe a resume (task 6.4). */
  signInResolvedSites: 'signInResolvedSites',
  /** Per-site download-method table: `${siteKey}|${targetSignature}` → the method that worked (task 7.4). */
  downloadMethods: 'downloadMethods',
  /** Device settings: backend URL override, pairing (token/device id), last sync (task 8.3). */
  settings: 'settings',
  /** "While your computer was off" (task 2.3 of add-offline-aware-scheduling) — built on the device, works unpaired. */
  awaySummary: 'awaySummary',
  /** Device notices shown in the side panel (task 5.2/3.3 of harden-run-correctness). */
  deviceNotices: 'deviceNotices',
  /** Per-workflow notice preferences (task 6.1 of harden-run-correctness). */
  noticePrefs: 'noticePrefs',
  /** Successful-run counts per approved version (task 6.1 of harden-run-correctness). */
  successNoticeCounts: 'successNoticeCounts',
  /** Site key → local date key ('YYYY-MM-DD') of its last morning early check (task 4.1 of harden-run-correctness). */
  earlyCheckDays: 'earlyCheckDays',
  /** Run id → the attachment refs the download hooks kept (add-email-file-attachments tasks 3.1/3.2). */
  storedAttachments: 'storedAttachments',
} as const

/* ------------------------------------------------------------------ */
/* Shapes                                                              */
/* ------------------------------------------------------------------ */

/** Recorded when the user approves a version (design.md decision 8). */
export interface ApprovalRecord {
  approvedAt: string
  requestedOrigins: string[]
  requestedOptionalPermissions: string[]
}

export type ChangeLogKind =
  | 'imported'
  | 'approved'
  | 'declined'
  | 'scheduled'
  | 'unscheduled'
  | 'restored'

/** Append-only; existing entries are never mutated. */
export interface ChangeLogEntry {
  at: string
  kind: ChangeLogKind
  version?: number
  detail?: string
}

/** One validated workflow version. `doc.version` is the record key. */
export interface WorkflowVersionEntry {
  doc: WorkflowDocument
  importedAt: string
}

export interface WorkflowRecord {
  id: string
  name: string
  /** Numeric doc versions; JSON storage serialises keys to strings (see above). */
  versions: Record<number, WorkflowVersionEntry>
  /** Approval record PER VERSION; an unapproved version must not be activated. */
  approvals: Record<number, ApprovalRecord>
  /** The version runs execute; undefined until first approval. */
  activeVersion?: number
  changeLog: ChangeLogEntry[]
}

/** workflowId → record. */
export type WorkflowStore = Record<string, WorkflowRecord>

/** One queued run. Arrival order = array order (FIFO). */
export interface QueueEntry {
  runId: string
  workflowId: string
  version: number
  occurrence: { id: string; dueTimeIso: string } | null
  trigger: 'scheduled' | 'on-demand'
  resolvedInputs: Record<string, string>
  enqueuedAt: string
  /**
   * Task 3.4 (design decision 5): true on a CONFIRMED on-demand re-run —
   * the resolved idempotency key already succeeded and the user chose
   * "Fetch again". The start path bypasses ONLY this run's key (scheduled
   * runs never bypass), and the run is recorded with `rerun: true`.
   */
  rerun?: boolean
}

/**
 * History entry, appended on every TERMINAL *and* WAITING transition — the
 * side panel's "last run per workflow" reads this.
 */
export interface RunRecord {
  runId: string
  workflowId: string
  occurrenceId?: string
  state: RunState
  recordedAt: string
}

export const RUN_HISTORY_LIMIT = 100

/**
 * Undelivered run results; delivered by the host's flush loop (task 8.3).
 * `attempts` counts failed delivery tries.
 *
 * Outbox union (task 6.2, additive): `kind` discriminates the entry kinds.
 * `run-result` is the ORIGINAL shape — its `kind` is OPTIONAL and every
 * existing writer keeps writing it without the field (a missing `kind`
 * reads as `run-result`). `sign-in-email` entries are appended by the
 * sign-in flow; the delivery loop sends both. Nothing here talks to the
 * network — that is `lib/backend.ts` + `host/delivery.ts` (8.3).
 *
 * INGEST CONTRACT (task 8.2, additive fields below): the backend applies
 * run results LAST-WRITE-WINS per (device, runId) — a waiting entry
 * (`finishedAt: null`) is always followed by the run's terminal entry,
 * which wins. The wire mapping (device `scheduled` → contract `schedule`,
 * `workflowId` → `workflowClientId`) lives in `lib/backend.ts`.
 */
export interface RunResultOutboxEntry {
  /** Absent on legacy entries; treat undefined as `run-result`. */
  kind?: 'run-result'
  id: string
  runId: string
  workflowId: string
  occurrenceId?: string
  summary: {
    status: RunState['status']
    endedAt?: string
    failure?: { code: string; stepId?: string; message: string }
  }
  attempts: number
  queuedAt: string
  /* --- task 8.2 (additive): the fields the ingest contract needs --- */
  /** The workflow's display name — the default run notice quotes it (task 8.4). */
  workflowName: string
  /** First step's start moment; pre-start failures use the recording moment. */
  startedAt: string
  /** The recording moment for terminal states; null while only WAITING. */
  finishedAt: string | null
  /** The scheduled occurrence's due time; null for on-demand runs. */
  scheduledDueTime: string | null
  /** Device vocabulary ('scheduled'); the wire layer maps it to 'schedule'. */
  triggerKind: 'scheduled' | 'on-demand'
  /**
   * Terminal entries default true (the backend emails the default run
   * notice from this flag + its own email_log dedupe — task 8.4); a
   * WAITING state is not a notice, so waiting entries carry false (the
   * sign-in EMAIL entry is separate and exists).
   */
  noticeWanted: boolean
  /** The full per-step log — status, timing, matched locator, checks. NEVER page content (task 8.1). */
  log: StepLogEntry[]
  /**
   * Set ONLY on `skipped-superseded` (task 2.1 of add-offline-aware-scheduling):
   * the occurrence that superseded this one. The pinned ingest contract
   * carries it verbatim as `supersededBy` (`lib/backend.ts`).
   */
  supersededBy?: { id: string; dueTimeIso: string }
}

/** One pending "these sites need you to sign in" email (task 6.2). */
export interface SignInEmailOutboxEntry {
  kind: 'sign-in-email'
  id: string
  attempts: number
  queuedAt: string
  payload: {
    /** The site keys (registrable domains) this email covers. */
    sites: string[]
    /** What raised the requests: a waiting run or the morning early check. */
    reason: 'run' | 'early-check'
    /** When the email entry was raised (ISO). */
    raisedAt: string
    /** This installation's extension id, for the email's bring-forward deep link (decision-log 004 wave). */
    extId?: string
  }
}

/**
 * One pending attachment upload (add-email-file-attachments task 3.2).
 * Enqueued IMMEDIATELY AFTER its run-result entry (queue order delivers the
 * result first, then the file) when the download hooks kept bytes for the
 * run. The entry IS the upload's once-token: removed only on a 2xx, so a
 * retry can re-POST — the backend dedupes per (run, step) — and the local
 * IndexedDB copy dies only after the first 2xx. The bytes themselves live
 * in the offscreen store (`offscreen/attachmentStore.ts`), keyed by
 * `runId:stepId`; this entry carries only metadata.
 */
export interface AttachmentUploadOutboxEntry {
  kind: 'attachment-upload'
  id: string
  /** The workflow's CLIENT id (mirrors the run-result entry's `workflowId`). */
  workflowClientId: string
  /** The run's CLIENT id the attachment belongs to (the offscreen store's key half). */
  runId: string
  /** The attach-source step's id (the offscreen store's other key half). */
  stepId: string
  /** The saved file's name (without the Downloads subfolder). */
  filename: string
  mime: string
  /** Captured byte count — already ≤10 MB (the hook pre-caps; the backend's 413 is the second guard). */
  sizeBytes: number
  attempts: number
  createdAt: string
}

export type OutboxEntry = RunResultOutboxEntry | SignInEmailOutboxEntry | AttachmentUploadOutboxEntry

/** Narrows an outbox entry to the legacy run-result shape (kind absent counts). */
export function isRunResultOutboxEntry(entry: OutboxEntry): entry is RunResultOutboxEntry {
  // A missing `kind` is the legacy run-result shape; `attachment-upload`
  // joined the union with its own kind (add-email-file-attachments task 3.2).
  return (entry.kind ?? 'run-result') === 'run-result'
}

/** Kill switch: `{ engagedAt }` while engaged, null otherwise. */
export interface KillSwitchState {
  engagedAt: string
}

/**
 * Developer flags; the UI shows gated controls only when set.
 *
 * NOTE (task 1.3 of add-store-thin-build): file import used to be gated by
 * an `importWorkflowFile` flag here — the store build ships import and
 * export UNFLAGGED (import is the user-authoring path without the
 * recorder), so only the recorder pilot tooling stays gated.
 */
export interface DevFlags {
  /** Inspect view + workflow-with-recording delete (add-recorder tasks 4.4/4.5) — developer and pilot tooling. */
  recorderInspect?: boolean
}

/* ------------------------------------------------------------------ */
/* Schedules (task 5.1)                                                */
/* ------------------------------------------------------------------ */

/**
 * The user's schedule intent per workflow — the source of truth every
 * `chrome.alarms` entry is REBUILT FROM (delta: schedules survive restarts
 * and extension updates). `{ version }` is the approved+active version whose
 * trigger owns the alarms; written by the `schedule-version` handler,
 * removed by `unschedule-version`.
 *
 * HARDEN-RUN-CORRECTNESS (tasks 3.1/3.3, design decisions 6/7):
 * - `enabledAt` records when the schedule was ENABLED on this device —
 *   approval of a new, restored or imported workflow (the schedule-version
 *   click that follows), or resuming a paused schedule. Catch-up ignores
 *   due times before it (the scheduler clamps its window start).
 * - `paused` is the schedule-paused state (workflow `onFailure.then:
 *   'pause_and_notify'`): no occurrences are handled and no alarms are
 *   armed while set; the side panel offers Resume, which clears the flag
 *   and sets `enabledAt` again.
 */
export interface ScheduleEntry {
  version: number
  /** ISO moment the schedule was (last) enabled here; absent on legacy entries. */
  enabledAt?: string
  /** True while the schedule is paused after a `pause_and_notify` failure. */
  paused?: boolean
}

/** workflowId → schedule entry. */
export type ScheduleStore = Record<string, ScheduleEntry>

/**
 * workflowId → the last scheduled due instant the scheduling host HANDLED
 * (runnable ones enqueued, expired ones recorded `expired-missed`). The
 * catch-up window is always `(watermark, now]`, which is what makes an
 * occurrence un-runnable twice. Advances monotonically (forward only).
 */
export type ScheduleWatermarks = Record<string, string>

/* ------------------------------------------------------------------ */
/* Mutex                                                               */
/* ------------------------------------------------------------------ */

const locks = new Map<string, Promise<unknown>>()

/**
 * Serialise mutations of one storage key: each closure runs only after the
 * previous one settled (resolved OR rejected). The stored tail swallows
 * rejections so the chain never stalls or raises unhandled rejections.
 */
function withStoreLock<T>(key: string, mutate: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(mutate, mutate)
  locks.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

function nowIso(): string {
  return new Date().toISOString()
}

/* ------------------------------------------------------------------ */
/* Workflow store                                                      */
/* ------------------------------------------------------------------ */

export async function loadWorkflows(): Promise<WorkflowStore> {
  return (await getStorageDriver().get<WorkflowStore>(STORAGE_KEYS.workflows)) ?? {}
}

export async function loadWorkflowRecord(id: string): Promise<WorkflowRecord | undefined> {
  const workflows = await loadWorkflows()
  return workflows[id]
}

async function saveWorkflowRecord(record: WorkflowRecord): Promise<void> {
  const driver = getStorageDriver()
  const workflows = await loadWorkflows()
  workflows[record.id] = record
  await driver.set(STORAGE_KEYS.workflows, workflows)
}

/**
 * The record's highest version (task 1.3 of add-store-thin-build) — the
 * export's "latest" pick. Keys come back as strings from JSON storage (see
 * the header caveat), so they are Number()-ed before the max.
 */
export function newestVersionOf(record: WorkflowRecord): number | undefined {
  let newest: number | undefined
  for (const key of Object.keys(record.versions)) {
    const version = Number(key)
    if (newest === undefined || version > newest) newest = version
  }
  return newest
}

/**
 * The version a workflow EXPORT writes (task 1.3 of add-store-thin-build):
 * the explicitly requested one wins; otherwise the ACTIVE version — the one
 * runs execute — and when nothing is active (a fresh import, a declined
 * approval) the NEWEST version exports instead, so an unapproved draft is
 * still portable. Undefined when the record has no versions at all.
 */
export function resolveExportVersion(record: WorkflowRecord, requested?: number): number | undefined {
  if (requested !== undefined) return requested
  if (record.activeVersion !== undefined && record.versions[record.activeVersion] !== undefined) {
    return record.activeVersion
  }
  return newestVersionOf(record)
}

/**
 * Import (or re-import) a VALIDATED document: upserts `versions[doc.version]`,
 * sets id/name from the doc, appends an `imported` entry. Validation is the
 * caller's job (background, task 4.4) — this store trusts its input.
 */
export async function importWorkflow(doc: WorkflowDocument): Promise<WorkflowRecord> {
  return withStoreLock(STORAGE_KEYS.workflows, async () => {
    const workflows = await loadWorkflows()
    const existing = workflows[doc.id]
    const record: WorkflowRecord = existing ?? {
      id: doc.id,
      name: doc.name,
      versions: {},
      approvals: {},
      changeLog: [],
    }
    record.name = doc.name
    record.versions[doc.version] = { doc, importedAt: nowIso() }
    record.changeLog.push({ at: nowIso(), kind: 'imported', version: doc.version })
    workflows[doc.id] = record
    await getStorageDriver().set(STORAGE_KEYS.workflows, workflows)
    return record
  })
}

/** Record the approval of a version and append an `approved` entry. */
export async function recordApproval(
  id: string,
  version: number,
  approval: Omit<ApprovalRecord, 'approvedAt'>,
): Promise<WorkflowRecord> {
  return withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    requireVersion(record, version)
    record.approvals[version] = { ...approval, approvedAt: nowIso() }
    record.changeLog.push({
      at: nowIso(),
      kind: 'approved',
      version,
      detail: `${approval.requestedOrigins.length} origin(s), ${approval.requestedOptionalPermissions.length} optional permission(s)`,
    })
    await saveWorkflowRecord(record)
    return record
  })
}

/** Append a `declined` entry (declines change no other state). */
export async function recordDecline(id: string, version: number, detail?: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    record.changeLog.push({ at: nowIso(), kind: 'declined', version, detail })
    await saveWorkflowRecord(record)
  })
}

/**
 * Append the schedule bookkeeping entry. NOTE: the schedule itself (alarms)
 * is owned by the scheduling host (task group 6); this only keeps the
 * workflow's change log complete.
 */
export async function recordScheduleChange(
  id: string,
  version: number,
  scheduled: boolean,
  detail?: string,
): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    record.changeLog.push({ at: nowIso(), kind: scheduled ? 'scheduled' : 'unscheduled', version, detail })
    await saveWorkflowRecord(record)
  })
}

/** Point `activeVersion` at an existing (approved or not — caller enforces flow) version. */
export async function setActiveVersion(id: string, version: number): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    requireVersion(record, version)
    record.activeVersion = version
    await saveWorkflowRecord(record)
  })
}

/**
 * Restore an earlier version as the active one and append a `restored`
 * entry. Refused with `restore-without-approval` when the version has NO
 * approval record: restores arrive unapproved (e.g. from backups) and must
 * go through the approval flow again (baseline: on-device approval).
 */
export async function restoreVersion(id: string, version: number): Promise<WorkflowRecord> {
  return withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    requireVersion(record, version)
    if (record.approvals[version] === undefined) {
      throw new StoreError(
        'restore-without-approval',
        `Workflow ${id} version ${version} has no approval record; it must be approved again before it can be restored.`,
      )
    }
    record.activeVersion = version
    record.changeLog.push({ at: nowIso(), kind: 'restored', version })
    await saveWorkflowRecord(record)
    return record
  })
}

/** Append one entry to a workflow's change log. Append-only by contract. */
export async function appendChangeLog(id: string, entry: ChangeLogEntry): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    record.changeLog.push(entry)
    await saveWorkflowRecord(record)
  })
}

/*
 * Recorder storage keys (add-recorder, task 4.5). The recording store and
 * its device-only mapping store are owned by the recorder module (parallel
 * task group); their KEY STRINGS are the dictated contract
 * ('recordings', 'recorderMappings'), duplicated here as constants so the
 * workflow deletion can remove the recording with its workflow without
 * importing that module. If the recorder store ever renames a key, this is
 * the one place to update.
 */
const RECORDER_STORAGE_KEYS = {
  recordings: 'recordings',
  recorderMappings: 'recorderMappings',
} as const

/**
 * Deletes a workflow record AND the recording that belongs to it (task 4.5,
 * design.md decision 12: "recordings … deleted with the workflow"): the
 * record leaves the workflows store, `recordings[id]` leaves the recording
 * store and the workflow's placeholder→value mapping entry leaves the
 * recorder mapping store.
 *
 * LOCKING CHOICE (documented per the store's atomicity assumption): the
 * whole deletion runs under the ONE `withStoreLock(STORAGE_KEYS.workflows)`
 * mutex, like `importWorkflow` — a single logical operation, so a single
 * lock. The recorder keys are read-modify-written through the storage
 * driver DIRECTLY inside that same lock instead of taking the recorder
 * module's own per-key locks, which live in another module. The recorder
 * store's own mutations serialise on their own keys' locks; a concurrent
 * recorder write during a deletion could theoretically interleave across
 * contexts, but deletions are pilot tooling (dev-flag gated in the panel)
 * run while no capture session is active.
 *
 * Pilot-tooling note: this is the one deliberate panel-side mutation (the
 * dev-flag-gated list action, add-recorder task 4.5) — there is no
 * protocol message for deleting a workflow in this change. Schedules,
 * alarms and run history are NOT touched here: unschedule first if the
 * workflow was scheduled (the schedule bookkeeping is the scheduling
 * host's).
 *
 * Throws the usual `workflow-not-found` StoreError when no record exists.
 */
export async function deleteWorkflowRecord(id: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const driver = getStorageDriver()
    const workflows = await loadWorkflows()
    if (workflows[id] === undefined) {
      throw new StoreError('workflow-not-found', `No workflow record for ${id}.`)
    }
    delete workflows[id]
    await driver.set(STORAGE_KEYS.workflows, workflows)

    // The recording dies with the workflow (decision 12): remove the
    // document and its mapping entry from the recorder stores.
    const recordings = (await driver.get<Record<string, unknown>>(RECORDER_STORAGE_KEYS.recordings)) ?? {}
    if (id in recordings) {
      delete recordings[id]
      await driver.set(RECORDER_STORAGE_KEYS.recordings, recordings)
    }
    const mappings = (await driver.get<Record<string, unknown>>(RECORDER_STORAGE_KEYS.recorderMappings)) ?? {}
    if (id in mappings) {
      delete mappings[id]
      await driver.set(RECORDER_STORAGE_KEYS.recorderMappings, mappings)
    }
  })
}

async function requireRecord(id: string): Promise<WorkflowRecord> {
  const record = await loadWorkflowRecord(id)
  if (record === undefined) throw new StoreError('workflow-not-found', `No workflow record for ${id}.`)
  return record
}

function requireVersion(record: WorkflowRecord, version: number): void {
  if (record.versions[version] === undefined) {
    throw new StoreError('version-not-found', `Workflow ${record.id} has no version ${version}.`)
  }
}

/* ------------------------------------------------------------------ */
/* Run queue                                                           */
/* ------------------------------------------------------------------ */

export async function loadRunQueue(): Promise<QueueEntry[]> {
  return (await getStorageDriver().get<{ pending: QueueEntry[] }>(STORAGE_KEYS.runQueue))?.pending ?? []
}

export async function peekRunQueue(): Promise<QueueEntry | undefined> {
  const queue = await loadRunQueue()
  return queue[0]
}

/** Append one run; arrival order is array order. */
export async function enqueueRun(entry: QueueEntry): Promise<void> {
  await withStoreLock(STORAGE_KEYS.runQueue, async () => {
    const pending = await loadRunQueue()
    pending.push(entry)
    await getStorageDriver().set(STORAGE_KEYS.runQueue, { pending })
  })
}

/** Remove and return the first entry with this runId (preserves order). */
export async function dequeueRun(runId: string): Promise<QueueEntry | undefined> {
  return withStoreLock(STORAGE_KEYS.runQueue, async () => {
    const pending = await loadRunQueue()
    const index = pending.findIndex((entry) => entry.runId === runId)
    if (index === -1) return undefined
    const [entry] = pending.splice(index, 1)
    await getStorageDriver().set(STORAGE_KEYS.runQueue, { pending })
    return entry
  })
}

/* ------------------------------------------------------------------ */
/* Active run                                                          */
/* ------------------------------------------------------------------ */

export async function loadActiveRun(): Promise<RunState | null> {
  return (await getStorageDriver().get<RunState | null>(STORAGE_KEYS.activeRun)) ?? null
}

/** Set (or clear with null) the single active run; persisted per step boundary. */
export async function setActiveRun(state: RunState | null): Promise<void> {
  await getStorageDriver().set(STORAGE_KEYS.activeRun, state)
}

/* ------------------------------------------------------------------ */
/* Waiting runs                                                        */
/* ------------------------------------------------------------------ */

/**
 * Extension-side ADDITIVE field on the persisted run state (task 9.13/B1):
 * set when a waiting run has resumed at least once since its last terminal
 * state. Unlike the runner's in-memory bookkeeping this survives service-
 * worker restarts, so a resume → re-wait across a restart still joins its
 * sign-in request WITHOUT a second email. The machine spreads state through
 * transitions, so the flag rides along; it leaves storage with the waiting
 * entry (terminal/expiry removal) — never a wire field (`lib/backend.ts`
 * maps the outbox explicitly).
 */
declare module '@bwa/interpreter' {
  interface RunState {
    resumedOnce?: boolean
  }
}

/** Runs that gave up the device slot (sign-in-requested, ask-human). */
export async function loadWaitingRuns(): Promise<RunState[]> {
  return (await getStorageDriver().get<RunState[]>(STORAGE_KEYS.waitingRuns)) ?? []
}

export async function addWaitingRun(state: RunState): Promise<void> {
  await withStoreLock(STORAGE_KEYS.waitingRuns, async () => {
    const runs = await loadWaitingRuns()
    const existing = runs.findIndex((run) => run.runId === state.runId)
    if (existing === -1) runs.push(state)
    else runs[existing] = state
    await getStorageDriver().set(STORAGE_KEYS.waitingRuns, runs)
  })
}

/** Remove and return the waiting run with this id (when it resumes). */
export async function removeWaitingRun(runId: string): Promise<RunState | undefined> {
  return withStoreLock(STORAGE_KEYS.waitingRuns, async () => {
    const runs = await loadWaitingRuns()
    const index = runs.findIndex((run) => run.runId === runId)
    if (index === -1) return undefined
    const [run] = runs.splice(index, 1)
    await getStorageDriver().set(STORAGE_KEYS.waitingRuns, runs)
    return run
  })
}

/* ------------------------------------------------------------------ */
/* Run history (capped)                                                */
/* ------------------------------------------------------------------ */

/** Most recent last. */
export async function loadRunHistory(): Promise<RunRecord[]> {
  return (await getStorageDriver().get<RunRecord[]>(STORAGE_KEYS.runHistory)) ?? []
}

/** Append and cap at the most recent RUN_HISTORY_LIMIT entries. */
export async function appendRunRecord(record: RunRecord): Promise<void> {
  await withStoreLock(STORAGE_KEYS.runHistory, async () => {
    const history = await loadRunHistory()
    history.push(record)
    const capped = history.slice(-RUN_HISTORY_LIMIT)
    await getStorageDriver().set(STORAGE_KEYS.runHistory, capped)
  })
}

/* ------------------------------------------------------------------ */
/* Succeeded idempotency keys                                          */
/* ------------------------------------------------------------------ */

export async function loadSucceededKeys(): Promise<string[]> {
  return (await getStorageDriver().get<string[]>(STORAGE_KEYS.succeededKeys)) ?? []
}

/** Append an idempotency key (deduplicated; no growth guard needed yet). */
export async function addSucceededKey(key: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.succeededKeys, async () => {
    const keys = await loadSucceededKeys()
    if (!keys.includes(key)) keys.push(key)
    await getStorageDriver().set(STORAGE_KEYS.succeededKeys, keys)
  })
}

/* ------------------------------------------------------------------ */
/* Result outbox                                                       */
/* ------------------------------------------------------------------ */

export async function loadResultOutbox(): Promise<OutboxEntry[]> {
  return (await getStorageDriver().get<OutboxEntry[]>(STORAGE_KEYS.resultOutbox)) ?? []
}

/*
 * Outbox enqueue hook (task 8.3): the delivery loop arms its 30 s debounce
 * alarm when anything lands in the outbox. A module-level seam exactly like
 * the storage driver: the background installs it once at startup; tests may
 * install their own observer. Fire-and-forget by contract — delivery is a
 * pure background concern and NEVER blocks, couples with, or fails a run.
 */
let outboxEnqueuedListener: (() => void) | null = null

export function setOutboxEnqueuedListener(listener: (() => void) | null): void {
  outboxEnqueuedListener = listener
}

function notifyOutboxEnqueued(): void {
  const listener = outboxEnqueuedListener
  if (listener === null) return
  try {
    listener()
  } catch (error) {
    console.error('[bwa] outbox enqueue listener failed', error)
  }
}

export async function enqueueOutboxEntry(entry: OutboxEntry): Promise<void> {
  await withStoreLock(STORAGE_KEYS.resultOutbox, async () => {
    const outbox = await loadResultOutbox()
    outbox.push(entry)
    await getStorageDriver().set(STORAGE_KEYS.resultOutbox, outbox)
  })
  notifyOutboxEnqueued()
}

/** Count one failed delivery attempt; returns the updated entry. */
export async function recordOutboxAttempt(id: string): Promise<OutboxEntry | undefined> {
  return withStoreLock(STORAGE_KEYS.resultOutbox, async () => {
    const outbox = await loadResultOutbox()
    const entry = outbox.find((candidate) => candidate.id === id)
    if (entry === undefined) return undefined
    entry.attempts += 1
    await getStorageDriver().set(STORAGE_KEYS.resultOutbox, outbox)
    return entry
  })
}

/** Remove after successful delivery; returns the removed entry. */
export async function removeOutboxEntry(id: string): Promise<OutboxEntry | undefined> {
  return withStoreLock(STORAGE_KEYS.resultOutbox, async () => {
    const outbox = await loadResultOutbox()
    const index = outbox.findIndex((candidate) => candidate.id === id)
    if (index === -1) return undefined
    const [entry] = outbox.splice(index, 1)
    await getStorageDriver().set(STORAGE_KEYS.resultOutbox, outbox)
    return entry
  })
}

/**
 * Remove delivered entries by id in ONE locked pass (task 8.3: the flush
 * loop clears a whole accepted batch; per-entry calls would re-read the
 * store 50 times). Returns the ids actually removed, in the given order.
 */
export async function removeOutboxEntries(ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  return withStoreLock(STORAGE_KEYS.resultOutbox, async () => {
    const outbox = await loadResultOutbox()
    const drop = new Set(ids)
    const rest = outbox.filter((entry) => !drop.has(entry.id))
    if (rest.length !== outbox.length) await getStorageDriver().set(STORAGE_KEYS.resultOutbox, rest)
    return ids.filter((id) => drop.has(id) && outbox.some((entry) => entry.id === id))
  })
}

/** Count one failed delivery attempt for EVERY id in ONE locked pass. */
export async function markOutboxAttempts(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await withStoreLock(STORAGE_KEYS.resultOutbox, async () => {
    const outbox = await loadResultOutbox()
    const drop = new Set(ids)
    for (const entry of outbox) {
      if (drop.has(entry.id)) entry.attempts += 1
    }
    await getStorageDriver().set(STORAGE_KEYS.resultOutbox, outbox)
  })
}

/* ------------------------------------------------------------------ */
/* Stored attachment refs (add-email-file-attachments tasks 3.1/3.2)   */
/* ------------------------------------------------------------------ */

/**
 * METADATA about bytes the download hooks kept in the offscreen store for
 * one run+step (the bytes themselves never pass through chrome.storage —
 * they live in the offscreen IndexedDB). The hook records a ref right after
 * the offscreen store confirms the write; `recordRunOutcome` consumes the
 * run's refs on its TERMINAL record, turning each into an
 * `attachment-upload` outbox entry IMMEDIATELY AFTER the run-result entry
 * (queue order = result first, then file). Keyed by run id — one active run
 * at a time, so a run's refs accumulate while it executes.
 */
export interface StoredAttachmentRef {
  runId: string
  stepId: string
  /** The saved file's name (without the Downloads subfolder). */
  filename: string
  mime: string
  /** Captured byte count (the hook pre-caps at 10 MB). */
  sizeBytes: number
}

/** runId → that run's kept attachments (one per attach-source step). */
export type StoredAttachmentRefs = Record<string, StoredAttachmentRef[]>

/** Records (or refreshes) one kept attachment for a run. */
export async function recordStoredAttachment(ref: StoredAttachmentRef): Promise<void> {
  await withStoreLock(STORAGE_KEYS.storedAttachments, async () => {
    const refs = (await getStorageDriver().get<StoredAttachmentRefs>(STORAGE_KEYS.storedAttachments)) ?? {}
    const list = refs[ref.runId] ?? []
    const existing = list.findIndex((candidate) => candidate.stepId === ref.stepId)
    if (existing === -1) list.push(ref)
    else list[existing] = ref // re-capture (a resumed run): the freshest capture wins
    refs[ref.runId] = list
    await getStorageDriver().set(STORAGE_KEYS.storedAttachments, refs)
  })
}

/** The attachments kept for one run, in capture order. */
export async function loadStoredAttachments(runId: string): Promise<StoredAttachmentRef[]> {
  const refs = (await getStorageDriver().get<StoredAttachmentRefs>(STORAGE_KEYS.storedAttachments)) ?? {}
  return refs[runId] ?? []
}

/** Consumes one run's refs (the outbox entries now carry the metadata). */
export async function removeStoredAttachments(runId: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.storedAttachments, async () => {
    const refs = (await getStorageDriver().get<StoredAttachmentRefs>(STORAGE_KEYS.storedAttachments)) ?? {}
    if (refs[runId] === undefined) return
    delete refs[runId]
    await getStorageDriver().set(STORAGE_KEYS.storedAttachments, refs)
  })
}

/* ------------------------------------------------------------------ */
/* Schedules + watermarks                                              */
/* ------------------------------------------------------------------ */

export async function loadSchedules(): Promise<ScheduleStore> {
  return (await getStorageDriver().get<ScheduleStore>(STORAGE_KEYS.schedules)) ?? {}
}

export async function saveSchedule(id: string, entry: ScheduleEntry): Promise<void> {
  await withStoreLock(STORAGE_KEYS.schedules, async () => {
    const schedules = await loadSchedules()
    schedules[id] = entry
    await getStorageDriver().set(STORAGE_KEYS.schedules, schedules)
  })
}

export async function removeSchedule(id: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.schedules, async () => {
    const schedules = await loadSchedules()
    delete schedules[id]
    await getStorageDriver().set(STORAGE_KEYS.schedules, schedules)
  })
}

export async function loadScheduleWatermarks(): Promise<ScheduleWatermarks> {
  return (await getStorageDriver().get<ScheduleWatermarks>(STORAGE_KEYS.scheduleWatermarks)) ?? {}
}

/* Sign-in requests                                                     */
/* ------------------------------------------------------------------ */

/**
 * One open sign-in request per site (task 6.2). The lifecycle — raising,
 * joining, resolving — lives in the host's sign-in module; the store only
 * persists the list, oldest first.
 */
export interface SignInRequestRecord {
  /** Site key (registrable domain) the request is open for. */
  site: string
  /** When the request was first raised (ISO). */
  openedAt: string
  /** What raised it. */
  source: 'run' | 'early-check'
  /** Run ids of waiting runs joined to this request. */
  joinedRunIds: string[]
  /**
   * The local device date ('YYYY-MM-DD') the request was last covered by —
   * the early check's grouped email marks it (task 6.5), so a request is
   * emailed at most once per day no matter how many checks raised/joined it.
   */
  lastGroupedEmailDate?: string
}

export async function loadSignInRequests(): Promise<SignInRequestRecord[]> {
  return (await getStorageDriver().get<SignInRequestRecord[]>(STORAGE_KEYS.signInRequests)) ?? []
}

export async function saveSignInRequests(requests: SignInRequestRecord[]): Promise<void> {
  await getStorageDriver().set(STORAGE_KEYS.signInRequests, requests)
}

/* ------------------------------------------------------------------ */
/* Sign-in resolved sites (task 6.4)                                    */
/* ------------------------------------------------------------------ */

/**
 * Sites whose sign-in was OBSERVED resolved (a waiting run's tab reported a
 * page inside the workflow's sites) and whose joined waiting runs still owe
 * a resume. Resolution order = array order (oldest first), which is the
 * order the resume chain drains in. Entries are consumed (removed) once no
 * waiting run of the site remains.
 */
export async function loadSignInResolvedSites(): Promise<string[]> {
  return (await getStorageDriver().get<string[]>(STORAGE_KEYS.signInResolvedSites)) ?? []
}

/** Append sites that are not already pending (a duplicate is not a new wave). */
export async function addSignInResolvedSites(sites: string[]): Promise<void> {
  await withStoreLock(STORAGE_KEYS.signInResolvedSites, async () => {
    const pending = await loadSignInResolvedSites()
    let changed = false
    for (const site of sites) {
      if (!pending.includes(site)) {
        pending.push(site)
        changed = true
      }
    }
    if (changed) await getStorageDriver().set(STORAGE_KEYS.signInResolvedSites, pending)
  })
}

/** Consume (remove) the given sites once their resume wave finished. */
export async function removeSignInResolvedSites(sites: string[]): Promise<void> {
  await withStoreLock(STORAGE_KEYS.signInResolvedSites, async () => {
    const pending = await loadSignInResolvedSites()
    const rest = pending.filter((site) => !sites.includes(site))
    if (rest.length !== pending.length) await getStorageDriver().set(STORAGE_KEYS.signInResolvedSites, rest)
  })
}


/**
 * Advance the watermark for `id` to `dueTimeIso`. Forward-only: an earlier
 * (stale) write can never rewind the catch-up window — that would re-enqueue
 * an already-handled occurrence.
 */
export async function saveScheduleWatermark(id: string, dueTimeIso: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.scheduleWatermarks, async () => {
    const watermarks = await loadScheduleWatermarks()
    const stored = watermarks[id]
    if (stored !== undefined && Date.parse(stored) >= Date.parse(dueTimeIso)) return
    watermarks[id] = dueTimeIso
    await getStorageDriver().set(STORAGE_KEYS.scheduleWatermarks, watermarks)
  })
}

export async function removeScheduleWatermark(id: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.scheduleWatermarks, async () => {
    const watermarks = await loadScheduleWatermarks()
    delete watermarks[id]
    await getStorageDriver().set(STORAGE_KEYS.scheduleWatermarks, watermarks)
  })
}

/* ------------------------------------------------------------------ */
/* Paused schedules + device notices (tasks 3.3 / 5.2)                  */
/* ------------------------------------------------------------------ */

/**
 * Flip a schedule's `paused` flag (task 3.3). Missing entry → false (nothing
 * to pause/resume). Resume carries the NEW `enabledAt` (design decision 6:
 * occurrences start at enablement — due times while paused are not
 * occurrences and are not reported missed either).
 */
export async function setSchedulePaused(id: string, paused: boolean, opts?: { enabledAt?: string }): Promise<boolean> {
  return withStoreLock(STORAGE_KEYS.schedules, async () => {
    const schedules = await loadSchedules()
    const entry = schedules[id]
    if (entry === undefined) return false
    const next: ScheduleEntry = { ...entry, ...(opts?.enabledAt !== undefined ? { enabledAt: opts.enabledAt } : {}) }
    if (paused) next.paused = true
    else delete next.paused
    schedules[id] = next
    await getStorageDriver().set(STORAGE_KEYS.schedules, schedules)
    return true
  })
}

/** One notice the side panel lists until the user dismisses the section. */
export interface DeviceNotice {
  id: string
  kind: 'withdrawn' | 'schedule-paused'
  workflowId: string
  /** The workflow's display name (from the withdrawal ref or the store). */
  workflowName: string
  /** The honest, user-facing sentence. */
  text: string
  at: string
}

/** Oldest first. */
export async function loadDeviceNotices(): Promise<DeviceNotice[]> {
  return (await getStorageDriver().get<DeviceNotice[]>(STORAGE_KEYS.deviceNotices)) ?? []
}

/** Append one notice (deduped by workflowId + kind: a re-delivered withdrawal never doubles up). */
export async function addDeviceNotice(notice: Omit<DeviceNotice, 'id' | 'at'>, now: Date): Promise<void> {
  await withStoreLock(STORAGE_KEYS.deviceNotices, async () => {
    const notices = await loadDeviceNotices()
    if (notices.some((existing) => existing.workflowId === notice.workflowId && existing.kind === notice.kind)) return
    notices.push({ ...notice, id: `${notice.kind}:${notice.workflowId}`, at: now.toISOString() })
    await getStorageDriver().set(STORAGE_KEYS.deviceNotices, notices)
  })
}

/** The user dismissed the notices section: the list clears. */
export async function clearDeviceNotices(): Promise<void> {
  await getStorageDriver().remove(STORAGE_KEYS.deviceNotices)
}

/* ------------------------------------------------------------------ */
/* Notice preferences + success-notice counting (task 6.1)              */
/* ------------------------------------------------------------------ */

/** Per-workflow notice preferences. Absent = the defaults (success notices limited to the first two). */
export interface NoticePrefs {
  /** True when the user turned success notices ON for this workflow (they then flow for every success). */
  successNotices?: boolean
}

/** workflowId → prefs. */
export async function loadNoticePrefs(): Promise<Record<string, NoticePrefs>> {
  return (await getStorageDriver().get<Record<string, NoticePrefs>>(STORAGE_KEYS.noticePrefs)) ?? {}
}

export async function saveNoticePref(workflowId: string, pref: NoticePrefs): Promise<void> {
  await withStoreLock(STORAGE_KEYS.noticePrefs, async () => {
    const prefs = await loadNoticePrefs()
    prefs[workflowId] = pref
    await getStorageDriver().set(STORAGE_KEYS.noticePrefs, prefs)
  })
}

/**
 * Successful-run counts per approved version (task 6.1, design decision 9):
 * `version` is the approved version the count belongs to — a new approval
 * resets the count. `successes` counts the runs that ended `succeeded`
 * (replays excluded) under it.
 */
export interface SuccessNoticeCount {
  version: number
  successes: number
}

export async function loadSuccessNoticeCounts(): Promise<Record<string, SuccessNoticeCount>> {
  return (await getStorageDriver().get<Record<string, SuccessNoticeCount>>(STORAGE_KEYS.successNoticeCounts)) ?? {}
}

/**
 * Count one success under `version` (resetting when the approved version
 * changed) and return the new count. Locked like every read-modify-write.
 */
export async function countSuccessForVersion(workflowId: string, version: number): Promise<SuccessNoticeCount> {
  return withStoreLock(STORAGE_KEYS.successNoticeCounts, async () => {
    const counts = await loadSuccessNoticeCounts()
    const stored = counts[workflowId]
    const next: SuccessNoticeCount =
      stored !== undefined && stored.version === version ? { version, successes: stored.successes + 1 } : { version, successes: 1 }
    counts[workflowId] = next
    await getStorageDriver().set(STORAGE_KEYS.successNoticeCounts, counts)
    return next
  })
}

/* ------------------------------------------------------------------ */
/* Early-check days (task 4.1: once per site per day)                   */
/* ------------------------------------------------------------------ */

/**
 * Site key (registrable domain, the cap's keys) → the LOCAL date key
 * ('YYYY-MM-DD', in the checking workflow's timezone) of its last morning
 * session check. One check per site per day across ALL workflows: the
 * scheduler marks the site BEFORE probing, so two workflows sharing a site
 * probe it once no matter how their alarms interleave.
 */
export async function loadEarlyCheckDays(): Promise<Record<string, string>> {
  return (await getStorageDriver().get<Record<string, string>>(STORAGE_KEYS.earlyCheckDays)) ?? {}
}

/**
 * Claim today's check for `site`: returns true when this caller is the first
 * (the site was not checked on `dateKey` yet) and records the claim — the
 * claim-then-probe order is what makes "once per site per day" hold under
 * concurrent alarms.
 */
export async function claimEarlyCheckDay(site: string, dateKey: string): Promise<boolean> {
  return withStoreLock(STORAGE_KEYS.earlyCheckDays, async () => {
    const days = await loadEarlyCheckDays()
    if (days[site] === dateKey) return false
    days[site] = dateKey
    await getStorageDriver().set(STORAGE_KEYS.earlyCheckDays, days)
    return true
  })
}

/* ------------------------------------------------------------------ */
/* Download-method table (task 7.4)                                    */
/* ------------------------------------------------------------------ */

/**
 * One per-site record: which download method LAST WORKED for a target.
 * Keyed by `${siteKey}|${targetSignature}` where siteKey is the workflow's
 * declared domain (the boundary site key) and targetSignature is the
 * normalized PRIMARY locator of the download step — stable across runs and
 * version bumps that keep the primary locator; a reworded or re-ordered
 * primary locator simply misses the table and falls back to the full method
 * set (self-healing, never a hard gate).
 */
export interface DownloadMethodRecord {
  method: import('@bwa/interpreter').DownloadMethod
  recordedAt: string
}

/** `${siteKey}|${targetSignature}` → record. */
export type DownloadMethodTable = Record<string, DownloadMethodRecord>

/** The table key for one download step target on one site. */
export function downloadMethodKey(siteKey: string, targetSignature: string): string {
  return `${siteKey}|${targetSignature}`
}

export async function loadDownloadMethods(): Promise<DownloadMethodTable> {
  return (await getStorageDriver().get<DownloadMethodTable>(STORAGE_KEYS.downloadMethods)) ?? {}
}

/** Upsert the method that worked for a site+target (the hook's write path). */
export async function recordDownloadMethod(siteKey: string, targetSignature: string, method: DownloadMethodRecord['method']): Promise<void> {
  if (siteKey === '' || targetSignature === '') return // unknown identity: the table is skipped, not guessed
  await withStoreLock(STORAGE_KEYS.downloadMethods, async () => {
    const table = await loadDownloadMethods()
    table[downloadMethodKey(siteKey, targetSignature)] = { method, recordedAt: nowIso() }
    await getStorageDriver().set(STORAGE_KEYS.downloadMethods, table)
  })
}

/** Remove an entry (a failed narrowed attempt falls back to the full set). */
export async function clearDownloadMethod(siteKey: string, targetSignature: string): Promise<void> {
  if (siteKey === '' || targetSignature === '') return
  await withStoreLock(STORAGE_KEYS.downloadMethods, async () => {
    const table = await loadDownloadMethods()
    const key = downloadMethodKey(siteKey, targetSignature)
    if (!(key in table)) return
    delete table[key]
    await getStorageDriver().set(STORAGE_KEYS.downloadMethods, table)
  })
}

/* ------------------------------------------------------------------ */
/* Kill switch                                                         */
/* ------------------------------------------------------------------ */

export async function loadKillSwitch(): Promise<KillSwitchState | null> {
  return (await getStorageDriver().get<KillSwitchState | null>(STORAGE_KEYS.killSwitch)) ?? null
}

export async function engageKillSwitch(): Promise<void> {
  await getStorageDriver().set(STORAGE_KEYS.killSwitch, { engagedAt: nowIso() } satisfies KillSwitchState)
}

export async function clearKillSwitch(): Promise<void> {
  await getStorageDriver().remove(STORAGE_KEYS.killSwitch)
}

/* ------------------------------------------------------------------ */
/* Away summary (task 2.3 of add-offline-aware-scheduling)             */
/* ------------------------------------------------------------------ */

/**
 * One missed occurrence the catch-up handled, as the away summary lists it.
 * `runId` is the recorded/enqueued run's id — the panel expands the item
 * into that run's step log from run history, so the summary stays a pure
 * device-side record (works unpaired).
 */
export interface AwaySummaryItem {
  kind: 'ran-late' | 'superseded' | 'expired'
  workflowId: string
  workflowName: string
  runId: string
  dueTimeIso: string
}

/**
 * "While your computer was off" (design decision 5 of
 * add-offline-aware-scheduling): what the catch-up did for the missed
 * occurrences, shown once in the side panel. The record is KEPT after the
 * user opens it (only `seen` flips) so the panel can still render it; the
 * next away period with new items replaces a SEEN summary and merges into
 * an UNSEEN one (Chrome may restart twice before the panel is opened).
 */
export interface AwaySummary {
  /** When the summary was last (re)written, ISO. */
  generatedAt: string
  items: AwaySummaryItem[]
  seen: boolean
}

/**
 * Merge one catch-up pass's items into the previous summary (pure): an
 * unseen summary keeps accumulating (deduped by runId — a crash between the
 * recording and the watermark write could otherwise double-list one);
 * a seen (or absent) one is replaced outright — its period was closed.
 */
export function mergeAwaySummaries(previous: AwaySummary | null, items: AwaySummaryItem[], generatedAt: string): AwaySummary {
  const merged = previous !== null && !previous.seen ? [...previous.items, ...items] : [...items]
  const listed = new Set<string>()
  const deduped = merged.filter((item) => {
    if (listed.has(item.runId)) return false
    listed.add(item.runId)
    return true
  })
  return { generatedAt, items: deduped, seen: false }
}

export async function loadAwaySummary(): Promise<AwaySummary | null> {
  return (await getStorageDriver().get<AwaySummary | null>(STORAGE_KEYS.awaySummary)) ?? null
}

/** Merge one catch-up pass's items into the stored summary (never drops unopened items). */
export async function recordAwaySummaryItems(items: AwaySummaryItem[], generatedAt: string): Promise<AwaySummary> {
  return withStoreLock(STORAGE_KEYS.awaySummary, async () => {
    const next = mergeAwaySummaries(await loadAwaySummary(), items, generatedAt)
    await getStorageDriver().set(STORAGE_KEYS.awaySummary, next)
    return next
  })
}

/** The user opened the summary: `seen` flips, the record stays (the badge mark derives from `seen`). */
export async function markAwaySummarySeen(): Promise<void> {
  await withStoreLock(STORAGE_KEYS.awaySummary, async () => {
    const summary = await loadAwaySummary()
    if (summary === null || summary.seen) return
    await getStorageDriver().set(STORAGE_KEYS.awaySummary, { ...summary, seen: true })
  })
}

export async function clearAwaySummary(): Promise<void> {
  await getStorageDriver().remove(STORAGE_KEYS.awaySummary)
}

/* ------------------------------------------------------------------ */
/* Dev flags                                                           */
/* ------------------------------------------------------------------ */

export async function loadDevFlags(): Promise<DevFlags> {
  return (await getStorageDriver().get<DevFlags>(STORAGE_KEYS.devFlags)) ?? {}
}

/** Shallow-merge a patch into the stored flags; returns the result. */
export async function updateDevFlags(patch: DevFlags): Promise<DevFlags> {
  return withStoreLock(STORAGE_KEYS.devFlags, async () => {
    const flags = await loadDevFlags()
    const next = { ...flags, ...patch }
    await getStorageDriver().set(STORAGE_KEYS.devFlags, next)
    return next
  })
}

/* ------------------------------------------------------------------ */
/* Device settings + pairing (task 8.3)                                 */
/* ------------------------------------------------------------------ */

export interface DeviceSettings {
  /** Overrides `DEFAULT_BACKEND_URL` when set (tests/e2e point it at their fake). */
  backendUrl?: string
  /** The bearer token issued at pairing; the device is PAIRED exactly while this is a non-empty string. */
  deviceToken?: string
  /** The backend-assigned device id, shown in the panel once paired. */
  deviceId?: string
  /** Pairing STATUS mirror: true after a successful pair, false after a 401 revocation. */
  paired?: boolean
  /** The last successful ingest moment (ISO) — the panel's "Last synced". */
  lastSyncAt?: string
  /** The last flush failure's honest text; the panel shows it inline. */
  lastSyncError?: string
  /**
   * Schedule-registration sync (task 9.13): set when a schedule changed and
   * the full-state push has not been CONFIRMED by the backend yet — the
   * retry-on-cadence trigger. A silently-lost push would leave missed-run
   * protection dormant server-side, so this flag persists across restarts.
   */
  schedulesDirty?: boolean
  /** The last schedule-sync failure's honest text; cleared on success; surfaced in the delivery status. */
  schedulesSyncError?: string
  /** Same dirty/retry protocol for the account backup push (task 9.13). */
  backupDirty?: boolean
  /** The last backup-push failure's honest text; cleared on success; surfaced in the delivery status. */
  backupSyncError?: string
  /**
   * The device heartbeat's last failure (design decision 1 of
   * add-offline-aware-scheduling); cleared on success. The heartbeat is
   * best-effort contact — a failure never blocks anything, but a silently
   * dead contact loop would read as "computer off" to the backend, so the
   * honest text is kept here.
   */
  heartbeatError?: string
  /**
   * Task 1.4 of add-store-thin-build (design decision 5 — local-only mode is
   * product behaviour): the side panel's "Skip — keep this device
   * local-only" preference. True collapses the unpaired state's pairing
   * form to a subtle "Pairing options" expander; pairing itself is never
   * required. Pure presentation state — nothing outside the AccountSection
   * reads it.
   */
  pairingDismissed?: boolean
  /**
   * add-account-data-rights: the backend answered `410 account-deleted` for
   * this device's token — the ACCOUNT itself was deleted. The pairing is
   * cleared (the sync loops then no-op unpaired — that IS the stop-calling
   * mechanism) while every local store stays: workflows, schedules, alarms
   * and run history keep working on this computer. Set by the sync loops'
   * 410 branch; cleared (undefined) on a successful re-pair.
   */
  accountDeleted?: boolean
  /**
   * Whether the side panel has already SHOWN the one-time deletion notice:
   * the panel persists `true` after its first render of the notice so later
   * panels and 2 s polls do not repeat it. Cleared (undefined) on a
   * successful re-pair, so a later deletion can notify again.
   */
  accountDeletedNoticeSeen?: boolean
}

export async function loadSettings(): Promise<DeviceSettings> {
  return (await getStorageDriver().get<DeviceSettings>(STORAGE_KEYS.settings)) ?? {}
}

/** Shallow-merge a patch into the settings; explicit `undefined` clears a key. */
export async function updateSettings(patch: Partial<DeviceSettings>): Promise<DeviceSettings> {
  return withStoreLock(STORAGE_KEYS.settings, async () => {
    const settings = await loadSettings()
    const next = { ...settings, ...patch }
    await getStorageDriver().set(STORAGE_KEYS.settings, next)
    return next
  })
}

/** The device is paired exactly when a device token is stored (the operative credential). */
export function isPairedSettings(settings: DeviceSettings): boolean {
  return typeof settings.deviceToken === 'string' && settings.deviceToken !== ''
}
