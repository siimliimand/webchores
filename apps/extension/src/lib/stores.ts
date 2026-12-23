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
import type { ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'
import type { PlanEntitlementName, PlanEntitlements, PlanName } from './backend'
import { getStorageDriver } from './storage'
import { StoreError } from './errors'
import {
  applyApproval,
  applyFlagDemotion,
  applyRating,
  autonomyStateOrDefault,
  flushPendingCleanRuns,
  sitesAdded,
  type AutonomyEvent,
  type AutonomyResult,
  type AutonomyState,
  type RunVerdict,
} from '../host/autonomy'
import { applyWatchCommitToStore, loadWatchStore, type WatchCommitInput } from '../host/watchStore'
import { applyDoneItemsCommit, loadDoneItemsMap, type DoneItemsCommit } from '../host/doneItemsStore'
import { googleFileKey } from '../google/choice'
import { googleWaitingKey } from '../google/waiting'
import { MEMORY_STORAGE_KEY, clearWorkflowMemory, loadMemoryMap, memoryWriteSet, type MemoryCommit } from '../host/memoryStore'

/*
 * The autonomy engine's vocabulary re-exported for the rest of the app
 * (add-ratings-and-autonomy): consumers may import these from the store
 * module like every other persisted shape. The engine itself
 * (`host/autonomy.ts`) imports NOTHING from stores — one direction only,
 * so the pure rules stay unit-testable without a storage driver.
 */
export type {
  AutonomyEvent,
  AutonomyEventKind,
  AutonomyLevel,
  AutonomyState,
  PendingCleanRun,
  RunVerdict,
} from '../host/autonomy'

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
  /**
   * Per-workflow autonomy level + its history log (add-ratings-and-autonomy
   * tasks 1.1/1.2): one key holding `{ states, events }` — the level is
   * DEVICE state (design decision 1), earned here, never document content.
   */
  autonomy: 'autonomy',
  /** workflowId → append-only rating records, 100 newest kept (add-ratings-and-autonomy task 3.1). */
  ratings: 'ratings',
  /** workflowId → saved test cases (add-ratings-and-autonomy task 3.2, design decision 5). */
  testCases: 'testCases',
  /** runId → the flag a user or the server set on that run (add-ratings-and-autonomy, design decision 7). */
  runFlags: 'runFlags',
  /** `${version}:${caseId}` → the cached replay verdict for that pair (add-ratings-and-autonomy task 3.3). */
  caseReplayResults: 'caseReplayResults',
  /** Site key → local date key ('YYYY-MM-DD') of its last morning early check (task 4.1 of harden-run-correctness). */
  earlyCheckDays: 'earlyCheckDays',
  /** Workflow id → the user switched the early sign-in check off on the approval (add-ai-led-building 3.6). */
  earlyCheckOff: 'earlyCheckOff',
  /** Run id → the attachment refs the download hooks kept (add-email-file-attachments tasks 3.1/3.2). */
  storedAttachments: 'storedAttachments',
  /**
   * workflowId → the device's seen-items entry (add-watch-workflows task
   * 3.1): SHA-256 keys, saved copy, fingerprint — page content on the
   * device only. Written ONLY by the terminal record's commit path
   * (`appendRunRecord`), in the same storage write.
   */
  watchItems: 'watchItems',
  /**
   * workflowId → hashed identities of the items earlier successful runs did
   * (loops with `skipKnown`). Written only with the `succeeded` terminal
   * record; device only.
   */
  doneItems: 'doneItems',
  /**
   * workflowId → remembered input values and the ids of its collecting steps
   * (add-workflow-memory task 3.1); every collection's rows sit under their
   * own `collection:<workflowId>:<stepId>` key. Device-only: never in a
   * backup, an export, a run record or the outbox. Written ONLY by the
   * terminal record's commit path and by the panel's set/reset/clear.
   */
  workflowMemory: MEMORY_STORAGE_KEY,
  /**
   * workflowClientId → the shared-recording ref (add-chat-connector task
   * 4.1, contract 4): what a workflow DELETION must tell the server to
   * delete. Small on purpose — one entry per shared workflow, replaced on
   * every re-share.
   */
  connectorRecordings: 'connectorRecordings',
  /**
   * The cached plan + entitlements (add-billing tasks 4.1/4.2), written
   * from each heartbeat contact's reply ("the device learns its plan at
   * each contact" — device-sync spec). Read by the side panel for the plan
   * line and the offline limits: limits hold from the LAST contact while
   * the backend is unreachable (billing spec "Limits hold offline").
   */
  planCache: 'planCache',
  /**
   * runId → the failure-time masked page snapshot for the repair flow
   * (add-repair-flow task 1.3): one entry per waiting page-changed run,
   * written by the host when the run enters the wait and removed when the
   * run ends (expiry, user stop) or resumes. Device-only content — the
   * snapshot never rides the backend wire.
   */
  repairSnapshots: 'repairSnapshots',
  /**
   * runId → the persisted restart context (add-repair-flow task 3.2): the
   * queue-entry facts (occurrence, resolved inputs, trigger, version) a
   * page-changed waiting run carries, written by the host when the run
   * enters the wait and consumed when the occurrence RESTARTS after an
   * accepted repair. Removed on expiry, user stop and resume — the context
   * lives exactly as long as the wait. Device-only.
   */
  repairRuns: 'repairRuns',
  /**
   * runId → the persisted REPAIR SESSION (add-repair-flow task 3.1): the
   * drafting-style conversation for one waiting page-changed run — turns,
   * attempt counter, status, the last proposal. DEVICE-ONLY
   * conversational state; never read by the backup/export builders.
   */
  repairSessions: 'repairSessions',
  /**
   * workflowId → the step the last accepted repair fixed (add-repair-flow
   * task 3.4): the chronic-failure detector compares a new page-changed
   * failure against this record — the SAME step failing again on a
   * repair-provenance active version is a failed repair. Device-only.
   */
  repairFixed: 'repairFixed',
  /**
   * The ONE live guided-builder session (add-guided-builder task 3.1), the
   * recorder session's write-through pattern: every accepted model turn /
   * confirmed step lands here immediately, so a service-worker death loses
   * at most the turn in flight. DEVICE-ONLY conversational state — masked
   * page text and placeholders only, never a masking mapping (those live in
   * the recorder mapping store keyed by the session's workflow id) and never
   * read by the backup/export builders (keys-exclusion.test.ts).
   */
  builderSession: 'builderSession',
  /**
   * "Stop" was pressed for this builder session (its uuid) and is not carried
   * out yet. Written without the session's lock, which the running action
   * holds, so it survives a service-worker death. Device-only.
   */
  builderStop: 'builderStop',
  /**
   * The guided builder's per-call AI usage rows (add-guided-builder task
   * 6.1), ONE ROW PER BUILDER AI SEND: purpose/session/step, the provider's
   * token counts and the informative own-key cost, plus the outline's
   * entry/character counts. COUNTS AND SIZES ONLY — no prompt, answer or
   * outline text ever enters a row (the same privacy shape as the server's
   * `ai_usage` ledger; the hosted rows' tokens/cost stay null because the
   * server owns them). Newest 500 rows kept (builder/usage.ts
   * BUILDER_USAGE_LIMIT); device-only, never read by the backup/export
   * builders (keys-exclusion.test.ts).
   */
  builderUsage: 'builderUsage',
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

/**
 * add-repair-flow (task 3.2/3.4): `repair` entries record what a repair did —
 * a proposal applied (self-applied or approved draft's note), a repair
 * failure counted, or the chronic pause — in the workflow's own history.
 */
export type ChangeLogKind = 'imported' | 'approved' | 'declined' | 'scheduled' | 'unscheduled' | 'restored' | 'repair'

/** Append-only; existing entries are never mutated. */
export interface ChangeLogEntry {
  at: string
  kind: ChangeLogKind
  version?: number
  detail?: string
}

/**
 * One check of the self-test's per-step comparison (add-readiness-check task
 * 3.2, design decision 4). `check` names WHAT was compared (`page`,
 * `expects`, `file-type`, `file-size`, `extracted`); `detail` carries the
 * honest why — expected vs. actual values, never page content.
 */
export type SelfTestCheckStatus = 'pass' | 'fail' | 'skipped'

export interface SelfTestCheck {
  check: string
  status: SelfTestCheckStatus
  detail: string
}

/** One recorded step's comparison report, in recording order. */
export interface SelfTestStepReport {
  stepId: string
  stepLabel: string
  checks: SelfTestCheck[]
}

/**
 * The self-test's result for ONE workflow version (task 3.2): the replay of
 * the draft with the recorded input values, compared step by step with the
 * recording. `firstFailure` names the FIRST mismatching step and check (the
 * spec requirement); a `skipped` check marks a comparison this build could
 * not observe (named in `detail`) — it does not fail the report.
 */
export interface SelfTestReport {
  /** When the self-test ran (ISO). */
  ranAt: string
  /** The workflow version the replay ran (evidence is per version). */
  version: number
  passed: boolean
  /** The replay run's terminal status (`succeeded` on a passing self-test). */
  runStatus: RunState['status']
  /** The replay run's failure message when it did not succeed. */
  runFailure?: string
  /** The FIRST mismatching step + check; absent on a passing self-test. */
  firstFailure?: { stepId: string; stepLabel: string; check: string; detail: string }
  /** Paths of a condition that the test run did not take: they were not tested ("If yes", "Otherwise"). */
  untestedPaths?: string[]
  /** One report per recorded step, in recording order. */
  steps: SelfTestStepReport[]
}

/**
 * One trial run of ONE version (task 3.3): an on-demand run with input
 * values DIFFERENT from the recording, awaiting the user's answer to "Is
 * this the right result?". Rejected runs stay listed (the readiness report
 * names them); `confirmation: null` means the question is still open.
 */
export interface TrialRunRecord {
  runId: string
  /** When the trial ran (ISO). */
  ranAt: string
  /** The input values the trial ran with (the other item's values). */
  inputs: Record<string, string>
  succeeded: boolean
  /** The user's answer; null while the prompt is unanswered. */
  confirmation: 'confirmed' | 'rejected' | null
  /** When the user answered (ISO); absent while unanswered. */
  answeredAt?: string
  /** What the prompt showed: the downloaded file's name + size, when observed. */
  file?: { filename: string; sizeBytes: number }
  /** The first extracted values (doc order, capped) the prompt showed. */
  extractedFirst?: Record<string, string>
  /**
   * add-workflow-memory (task 5.3): the rows a `collect` step WOULD have added,
   * shown so the user can judge the result. A trial never writes them to a
   * collection or a file. Device-only like all evidence (the backup sends
   * documents and provenance only); capped at TRIAL_ROWS_LIMIT per step.
   */
  collected?: Array<{ file: string; columns: string[]; rows: Record<string, string>[]; total: number }>
}

/**
 * Readiness evidence for ONE workflow version (task group 3, design
 * decision 5): a new version starts with NONE of it — the criteria describe
 * this document, not the workflow's history. Stored on the version entry,
 * so re-importing a version resets its evidence by construction.
 */
export interface VersionEvidence {
  /** The self-test's per-step comparison result (task 3.2). */
  selfTest?: SelfTestReport
  /** The trial runs so far, oldest first (task 3.3). */
  trials?: TrialRunRecord[]
  /** The user recorded that there are no other items (the trials alternative). */
  noOtherItems?: { at: string }
  /** Step ids the user confirmed "only shows results" (task 3.4, design decision 7). */
  effectConfirmedStepIds?: string[]
}

/*
 * VERSION PROVENANCE (add-launch-metrics task 1.1, design decision 1):
 * where ONE stored version came from. It lives on the version ENTRY next to
 * `importedAt`, deliberately OUTSIDE the workflow document, so it can never
 * affect validation, the diff or the approval screen. It is WRITE-ONCE: set
 * when the version is created and never changed afterwards (the setter
 * refuses to overwrite; a re-imported version keeps the provenance it was
 * created with). Sources `repair` and routes `hosted`/`connector` are
 * written by their own changes (add-repair-flow, add-hosted-ai-drafting,
 * add-chat-connector) — the vocabulary is complete from day one so the
 * launch reports can rely on it.
 */

/** What produced the version. */
export type VersionProvenanceSource = 'recording' | 'ai' | 'repair' | 'import' | 'sample' | 'restore'

/**
 * How an AI draft reached the device, present only on `ai` (and later
 * `repair`) versions: route B = the user's own stored API key, route D = the
 * user copy-pasting the conversation; the hosted and connector routes belong
 * to their own changes.
 */
export type VersionProvenanceRoute = 'paste' | 'own-key' | 'hosted' | 'connector'

export interface VersionProvenance {
  source: VersionProvenanceSource
  route?: VersionProvenanceRoute
  /** add-repair-flow: the repair was applied automatically, not user-approved. */
  autoApplied?: boolean
}

/** One validated workflow version. `doc.version` is the record key. */
export interface WorkflowVersionEntry {
  doc: WorkflowDocument
  importedAt: string
  /**
   * Where THIS version came from (add-launch-metrics design decision 1):
   * write-once metadata next to `importedAt`, outside the document — set
   * once at the version's creation, never overwritten, never part of
   * validation, the diff or approval. Absent on entries stored before the
   * field existed; `loadWorkflows()` migrates those on every read (version
   * 1 from the record's origin, any later version `import`).
   */
  provenance?: VersionProvenance
  /**
   * Readiness evidence for THIS version (add-readiness-check, design
   * decision 5): absent = no evidence yet — a new version's natural state.
   */
  evidence?: VersionEvidence
}

/**
 * Where a workflow's FIRST version came from (add-readiness-check, design.md
 * decision 6): `recording` = drafted from a recorder capture, `ai` = drafted
 * from the conversation (RESERVED — the drafting change sets it later, no
 * code passes it yet), `import` = a hand-authored file, `sample` = the
 * bundled sample. Set once when the record is created, never changed after.
 */
export type WorkflowOrigin = 'recording' | 'ai' | 'import' | 'sample'

/**
 * The bundled sample workflow's document id (src/public/sample-workflow.json).
 * The sample reaches the store through the ordinary file-import path, so this
 * well-known id is how it is recognised as its own origin.
 */
export const SAMPLE_WORKFLOW_ID = 'rfc_fetch_sample'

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
  /**
   * Fixed by the route that created the FIRST version (see `WorkflowOrigin`).
   * Absent on records stored before the field existed — `loadWorkflows()`
   * migrates those on every read (design.md migration plan: `import`, or
   * `sample` for the bundled sample), and `workflowOrigin()` is the total
   * accessor the readiness gate reads.
   */
  origin?: WorkflowOrigin
  /**
   * add-repair-flow (task 3.4, design decision 8): consecutive FAILED
   * repairs — a page-changed failure at the repaired step on a
   * repair-provenance version, or a repair session exhausting its attempts
   * with no valid proposal. At 2 the schedule pauses
   * (`pausedReason: 'repair-exhausted'`). Reset to 0 by a CLEAN run (a
   * non-diagnostic `succeeded` outcome, host/reporting.ts). Absent = 0.
   */
  repairFailures?: number
}

/**
 * The record's origin with the pre-field legacy value filled in: `import`
 * (or `sample` for the bundled sample) — so nothing that schedules today
 * stops scheduling. Consumers MUST read through this, not the raw field.
 */
export function workflowOrigin(record: WorkflowRecord): WorkflowOrigin {
  if (record.origin !== undefined) return record.origin
  return record.id === SAMPLE_WORKFLOW_ID ? 'sample' : 'import'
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
  /**
   * Names of remembered inputs the user set by hand for this run
   * (add-workflow-memory design decision 2): the run uses those values and
   * leaves the stored ones alone. Every other remembered input is filled from
   * the store when the run STARTS, not when it is queued.
   */
  userInputs?: string[]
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
  /**
   * Watch-result fields (add-watch-workflows task 3.2, additive — absent on
   * every Fetch result and on a Watch run without a compare result, such as
   * a broken page). `changeCount` is the new-item count (a baseline check
   * sends 0); `baselineSavedCount` is PRESENT ONLY on a baseline check and
   * carries the saved-item count ("Baseline saved: N items"); `changeLines`
   * is present ONLY when the workflow's email output declares
   * `includeChanges` — the changed items rendered as lines, device-capped at
   * 50 lines / 10 KB UTF-8 with an "and N more" truncation line (the backend
   * 400s on overflow). Without `includeChanges`: the count only, no item
   * text leaves the device.
   */
  changeCount?: number
  baselineSavedCount?: number
  changeLines?: string[]
  /**
   * add-soak-evidence-report (task 1.1): the waiting page's origin — scheme +
   * host only, from the run state's `waiting.origin`. Present ONLY on a
   * WAITING entry (the terminal entry carries no wait); the wire layer
   * forwards it verbatim as `waitingOrigin`.
   */
  waitingOrigin?: string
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
  /**
   * add-repair-flow (task 3.4): WHY the schedule is paused. Absent = the
   * ordinary `pause_and_notify` pause (a list-missing repair wait pauses
   * through the same path). `'repair-exhausted'` = the chronic counter
   * paused it — a page-changed pause MAY be auto-resumed by an accepted
   * repair (task 3.2), a repair-exhausted pause NEVER is (the user must
   * record the job again). Cleared on resume.
   */
  pausedReason?: string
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
  const workflows = (await getStorageDriver().get<WorkflowStore>(STORAGE_KEYS.workflows)) ?? {}
  // Read-time migration of the additive `origin` field (decision 6): every
  // reader sees a filled value, and the value PERSISTS with the next
  // ordinary write (every mutation writes the whole map back). This read
  // path itself never writes — an unlocked write here could interleave with
  // a `withStoreLock`ed mutation and clobber it.
  for (const record of Object.values(workflows)) {
    if (record.origin === undefined) record.origin = workflowOrigin(record)
    // Read-time migration of the per-version `provenance` field
    // (add-launch-metrics design decision 1), in the same pattern as the
    // origin migration above: the FIRST version takes the record's origin —
    // a legacy `ai` origin deliberately yields NO route, the route wave did
    // not exist when it was stored — and any later version is an import
    // into an already-existing record (`import`; pre-field backup restores
    // were indistinguishable from imports). Write-once by construction:
    // entries that already carry provenance are skipped, and this read
    // path itself never writes — the value rides out with the next
    // ordinary write, like the origin above.
    for (const [versionKey, entry] of Object.entries(record.versions)) {
      if (entry.provenance !== undefined) continue
      entry.provenance = Number(versionKey) === 1 ? { source: workflowOrigin(record) } : { source: 'import' }
    }
  }
  return workflows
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
 * The `WorkflowOrigin` member a provenance source stands for, or undefined
 * for the sources outside the origin vocabulary (`restore`, `repair`): a
 * record created by such a version keeps the plain-import origin — the
 * route a backup restore always produced before provenance existed.
 */
function originOfProvenance(provenance: VersionProvenance): WorkflowOrigin | undefined {
  switch (provenance.source) {
    case 'recording':
    case 'ai':
    case 'import':
    case 'sample':
      return provenance.source
    default:
      return undefined
  }
}

/**
 * Import (or re-import) a VALIDATED document: upserts `versions[doc.version]`,
 * sets id/name from the doc, appends an `imported` entry. Validation is the
 * caller's job (background, task 4.4) — this store trusts its input.
 *
 * `provenance` names the route that produced THIS version (add-launch-
 * metrics design decision 1) and is recorded WRITE-ONCE: a version that
 * already carries provenance keeps it, whatever this call supplies. When
 * the call CREATES the record, the workflow-level `origin` is kept in sync
 * from the provenance's source (sources outside the `WorkflowOrigin`
 * vocabulary fall back to `'import'`), so `workflowOrigin()` and the
 * readiness gate keep working unchanged. A caller that passes no
 * provenance leaves the entry unstamped — the read-time migration in
 * `loadWorkflows()` fills it exactly as it fills a legacy `origin` —
 * except the bundled sample, whose well-known id marks it `'sample'` the
 * same way it has always marked the origin.
 */
export async function importWorkflow(doc: WorkflowDocument, provenance?: VersionProvenance): Promise<WorkflowRecord> {
  return withStoreLock(STORAGE_KEYS.workflows, async () => {
    const workflows = await loadWorkflows()
    const existing = workflows[doc.id]
    const originSource = provenance !== undefined ? originOfProvenance(provenance) : undefined
    const record: WorkflowRecord = existing ?? {
      id: doc.id,
      name: doc.name,
      versions: {},
      approvals: {},
      changeLog: [],
      origin: doc.id === SAMPLE_WORKFLOW_ID ? 'sample' : (originSource ?? 'import'),
    }
    record.name = doc.name
    // Write-once provenance (add-launch-metrics design decision 1): the
    // sample's well-known id wins over whatever the route supplies (the
    // rule the record origin has always applied), the caller's provenance
    // follows, and a re-imported version keeps what it was created with.
    const previous = record.versions[doc.version]
    const entryProvenance: VersionProvenance | undefined =
      previous?.provenance ?? (doc.id === SAMPLE_WORKFLOW_ID ? { source: 'sample' } : provenance)
    record.versions[doc.version] = {
      doc,
      importedAt: nowIso(),
      ...(entryProvenance !== undefined ? { provenance: entryProvenance } : {}),
    }
    record.changeLog.push({ at: nowIso(), kind: 'imported', version: doc.version })
    workflows[doc.id] = record
    await getStorageDriver().set(STORAGE_KEYS.workflows, workflows)
    return record
  })
}

/**
 * The WRITE-ONCE provenance setter (add-launch-metrics design decision 1):
 * attaches provenance to a stored version entry — and REFUSES to overwrite:
 * an entry that already carries provenance is left untouched (the honest
 * no-op the restore path relies on when a backup version collides with one
 * this device already holds — the local version's provenance stands). This
 * is the store path the backup RESTORE uses for the per-version provenance
 * that arrives alongside the document, and the seam the repair flow's
 * writers (add-repair-flow 4.3) plug into.
 *
 * Reads the stored map DIRECTLY, not through the migrating `loadWorkflows`,
 * on purpose: the read-time migration would fill an unstamped entry with
 * its inferred value before this setter could record the real answer, and
 * write-once would then rightly refuse. Skipping the migration here also
 * leaves sibling records untouched — they migrate on their own next read.
 */
export async function setVersionProvenance(
  workflowId: string,
  version: number,
  provenance: VersionProvenance,
): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const driver = getStorageDriver()
    const workflows = (await driver.get<WorkflowStore>(STORAGE_KEYS.workflows)) ?? {}
    const record = workflows[workflowId]
    if (record === undefined) throw new StoreError('workflow-not-found', `No workflow record for ${workflowId}.`)
    const entry = record.versions[version]
    if (entry === undefined)
      throw new StoreError('version-not-found', `Workflow ${record.id} has no version ${version}.`)
    if (entry.provenance !== undefined) return // write-once: the first provenance stands
    entry.provenance = provenance
    await driver.set(STORAGE_KEYS.workflows, workflows)
  })
}

/**
 * Stamps `autoApplied: true` on an ALREADY-STORED repair version (add-repair-flow
 * task 3.2/4.3): the one provenance field whose value is only knowable AFTER the
 * version exists, because a repair proposal is imported as a draft first and the
 * self-apply click comes later. One-way and narrow by design — the stamp is set
 * only when the entry's provenance is `source: 'repair'` with `autoApplied`
 * still unset; anything else (another source, already stamped) is left untouched
 * so the self-applied/approved split the gate report counts stays honest: an
 * approved or abandoned proposal keeps `source: 'repair'` with no stamp.
 */
export async function stampRepairAutoApplied(workflowId: string, version: number): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const driver = getStorageDriver()
    const workflows = (await driver.get<WorkflowStore>(STORAGE_KEYS.workflows)) ?? {}
    const record = workflows[workflowId]
    const entry = record?.versions[version]
    if (record === undefined || entry === undefined)
      throw new StoreError('version-not-found', `Workflow ${workflowId} has no version ${version}.`)
    if (entry.provenance?.source !== 'repair' || entry.provenance.autoApplied !== undefined) return
    entry.provenance = { ...entry.provenance, autoApplied: true }
    await driver.set(STORAGE_KEYS.workflows, workflows)
  })
}

/**
 * Record the approval of a version and append an `approved` entry.
 *
 * add-ratings-and-autonomy (design decisions 1–2, deliverable 3): the
 * approval ALSO applies the level ladder's approval rules through the pure
 * engine (`host/autonomy.ts`) — a workflow's FIRST approval starts it at
 * level 0, approving a version DIFFERENT from the active one drops one
 * rung, and a version that adds a site (`sitesAdded` against the previously
 * active document) returns the workflow to level 0. The rules live INSIDE
 * this function (not the caller) so every approval path — the background's
 * `approve-version` handler and any future gate — gets them for free. A
 * failed autonomy write never fails the approval itself: the level is
 * notice-side state, the approval record is the load-bearing one.
 */
export async function recordApproval(
  id: string,
  version: number,
  approval: Omit<ApprovalRecord, 'approvedAt'>,
): Promise<WorkflowRecord> {
  return withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    requireVersion(record, version)
    // The ACTIVE version BEFORE this approval — what the engine's rules
    // compare against ("different version than the active one", "adds a
    // site" relative to the previously active document).
    const previousActiveVersion = record.activeVersion
    record.approvals[version] = { ...approval, approvedAt: nowIso() }
    record.changeLog.push({
      at: nowIso(),
      kind: 'approved',
      version,
      detail: `${approval.requestedOrigins.length} origin(s), ${approval.requestedOptionalPermissions.length} optional permission(s)`,
    })
    await saveWorkflowRecord(record)
    try {
      const newDoc = record.versions[version]?.doc
      const oldDoc = previousActiveVersion !== undefined ? record.versions[previousActiveVersion]?.doc : undefined
      const now = nowIso()
      await applyAutonomy(
        id,
        (current) =>
          applyApproval(current, {
            previousActiveVersion,
            approvedVersion: version,
            addedSites: newDoc !== undefined ? sitesAdded(oldDoc, newDoc) : [],
            now,
          }),
        now,
      )
    } catch (error) {
      console.error('[bwa] autonomy approval rules failed', error)
    }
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
    record.changeLog.push({
      at: nowIso(),
      kind: scheduled ? 'scheduled' : 'unscheduled',
      version,
      detail,
    })
    await saveWorkflowRecord(record)
  })
}

/**
 * Set (or remove) when a workflow runs by itself. A setting, not a change of
 * the job (decision 034): no new version, and evidence, approvals and level
 * stay. EVERY stored version gets it, so that restoring an older one or
 * approving a waiting draft never changes when the workflow runs. The
 * alarms are the scheduler's.
 */
export async function setWorkflowTrigger(id: string, trigger: ScheduleTrigger | undefined): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    for (const entry of Object.values(record.versions)) {
      const doc: WorkflowDocument = { ...entry.doc }
      if (trigger === undefined) delete doc.trigger
      else doc.trigger = trigger
      entry.doc = doc
    }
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

/* ------------------------------------------------------------------ */
/* The chronic repair-failure counter (add-repair-flow task 3.4)       */
/* ------------------------------------------------------------------ */

/**
 * `WorkflowRecord.repairFailures` (design decision 8): the consecutive
 * FAILED repairs. Both writers (`host/runner.ts` for a page-changed failure
 * on a repaired version at the same step, `repair/session.ts` for an
 * exhausted session) go through {@link incrementRepairFailures}, which
 * returns the NEW count so the caller can react to the pause threshold.
 * A clean run resets it ({@link resetRepairFailures}, called from the
 * outcome reporter). Absent reads as 0 — the additive-field convention.
 */
export async function loadRepairFailures(id: string): Promise<number> {
  return (await loadWorkflowRecord(id))?.repairFailures ?? 0
}

/** Increment and return the new count (locked read-modify-write, like every record mutation). */
export async function incrementRepairFailures(id: string): Promise<number> {
  return withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    const count = (record.repairFailures ?? 0) + 1
    record.repairFailures = count
    await saveWorkflowRecord(record)
    return count
  })
}

/** A clean run starts the counter over (task 3.4). No-op when already 0. */
export async function resetRepairFailures(id: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(id)
    if (record.repairFailures === undefined || record.repairFailures === 0) return
    record.repairFailures = 0
    await saveWorkflowRecord(record)
  })
}

/* ------------------------------------------------------------------ */
/* Readiness evidence per version (add-readiness-check tasks 3.2–3.4)  */
/*                                                                     */
/* Decision 5: evidence belongs to ONE version — stored on the version */
/* entry itself, so a NEW version starts with no evidence and a        */
/* re-imported version resets its own. Mutations lock the workflows    */
/* key like every other read-modify-write here; reads stay unlocked.   */
/* ------------------------------------------------------------------ */

/** Read a version's evidence (undefined = none yet — a new version's state). */
export async function loadVersionEvidence(workflowId: string, version: number): Promise<VersionEvidence | undefined> {
  const record = await loadWorkflowRecord(workflowId)
  return record?.versions[version]?.evidence
}

async function mutateVersionEvidence(
  workflowId: string,
  version: number,
  mutate: (evidence: VersionEvidence) => VersionEvidence | void,
): Promise<void> {
  await withStoreLock(STORAGE_KEYS.workflows, async () => {
    const record = await requireRecord(workflowId)
    requireVersion(record, version)
    const entry = record.versions[version]
    if (entry === undefined) return // narrowed for TS; requireVersion guarantees it
    const next = mutate(entry.evidence ?? {})
    entry.evidence = next === undefined ? entry.evidence : next
    await saveWorkflowRecord(record)
  })
}

/**
 * Store the self-test result for one version (task 3.2), replacing any
 * earlier result for it — the newest self-test is the evidence.
 */
export async function setSelfTestResult(workflowId: string, version: number, report: SelfTestReport): Promise<void> {
  await mutateVersionEvidence(workflowId, version, (evidence) => ({
    ...evidence,
    selfTest: report,
  }))
}

/** The version's stored self-test result, or undefined when it never ran. */
export async function getSelfTestResult(workflowId: string, version: number): Promise<SelfTestReport | undefined> {
  return (await loadVersionEvidence(workflowId, version))?.selfTest
}

/**
 * Record (or update) one trial run for a version (task 3.3): appended
 * oldest-first, or REPLACED by runId — the confirmation answer rewrites the
 * same record, and a re-run with the same id overwrites its outcome.
 */
export async function recordTrialRun(workflowId: string, version: number, run: TrialRunRecord): Promise<void> {
  await mutateVersionEvidence(workflowId, version, (evidence) => {
    const trials = [...(evidence.trials ?? [])]
    const index = trials.findIndex((candidate) => candidate.runId === run.runId)
    if (index === -1) trials.push(run)
    else trials[index] = run
    return { ...evidence, trials }
  })
}

/** The version's trial runs, oldest first; empty when none ran yet. */
export async function loadTrialRuns(workflowId: string, version: number): Promise<TrialRunRecord[]> {
  return (await loadVersionEvidence(workflowId, version))?.trials ?? []
}

/**
 * Record the user's "there are no other items" answer for a version
 * (task 3.3) — the alternative to two confirmed trials.
 */
export async function setNoOtherItems(workflowId: string, version: number): Promise<void> {
  await mutateVersionEvidence(workflowId, version, (evidence) => ({
    ...evidence,
    noOtherItems: { at: nowIso() },
  }))
}

/**
 * Merge the one-tap "only shows results" confirmations for a version's
 * steps (task 3.4, design decision 7): the given ids are UNIONED into the
 * stored set, so each readiness-view tap accumulates. A step the user
 * cannot un-confirm here (re-recording the flow resets evidence with the
 * new version, the honest undo).
 */
export async function setEffectConfirmations(
  workflowId: string,
  version: number,
  stepIds: readonly string[],
): Promise<void> {
  await mutateVersionEvidence(workflowId, version, (evidence) => {
    const merged = new Set(evidence.effectConfirmedStepIds ?? [])
    for (const stepId of stepIds) merged.add(stepId)
    return { ...evidence, effectConfirmedStepIds: [...merged] }
  })
}

/** The version's effect-confirmed step ids; empty when none were confirmed. */
export async function loadEffectConfirmations(workflowId: string, version: number): Promise<string[]> {
  return (await loadVersionEvidence(workflowId, version))?.effectConfirmedStepIds ?? []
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
 * add-ratings-and-autonomy: the deletion ALSO purges the workflow's
 * autonomy state + history, ratings, test cases and run flags (the
 * autonomy/rating/test-case stores are keyed per workflow, and a flag is
 * keyed per run of that workflow), plus the per-(version, case) replay
 * results of its cases — the recorder-store purge pattern extended to the
 * new stores.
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
    // A Google file chosen for a step is kept apart from the memory map: it goes too, also when nothing was ever added.
    const googleSteps = new Set<string>()
    for (const entry of Object.values(workflows[id]?.versions ?? {})) {
      for (const step of entry.doc.steps) if (step.type === 'collect' && step.to !== undefined) googleSteps.add(step.id)
    }
    delete workflows[id]
    await driver.set(STORAGE_KEYS.workflows, workflows)
    await setEarlyCheckOff(id, false)
    for (const stepId of googleSteps) {
      await driver.remove(googleFileKey(id, stepId))
      await driver.remove(googleWaitingKey(id, stepId))
    }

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

    /*
     * add-ratings-and-autonomy: the workflow's autonomy state and history,
     * its ratings, its test cases and its run flags all die with it (a
     * delete is a delete — nothing may leak into a future workflow that
     * reuses the id). The case replay results are keyed (version, caseId),
     * so the workflow's case ids are collected BEFORE the case list is
     * dropped and their cache entries are removed by caseId.
     */
    const autonomy = (await driver.get<AutonomyStore>(STORAGE_KEYS.autonomy)) ?? {
      states: {},
      events: {},
    }
    let autonomyTouched = false
    if (id in autonomy.states) {
      delete autonomy.states[id]
      autonomyTouched = true
    }
    if (id in autonomy.events) {
      delete autonomy.events[id]
      autonomyTouched = true
    }
    if (autonomyTouched) await driver.set(STORAGE_KEYS.autonomy, autonomy)

    const ratings = (await driver.get<Record<string, unknown>>(STORAGE_KEYS.ratings)) ?? {}
    if (id in ratings) {
      delete ratings[id]
      await driver.set(STORAGE_KEYS.ratings, ratings)
    }

    const testCases = (await driver.get<Record<string, TestCaseRecord[]>>(STORAGE_KEYS.testCases)) ?? {}
    const removedCaseIds = (testCases[id] ?? []).map((record) => record.id)
    if (id in testCases) {
      delete testCases[id]
      await driver.set(STORAGE_KEYS.testCases, testCases)
    }
    if (removedCaseIds.length > 0) {
      const results = (await driver.get<Record<string, CaseReplayResult>>(STORAGE_KEYS.caseReplayResults)) ?? {}
      let resultsTouched = false
      for (const [key, result] of Object.entries(results)) {
        if (removedCaseIds.includes(result.caseId)) {
          delete results[key]
          resultsTouched = true
        }
      }
      if (resultsTouched) await driver.set(STORAGE_KEYS.caseReplayResults, results)
    }

    const flags = (await driver.get<Record<string, RunFlag>>(STORAGE_KEYS.runFlags)) ?? {}
    let flagsTouched = false
    for (const [runId, flag] of Object.entries(flags)) {
      if (flag.workflowId === id) {
        delete flags[runId]
        flagsTouched = true
      }
    }
    if (flagsTouched) await driver.set(STORAGE_KEYS.runFlags, flags)

    /*
     * add-watch-workflows: the workflow's seen-items entry dies with it too —
     * its keys and saved copy are page content keyed by the client id, so a
     * re-created workflow with the same id must start with a fresh baseline.
     */
    const watchItems = (await driver.get<Record<string, unknown>>(STORAGE_KEYS.watchItems)) ?? {}
    if (id in watchItems) {
      delete watchItems[id]
      await driver.set(STORAGE_KEYS.watchItems, watchItems)
    }

    /*
     * add-workflow-memory: remembered values and collected rows die with the
     * workflow (files already saved in Downloads stay). A re-created workflow
     * with the same id starts from its defaults with an empty collection.
     */
    await clearWorkflowMemory(id)

    // The items done before go too: a re-created workflow with the same id does every item.
    const doneItems = (await driver.get<Record<string, unknown>>(STORAGE_KEYS.doneItems)) ?? {}
    if (id in doneItems) {
      delete doneItems[id]
      await driver.set(STORAGE_KEYS.doneItems, doneItems)
    }
  })
}

async function requireRecord(id: string): Promise<WorkflowRecord> {
  const record = await loadWorkflowRecord(id)
  if (record === undefined) throw new StoreError('workflow-not-found', `No workflow record for ${id}.`)
  return record
}

/*
 * add-guided-builder (session/protocol task, Gaps 1 + 4): two small
 * workflow-store helpers the guided builder's edit sessions and the
 * settings' rename control read/mutate through. Both are additive over the
 * record shape — the rename mutates only `record.name` (a direct control,
 * no AI call anywhere), and the edit loader picks the latest APPROVED
 * version as the edit session's baseline document.
 */

/** The rename result: `{ ok: false, error }` names the honest refusal. */
export type RenameWorkflowResult = { ok: true } | { ok: false; error: string }

/** The longest workflow name the rename control accepts (the panel's input cap too). */
export const WORKFLOW_NAME_MAX_LENGTH = 120

/**
 * Renames one workflow record (add-guided-builder task 4.3): a DIRECT
 * settings control — no AI call anywhere on this path. The name is trimmed,
 * must be non-empty and at most `WORKFLOW_NAME_MAX_LENGTH` characters
 * (plain text — the record's display name; the version documents' own
 * `name` fields are history and stay untouched). Unknown workflow →
 * `{ ok: false }` with the honest error, never a throw.
 */
export async function renameWorkflow(id: string, name: string): Promise<RenameWorkflowResult> {
  const trimmed = name.trim()
  if (trimmed === '') return { ok: false, error: 'Give the workflow a name.' }
  if (trimmed.length > WORKFLOW_NAME_MAX_LENGTH) {
    return { ok: false, error: `The name is too long — at most ${WORKFLOW_NAME_MAX_LENGTH} characters.` }
  }
  return withStoreLock(STORAGE_KEYS.workflows, async () => {
    const workflows = await loadWorkflows()
    const record = workflows[id]
    if (record === undefined) return { ok: false, error: `No workflow record for ${id}.` }
    record.name = trimmed
    await getStorageDriver().set(STORAGE_KEYS.workflows, workflows)
    return { ok: true } satisfies RenameWorkflowResult
  })
}

/** The edit session's baseline: the latest APPROVED version's doc + the next free version. */
export type LatestApprovedDoc = { doc: WorkflowDocument; nextVersion: number }

/**
 * Loads the workflow's latest APPROVED version document (design decision 8:
 * the guided EDIT session opens on an approved version) together with the
 * next free version number (the NEWEST version + 1, so the edit draft never
 * overwrites an existing — even unapproved — version). Null when the
 * workflow is unknown or no version was ever approved on this device.
 */
export async function loadLatestApprovedWorkflowDoc(id: string): Promise<LatestApprovedDoc | null> {
  const record = await loadWorkflowRecord(id)
  if (record === undefined) return null
  let latestApproved: number | undefined
  let newest: number | undefined
  for (const key of Object.keys(record.versions)) {
    const version = Number(key)
    if (newest === undefined || version > newest) newest = version
    if (record.approvals[version] === undefined) continue
    if (record.versions[version] === undefined) continue
    if (latestApproved === undefined || version > latestApproved) latestApproved = version
  }
  if (latestApproved === undefined || newest === undefined) return null
  const doc = record.versions[latestApproved]?.doc
  if (doc === undefined) return null
  return { doc, nextVersion: newest + 1 }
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

/**
 * Append and cap at the most recent RUN_HISTORY_LIMIT entries.
 *
 * add-watch-workflows (design decision 2): when `watch` carries a compare
 * commit, the merged seen-items entry lands in the SAME storage write —
 * one `driver.setMany` call carrying `runHistory` AND `watchItems` — so a
 * crash cannot record the succeeded run without its seen-items commit (the
 * next check would re-report = duplicate) or vice versa (a lost alert).
 *
 * add-workflow-memory (design decision 6): a `memory` commit — the next
 * remembered values and the merged collections — rides the same `setMany`,
 * so a run is never `succeeded` without its memory or the other way round.
 * The write throws when storage refuses it (quota); the caller then records
 * the run as a failure instead.
 */
export async function appendRunRecord(record: RunRecord, watch?: WatchCommitInput, memory?: MemoryCommit, done?: DoneItemsCommit): Promise<void> {
  await withStoreLock(STORAGE_KEYS.runHistory, async () => {
    const history = await loadRunHistory()
    history.push(record)
    const capped = history.slice(-RUN_HISTORY_LIMIT)
    if (watch === undefined && memory === undefined && done === undefined) {
      await getStorageDriver().set(STORAGE_KEYS.runHistory, capped)
      return
    }
    const writes: Record<string, unknown> = { [STORAGE_KEYS.runHistory]: capped }
    if (watch !== undefined) {
      const watchStore = await loadWatchStore()
      applyWatchCommitToStore(watchStore, watch)
      writes[STORAGE_KEYS.watchItems] = watchStore
    }
    if (memory !== undefined) Object.assign(writes, memoryWriteSet(await loadMemoryMap(), memory))
    if (done !== undefined) {
      const doneMap = await loadDoneItemsMap()
      applyDoneItemsCommit(doneMap, done)
      writes[STORAGE_KEYS.doneItems] = doneMap
    }
    await getStorageDriver().setMany(writes)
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
 *
 * add-repair-flow (task 3.4): `opts.pausedReason` records WHY on a pause
 * (`'repair-exhausted'` from the chronic counter; the ordinary
 * `pause_and_notify` pause passes none) and is CLEARED on resume.
 */
export async function setSchedulePaused(id: string, paused: boolean, opts?: { enabledAt?: string; pausedReason?: string }): Promise<boolean> {
  return withStoreLock(STORAGE_KEYS.schedules, async () => {
    const schedules = await loadSchedules()
    const entry = schedules[id]
    if (entry === undefined) return false
    const next: ScheduleEntry = {
      ...entry,
      ...(opts?.enabledAt !== undefined ? { enabledAt: opts.enabledAt } : {}),
    }
    if (paused) {
      next.paused = true
      if (opts?.pausedReason !== undefined) next.pausedReason = opts.pausedReason
      else delete next.pausedReason
    } else {
      delete next.paused
      delete next.pausedReason
    }
    schedules[id] = next
    await getStorageDriver().set(STORAGE_KEYS.schedules, schedules)
    return true
  })
}

/** One notice the side panel lists until the user dismisses the section. */
export interface DeviceNotice {
  /**
   * add-repair-flow (task 3.2/3.4) extends the vocabulary additively:
   * `repair-applied` (a workflow healed itself) and `repair-exhausted`
   * (chronic breakage — the panel asks the user to record the job again).
   * add-chat-connector (task 4.2) adds `connector-draft-invalid`: a pulled
   * chat-connector draft failed DEVICE validation — not imported, acked,
   * and named here with the reason (device-sync spec).
   */
  id: string
  kind: 'withdrawn' | 'schedule-paused' | 'repair-applied' | 'repair-exhausted' | 'connector-draft-invalid'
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
/* The shared-recording refs (add-chat-connector task 4.1, contract 4)  */
/* ------------------------------------------------------------------ */

/*
 * The connector's DELETE needs the recordingId when a workflow dies, so
 * every successful share remembers `recordingId ↔ workflowClientId` here —
 * ONE entry per workflow, overwritten on a re-share (sharing twice is
 * idempotent from the user's view: the server replaces, the map does too).
 * The store never calls the backend; the background's share/delete handlers
 * read and maintain it (same seam discipline as every other store).
 */

/** One shared recording, keyed by the workflow's client id. */
export interface ConnectorRecordingRef {
  /** The server-assigned id `DELETE /api/v1/connector/recordings/:id` takes. */
  recordingId: string
  /** The workflow name at share time (the deletion's honest error text). */
  workflowName: string
  /** When the share succeeded (ISO). */
  sharedAt: string
}

/** workflowClientId → ref. */
export async function loadConnectorRecordings(): Promise<Record<string, ConnectorRecordingRef>> {
  return (await getStorageDriver().get<Record<string, ConnectorRecordingRef>>(STORAGE_KEYS.connectorRecordings)) ?? {}
}

/** Remember (or replace) the shared recording of one workflow. */
export async function rememberConnectorRecording(workflowClientId: string, ref: ConnectorRecordingRef): Promise<void> {
  await withStoreLock(STORAGE_KEYS.connectorRecordings, async () => {
    const refs = await loadConnectorRecordings()
    refs[workflowClientId] = ref
    await getStorageDriver().set(STORAGE_KEYS.connectorRecordings, refs)
  })
}

/**
 * Drop one workflow's ref and return it (null when nothing was shared):
 * the deletion path takes the id FIRST, so a failed backend call cannot
 * leave a stale ref behind to re-fire on a later deletion.
 */
export async function forgetConnectorRecording(workflowClientId: string): Promise<ConnectorRecordingRef | null> {
  return withStoreLock(STORAGE_KEYS.connectorRecordings, async () => {
    const refs = await loadConnectorRecordings()
    const ref = refs[workflowClientId]
    if (ref === undefined) return null
    delete refs[workflowClientId]
    await getStorageDriver().set(STORAGE_KEYS.connectorRecordings, refs)
    return ref
  })
}

/* ------------------------------------------------------------------ */
/* Notice preferences (task 6.1) + the autonomy store (tasks 1.1–1.3)  */
/* ------------------------------------------------------------------ */

/** Per-workflow notice preferences. Absent = the defaults (success notices follow the autonomy level). */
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

/*
 * The AUTONOMY store (add-ratings-and-autonomy tasks 1.1–1.3, design
 * decisions 1–4). ONE storage key holding two per-workflow maps: the level
 * states and the append-only history log (capped — the oldest entries drop,
 * ~50). The level is DEVICE state (design decision 1): earned by this
 * workflow on this device, riding the backup, never part of the workflow
 * document so a server-supplied document cannot claim a level.
 *
 * A MISSING entry reads as level 2 with a clean streak of 0 (task 1.1 /
 * migration plan): existing workflows start at level 2, which matches their
 * old notice behaviour as closely as possible (they notify every run until
 * they earn quiet). Every read goes through `autonomyStateOrDefault` so the
 * default needs no materialising write; the level CHANGES go through
 * `applyAutonomy`, which applies a PURE engine step from `host/autonomy.ts`
 * under the store lock and records the history event in the same pass.
 */
export interface AutonomyStore {
  states: Record<string, AutonomyState>
  events: Record<string, AutonomyEvent[]>
}

/** The history log's per-workflow cap — the oldest events drop (task 1.1). */
export const AUTONOMY_EVENT_LIMIT = 50

export async function loadAutonomyStore(): Promise<AutonomyStore> {
  return (
    (await getStorageDriver().get<AutonomyStore>(STORAGE_KEYS.autonomy)) ?? {
      states: {},
      events: {},
    }
  )
}

export async function loadAutonomyStates(): Promise<Record<string, AutonomyState>> {
  return (await loadAutonomyStore()).states
}

/** The version-history view reads the recorded promotions/demotions with their reasons (task 6.1). */
export async function loadAutonomyEvents(): Promise<Record<string, AutonomyEvent[]>> {
  return (await loadAutonomyStore()).events
}

/**
 * The workflow's autonomy state with the task-1.1 default filled in: a
 * missing entry IS level 2 with a clean streak of 0.
 */
export async function loadAutonomyState(workflowId: string): Promise<AutonomyState> {
  const store = await loadAutonomyStore()
  return autonomyStateOrDefault(store.states[workflowId], nowIso())
}

/** Append one event to the workflow's history log under the cap (oldest drop). */
function pushAutonomyEvent(store: AutonomyStore, workflowId: string, event: AutonomyEvent): void {
  const log = store.events[workflowId] ?? []
  log.push(event)
  store.events[workflowId] = log.slice(-AUTONOMY_EVENT_LIMIT)
}

/**
 * The locked read-modify-write every engine hook uses: load the state (the
 * task-1.1 default fills a missing entry), apply the PURE engine step,
 * persist the result, record the event. Returns the applied state.
 */
export async function applyAutonomy(
  workflowId: string,
  apply: (current: AutonomyState) => AutonomyResult,
  now: string,
): Promise<AutonomyState> {
  return withStoreLock(STORAGE_KEYS.autonomy, async () => {
    const store = await loadAutonomyStore()
    const current = autonomyStateOrDefault(store.states[workflowId], now)
    const result = apply(current)
    // The engine's convention: the SAME state object means nothing moved —
    // skip the write (and there is never an event without a change).
    if (result.state === current && result.event === undefined) return current
    store.states[workflowId] = result.state
    if (result.event !== undefined) pushAutonomyEvent(store, workflowId, result.event)
    await getStorageDriver().set(STORAGE_KEYS.autonomy, store)
    return result.state
  })
}

/**
 * The 24-hour rule's lazy flush (design decision 4): a succeeded run left
 * unrated counts as clean once 24 hours have passed — the engine evaluates
 * that whenever it is next invoked, and this is the store-side entry point
 * for callers that only READ the level but must not read a stale one (the
 * success-notice decision). Writes ONLY when something actually counted
 * (the engine returns the same state object otherwise), so read-ish paths
 * cause no storage churn.
 */
export async function flushAutonomyFor(workflowId: string, now: string): Promise<AutonomyState> {
  return withStoreLock(STORAGE_KEYS.autonomy, async () => {
    const store = await loadAutonomyStore()
    const current = autonomyStateOrDefault(store.states[workflowId], now)
    const result = flushPendingCleanRuns(current, now)
    if (result.state === current) return current // nothing counted: no write, no event
    store.states[workflowId] = result.state
    if (result.event !== undefined) pushAutonomyEvent(store, workflowId, result.event)
    await getStorageDriver().set(STORAGE_KEYS.autonomy, store)
    return result.state
  })
}

/**
 * Direct state save for tests and the future backup-restore path. Level
 * CHANGES go through `applyAutonomy` so the history log stays complete —
 * this is for writing a state that arrived whole (a restored backup), which
 * by design decision 1 must not RAISE what the device knows.
 */
export async function saveAutonomyState(workflowId: string, state: AutonomyState): Promise<void> {
  await withStoreLock(STORAGE_KEYS.autonomy, async () => {
    const store = await loadAutonomyStore()
    store.states[workflowId] = state
    await getStorageDriver().set(STORAGE_KEYS.autonomy, store)
  })
}

/*
 * The RATINGS store (add-ratings-and-autonomy task 3.1): the user's verdict
 * per run — good, needs a fix, wrong — with an optional note. Keyed
 * workflowId → append-only list (newest last), capped at the 100 NEWEST.
 * The version-history view reads them (task 6.1); the level engine consumes
 * the verdict (`saveRating` feeds it below).
 */
export interface RatingRecord {
  runId: string
  workflowId: string
  /** The workflow version the run executed (the history view groups by it). */
  version: number
  verdict: RunVerdict
  note?: string
  /** When the rating was given (ISO). */
  at: string
}

/** Per-workflow rating cap: the 100 newest records are kept. */
export const RATINGS_LIMIT = 100

/** workflowId → that workflow's ratings, oldest first. */
export async function loadRatings(): Promise<Record<string, RatingRecord[]>> {
  return (await getStorageDriver().get<Record<string, RatingRecord[]>>(STORAGE_KEYS.ratings)) ?? {}
}

export async function loadRatingsFor(workflowId: string): Promise<RatingRecord[]> {
  return (await loadRatings())[workflowId] ?? []
}

/** The run's LATEST rating, when the user gave one (the engine's clean rule consults it). */
export async function loadRatingForRun(workflowId: string, runId: string): Promise<RatingRecord | undefined> {
  const ratings = (await loadRatingsFor(workflowId)).filter((record) => record.runId === runId)
  return ratings.at(-1)
}

/**
 * Append one rating (capped) and feed the level engine (task 1.3):
 * needs-fix/wrong → the run is unclean → one rung down + streak reset + a
 * `demote` history event; good → the run's pending clean candidate converts
 * AT ONCE (design decision 4: silence needs the 24-hour grace, a spoken
 * verdict does not). The rating itself is the load-bearing write — a failed
 * engine feed is logged, never allowed to lose the user's verdict.
 */
export async function saveRating(record: RatingRecord): Promise<void> {
  await withStoreLock(STORAGE_KEYS.ratings, async () => {
    const ratings = await loadRatings()
    const list = ratings[record.workflowId] ?? []
    list.push(record)
    ratings[record.workflowId] = list.slice(-RATINGS_LIMIT)
    await getStorageDriver().set(STORAGE_KEYS.ratings, ratings)
  })
  try {
    const now = nowIso()
    await applyAutonomy(
      record.workflowId,
      (current) => applyRating(current, record.runId, record.verdict, { ratedAt: record.at, now }),
      now,
    )
  } catch (error) {
    console.error('[bwa] autonomy rating feed failed', error)
  }
}

/*
 * The RUN-FLAG store (add-ratings-and-autonomy, design decision 7): a flag
 * a user set from the side panel or the web app, or that arrived from the
 * server through the heartbeat. Keyed runId → record (one flag per run — a
 * re-flag overwrites, the latest flag wins). A flag can only DEMOTE: the
 * engine feed below never promotes.
 */
export interface RunFlag {
  workflowId: string
  reason?: string
  at: string
  source: 'device' | 'server'
}

/** runId → the run's flag. */
export type RunFlagStore = Record<string, RunFlag>

export async function loadRunFlags(): Promise<RunFlagStore> {
  return (await getStorageDriver().get<RunFlagStore>(STORAGE_KEYS.runFlags)) ?? {}
}

export async function loadRunFlag(runId: string): Promise<RunFlag | undefined> {
  return (await loadRunFlags())[runId]
}

/**
 * Record a flag (device or server) and apply its ONE demotion (design
 * decision 7 — a flag from the web app "can only demote, never promote";
 * at level 0 it stays 0). The flag itself becomes a history event
 * (`flag-demote` for a device flag, `server-flag` for one that arrived
 * through the heartbeat) so the version-history view can explain the drop.
 */
export async function setRunFlag(runId: string, flag: Omit<RunFlag, 'at'> & { at?: string }): Promise<RunFlag> {
  const record: RunFlag = { ...flag, at: flag.at ?? nowIso() }
  await withStoreLock(STORAGE_KEYS.runFlags, async () => {
    const flags = await loadRunFlags()
    flags[runId] = record
    await getStorageDriver().set(STORAGE_KEYS.runFlags, flags)
  })
  try {
    const now = nowIso()
    await applyAutonomy(
      record.workflowId,
      (current) =>
        applyFlagDemotion(
          current,
          {
            runId,
            source: record.source,
            ...(record.reason !== undefined ? { reason: record.reason } : {}),
          },
          now,
        ),
      now,
    )
  } catch (error) {
    console.error('[bwa] autonomy flag feed failed', error)
  }
  return record
}

/*
 * The TEST-CASE store (add-ratings-and-autonomy task 3.2, design decision
 * 5): every failed run and every run rated needs-a-fix/wrong becomes a
 * case — inputs, due time, the version that ran, the outcome facts and what
 * the user said was wrong — that a new version must pass before it can be
 * approved. Keyed workflowId → append-only list, oldest first.
 */
export interface TestCaseRecord {
  /** Stable id `${runId}:${origin}` — the replay-result cache's case half. */
  id: string
  workflowId: string
  /** The run the case was captured from. */
  runId: string
  /** The workflow version that ran (the case replays NEW versions against it). */
  version: number
  createdAt: string
  /** The scheduled occurrence's due time, null for on-demand runs. */
  dueTimeIso: string | null
  /** What produced the case: a terminal failure, or the user's verdict. */
  origin: 'failed-run' | 'needs-fix' | 'wrong'
  /** The honest, user-facing description of what went wrong. */
  problem: string
  /** The run's resolved inputs — the replay runs on exactly these. */
  inputs: Record<string, string>
  /** The outcome facts captured from the run state. */
  outcome: {
    status: string
    failingStepId?: string
    failureCode?: string
    failureMessage?: string
    /** Files the run saved (metadata from the attachment refs; sha256 ONLY when the bytes were available on-device). */
    files?: Array<{ stepId: string; filename: string; mime: string; sizeBytes: number; sha256?: string }>
    /** The values the run extracted/set (the interpreter's `vars`). */
    extractedValues?: Record<string, string>
  }
  expect: {
    /** The replay of a new version must succeed on the same inputs and due time. */
    mustSucceed: boolean
    /** "It should have stopped": the replay must NOT succeed (drops mustSucceed). */
    mustNotSucceed?: boolean
    /** The flagged facts a replay must not reproduce (file fingerprints or the values the user marked wrong). */
    mustNotReproduce?: Array<
      | { kind: 'file-sha256'; stepId: string; sha256: string }
      | { kind: 'file-fingerprint'; stepId: string; filename: string; sizeBytes: number }
      | { kind: 'extracted-value'; key: string; value: string }
    >
  }
  active: boolean
  /** Set on retirement (user action or the 10-case cap); the retirement is recorded, never silent. */
  retiredAt?: string
  retiredReason?: string
}

/** Active cases per workflow (design decision 5: replays must stay bounded). */
export const ACTIVE_TEST_CASE_CAP = 10

/** The recorded reason when the cap auto-retires a case (design decision 5: "that is recorded"). */
export const AUTO_RETIRE_REASON = 'auto-retired: 10-case cap'

/** workflowId → that workflow's test cases, oldest first. */
export async function loadTestCases(): Promise<Record<string, TestCaseRecord[]>> {
  return (await getStorageDriver().get<Record<string, TestCaseRecord[]>>(STORAGE_KEYS.testCases)) ?? {}
}

export async function loadTestCasesFor(workflowId: string): Promise<TestCaseRecord[]> {
  return (await loadTestCases())[workflowId] ?? []
}

/** The workflow's ACTIVE cases — exactly what the approval gate replays (task 4.1). */
export async function loadActiveTestCasesFor(workflowId: string): Promise<TestCaseRecord[]> {
  return (await loadTestCasesFor(workflowId)).filter((record) => record.active)
}

/*
 * File SHA-256 honesty note (deliverable 3.2): the captured BYTES live in
 * the offscreen document's IndexedDB, reachable from the service worker
 * only through message passing — the attachment refs in THIS module carry
 * metadata only (filename, mime, sizeBytes), never bytes or hashes. So the
 * capture records a sha256 ONLY when the caller supplies one (a caller that
 * fetched the bytes and hashed them, e.g. through the offscreen round-trip);
 * otherwise it records the honest fallback fingerprint filename+sizeBytes.
 * NO hash is ever invented here.
 */

/**
 * The pure capture builder (task 3.2): run state + attachment metadata in,
 * `TestCaseRecord` out — no storage. See `captureTestCasesFromRun` for the
 * persisting wrapper. Capture rules (design decision 5):
 * - a FAILED run's case expects the replay to SUCCEED on the same inputs;
 * - a needs-fix/wrong case also expects the run's saved files not to be
 *   reproduced (sha256 when the bytes were available, fingerprint otherwise)
 *   and the user-flagged extracted values not to reappear;
 * - "it should have stopped" flips the case to mustNotSucceed.
 */
export function buildTestCaseFromRun(
  state: RunState,
  opts: CaptureTestCaseOptions & { files: StoredAttachmentRef[] },
): TestCaseRecord {
  const mustNotReproduce: NonNullable<TestCaseRecord['expect']['mustNotReproduce']> = []
  if (opts.origin !== 'failed-run') {
    // Files first (a wrong FILE is the classic wrong), then the values the
    // user marked wrong. Only runs the user RATED get mustNotReproduce — a
    // failed run's case carries no reproduction ban, its expectation is
    // simply "the new version succeeds".
    for (const file of opts.files) {
      const sha256 = opts.fileSha256ByStepId?.[file.stepId]
      mustNotReproduce.push(
        sha256 !== undefined
          ? { kind: 'file-sha256', stepId: file.stepId, sha256 }
          : {
              kind: 'file-fingerprint',
              stepId: file.stepId,
              filename: file.filename,
              sizeBytes: file.sizeBytes,
            },
      )
    }
    for (const key of opts.flaggedValueKeys ?? []) {
      const value = state.vars[key]
      if (value !== undefined) mustNotReproduce.push({ kind: 'extracted-value', key, value })
    }
  }
  const outcome: TestCaseRecord['outcome'] = {
    status: state.status,
    ...(state.failure?.stepId !== undefined ? { failingStepId: state.failure.stepId } : {}),
    ...(state.failure !== undefined
      ? { failureCode: state.failure.code, failureMessage: state.failure.message }
      : {}),
    ...(opts.files.length > 0
      ? {
          files: opts.files.map((file) => ({
            stepId: file.stepId,
            filename: file.filename,
            mime: file.mime,
            sizeBytes: file.sizeBytes,
            ...(opts.fileSha256ByStepId?.[file.stepId] !== undefined
              ? { sha256: opts.fileSha256ByStepId[file.stepId] as string }
              : {}),
          })),
        }
      : {}),
    ...(Object.keys(state.vars).length > 0 ? { extractedValues: { ...state.vars } } : {}),
  }
  const mustNotSucceed = opts.mustNotSucceed === true
  return {
    id: `${state.runId}:${opts.origin}`,
    workflowId: state.workflowId,
    runId: state.runId,
    version: opts.version ?? 0,
    createdAt: opts.now.toISOString(),
    dueTimeIso: state.occurrence?.dueTimeIso ?? null,
    origin: opts.origin,
    problem: opts.problem,
    inputs: { ...state.resolvedInputs },
    outcome,
    expect: {
      mustSucceed: !mustNotSucceed, // "should have stopped" REPLACES the success expectation (design decision 5)
      ...(mustNotSucceed ? { mustNotSucceed: true } : {}),
      ...(mustNotReproduce.length > 0 ? { mustNotReproduce } : {}),
    },
    active: true,
  }
}

export interface CaptureTestCaseOptions {
  origin: 'failed-run' | 'needs-fix' | 'wrong'
  problem: string
  now: Date
  /** The version that ran; falls back to the record's active (else newest) version. */
  version?: number
  /** The vars (extracted values) the user marked wrong → mustNotReproduce entries. */
  flaggedValueKeys?: string[]
  /** "It should have stopped": the replay must NOT succeed; drops mustSucceed. */
  mustNotSucceed?: boolean
  /** stepId → SHA-256, supplied ONLY when the bytes were actually available on-device (never invented). */
  fileSha256ByStepId?: Record<string, string>
}

/** The version a run executed, best effort from the workflow store (RunState does not carry it). */
async function versionOfRun(workflowId: string): Promise<number> {
  const record = await loadWorkflowRecord(workflowId)
  if (record === undefined) return 0
  return record.activeVersion ?? newestVersionOf(record) ?? 0
}

/**
 * Capture one run as a test case and persist it under the 10-active-case
 * cap (design decision 5). The composed facts: resolved inputs, due time,
 * outcome facts, and the kept attachment metadata (`loadStoredAttachments`)
 * for the files the run saved.
 */
export async function captureTestCasesFromRun(state: RunState, opts: CaptureTestCaseOptions): Promise<TestCaseRecord> {
  const files = await loadStoredAttachments(state.runId)
  const version = opts.version ?? (await versionOfRun(state.workflowId))
  const record = buildTestCaseFromRun(state, { ...opts, version, files })
  await saveTestCase(record)
  return record
}

/**
 * Append one test case under the cap (design decision 5): at most
 * {@link ACTIVE_TEST_CASE_CAP} ACTIVE cases per workflow — adding one more
 * auto-retires the OLDEST active case that is KNOWN TO PASS (its latest
 * cached replay result says `pass`), with the recorded reason
 * {@link AUTO_RETIRE_REASON}. A failing case is NEVER auto-retired: it is
 * the one blocking approval on purpose, and dropping it silently would
 * weaken the gate. If no active case is known to pass, the workflow
 * temporarily holds cap+1 active cases until the next gate run produces a
 * verdict — honest and bounded beats silently dropping a blocker.
 *
 * Re-capture of the same run with the same origin is a no-op (the stable
 * id): recovery can re-record a terminal state, and that must not double
 * the case.
 */
export async function saveTestCase(record: TestCaseRecord): Promise<TestCaseRecord> {
  return withStoreLock(STORAGE_KEYS.testCases, async () => {
    const cases = await loadTestCases()
    const list = cases[record.workflowId] ?? []
    const existing = list.find((candidate) => candidate.id === record.id)
    if (existing !== undefined) return existing
    list.push(record)

    const active = list.filter((candidate) => candidate.active)
    if (active.length > ACTIVE_TEST_CASE_CAP) {
      // Latest verdict per case across versions — the most recent thing the
      // device knows about the case (the cache is written by the approval
      // gate, task 3.3/4.1).
      const latestPass = new Map<string, string>()
      for (const result of Object.values(await loadCaseReplayResults())) {
        if (result.status !== 'pass') continue
        const at = latestPass.get(result.caseId)
        if (at === undefined || result.at > at) latestPass.set(result.caseId, result.at)
      }
      for (const candidate of active) {
        if (candidate.id === record.id) continue // never auto-retire the case being added
        if (!latestPass.has(candidate.id)) continue // only retire what is KNOWN to pass
        candidate.active = false
        candidate.retiredAt = record.createdAt
        candidate.retiredReason = AUTO_RETIRE_REASON
        break // one retirement restores the cap
      }
    }

    cases[record.workflowId] = list
    await getStorageDriver().set(STORAGE_KEYS.testCases, cases)
    return record
  })
}

/**
 * The user's EXPLICIT retirement (task 4.1 — e.g. "site no longer lists
 * 2024"): flips the case inactive and records the moment + reason. Returns
 * the retired record, or undefined when there was no such active case.
 */
export async function retireTestCase(
  workflowId: string,
  caseId: string,
  reason: string,
  at?: string,
): Promise<TestCaseRecord | undefined> {
  return withStoreLock(STORAGE_KEYS.testCases, async () => {
    const cases = await loadTestCases()
    const list = cases[workflowId] ?? []
    const found = list.find((candidate) => candidate.id === caseId && candidate.active)
    if (found === undefined) return undefined
    found.active = false
    found.retiredAt = at ?? nowIso()
    found.retiredReason = reason
    await getStorageDriver().set(STORAGE_KEYS.testCases, cases)
    return found
  })
}

/*
 * The CASE-REPLAY-RESULT cache (task 3.3, design decisions 5/6): the
 * approval gate's verdict per (version, caseId) pair, so reopening the
 * approval screen does not replay an already-answered pair again. Keyed by
 * the composite `caseResultKey` — a flat map with JSON-safe string keys (the
 * JSON caveat makes per-version nesting of NUMERIC keys come back as
 * strings anyway; the composite key makes that explicit).
 */
export interface CaseReplayResult {
  caseId: string
  version: number
  status: 'pass' | 'fail'
  detail?: string
  at: string
}

/** The cache key for one (version, case) pair. */
export function caseResultKey(version: number, caseId: string): string {
  return `${version}:${caseId}`
}

export async function loadCaseReplayResults(): Promise<Record<string, CaseReplayResult>> {
  return (await getStorageDriver().get<Record<string, CaseReplayResult>>(STORAGE_KEYS.caseReplayResults)) ?? {}
}

export async function loadCaseReplayResult(version: number, caseId: string): Promise<CaseReplayResult | undefined> {
  return (await loadCaseReplayResults())[caseResultKey(version, caseId)]
}

/** Every cached verdict for one case across versions (the cap's "known to pass" lookup). */
export async function loadCaseReplayResultsForCase(caseId: string): Promise<CaseReplayResult[]> {
  return Object.values(await loadCaseReplayResults()).filter((result) => result.caseId === caseId)
}

/** Cache one replay verdict for its (version, case) pair. */
export async function saveCaseReplayResult(result: CaseReplayResult): Promise<void> {
  await withStoreLock(STORAGE_KEYS.caseReplayResults, async () => {
    const results = await loadCaseReplayResults()
    results[caseResultKey(result.version, result.caseId)] = result
    await getStorageDriver().set(STORAGE_KEYS.caseReplayResults, results)
  })
}

/** A version lost its approval chance: its cached verdicts die (a replay against it starts fresh next time). */
export async function clearCaseReplayResultsForVersion(version: number): Promise<void> {
  await withStoreLock(STORAGE_KEYS.caseReplayResults, async () => {
    const results = await loadCaseReplayResults()
    const prefix = `${version}:`
    let removed = false
    for (const key of Object.keys(results)) {
      if (key.startsWith(prefix)) {
        delete results[key]
        removed = true
      }
    }
    if (removed) await getStorageDriver().set(STORAGE_KEYS.caseReplayResults, results)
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

export async function isEarlyCheckOff(workflowId: string): Promise<boolean> {
  return ((await getStorageDriver().get<Record<string, true>>(STORAGE_KEYS.earlyCheckOff)) ?? {})[workflowId] === true
}

/** A choice about this device, not part of the workflow: switching it makes no new version. */
export async function setEarlyCheckOff(workflowId: string, off: boolean): Promise<void> {
  await withStoreLock(STORAGE_KEYS.earlyCheckOff, async () => {
    const stored = (await getStorageDriver().get<Record<string, true>>(STORAGE_KEYS.earlyCheckOff)) ?? {}
    if (off) stored[workflowId] = true
    else delete stored[workflowId]
    await getStorageDriver().set(STORAGE_KEYS.earlyCheckOff, stored)
  })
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
export async function recordDownloadMethod(
  siteKey: string,
  targetSignature: string,
  method: DownloadMethodRecord['method'],
): Promise<void> {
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
  await getStorageDriver().set(STORAGE_KEYS.killSwitch, {
    engagedAt: nowIso(),
  } satisfies KillSwitchState)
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
export function mergeAwaySummaries(
  previous: AwaySummary | null,
  items: AwaySummaryItem[],
  generatedAt: string,
): AwaySummary {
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
  /** Development setting (add-ai-led-building): the AI leads the building. Off until the owner has tried it. */
  ledBuilding?: boolean
  /** Which AI builds and repairs, once the user chose in Settings, "Advanced"; absent: see drafting/aiChoice.ts. */
  aiChoice?: 'hosted' | 'anthropic' | 'google'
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
   * Run-flag acknowledgement ledger (add-ratings-and-autonomy task 5.4,
   * design decision 7 — MINIMAL ADDITIVE settings field for the flag-ack
   * plumbing): uuids of heartbeat `pendingFlags` that were APPLIED on this
   * device and await their acknowledgement. The NEXT beat's request carries
   * them as `acknowledgedFlagIds` and a successful contact clears them — the
   * backend re-lists flags until acked, the same re-delivery semantics as
   * withdrawals. Persisted so a service-worker death between apply and ack
   * cannot double-apply a flag (a re-applied flag would demote twice).
   */
  pendingFlagAcks?: string[]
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
  /**
   * add-billing (task 4.2): a RUNTIME plan answer the device could not show
   * at a choice click — a Watch batch's change lines refused at ingest, or
   * an attachment upload refused (`402 plan-required`). The panel surfaces
   * the upgrade prompt once from this record; it clears when a later
   * contact grants the entitlement (`savePlanCache`) or the user upgrades
   * and the panel re-reads the plan.
   */
  planUpgradeNotice?: { entitlement: PlanEntitlementName; at: string }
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

/* ------------------------------------------------------------------ */
/* The plan cache (add-billing tasks 4.1/4.2)                           */
/* ------------------------------------------------------------------ */

/*
 * The device's last-known plan + server-feature entitlements, persisted
 * from EACH heartbeat contact's reply ("the device learns its plan at each
 * contact" — device-sync spec) and read by the side panel for the plan line
 * and the upgrade prompts. Limits HOLD OFFLINE: with the backend
 * unreachable the cached values are still shown and still gate the server
 * features' prompts (billing spec "Limits hold offline") — local runs are
 * never gated by any of this.
 *
 * PAIRING IS THE SWITCH (local-only mode): an unpaired device makes no
 * backend calls, so `loadPlan` answers `paired: false` and EVERY consumer —
 * the plan line, all four prompts, the backup gate — goes inert. The cached
 * record also carries the deviceId it was saved under: a cache left over
 * from a previous pairing never shows for a new one (a re-paired device
 * reads the honest `free`/all-off default until its first contact refreshes
 * the cache).
 */

/** The paired-but-never-heartbeated default (honest: nothing granted yet). Local runs are never gated, so nothing blocks. */
export const FREE_PLAN: PlanName = 'free'
export const NO_ENTITLEMENTS: PlanEntitlements = {
  emailNotices: false,
  backup: false,
  attachments: false,
  watchEmails: false,
  hostedAi: false,
}

/** The persisted cache record (`STORAGE_KEYS.planCache`). */
export interface PlanCache {
  /** The pairing the cache belongs to — a mismatching (re-paired) deviceId ignores it. */
  deviceId: string
  plan: PlanName
  entitlements: PlanEntitlements
  /** When the contact that carried these values succeeded (ISO). */
  at: string
  /**
   * add-hosted-ai-drafting (task 3.1): whether the backend reported the
   * HOSTED drafting route as switched on (`AI_VENDOR` set). Optional —
   * absent from caches written before the field existed and when a lagging
   * backend omitted it (the previous value is then kept as is).
   */
  hostedAiAvailable?: boolean
  /**
   * add-guided-builder (task 4.4): the account's hosted-AI trial snapshot
   * for the builder's route picker ("your first workflow is free" /
   * "in progress, <cost> used" / "used"). Optional the same way — a
   * lagging backend's omission keeps the previous value as is.
   */
  trial?: { state: 'unused' | 'in-progress' | 'used'; costUsd: number }
}

/** What the panel and the gates read: the pairing state + the effective plan/entitlements. */
export interface ResolvedPlan {
  paired: boolean
  /**
   * True only when a cache from THIS pairing exists (a contact answered).
   * Before the first contact the plan is UNKNOWN: display falls back to the
   * free default, but the local skip-the-call gates must not treat unknown
   * as "no" — they let the backend decide (a 402 then teaches the cache).
   */
  known: boolean
  plan: PlanName
  entitlements: PlanEntitlements
  /**
   * add-hosted-ai-drafting (task 3.1): whether the hosted route picker
   * entry may SHOW. The teaching-loop spec offers the route to every user
   * ("Included with Solo"), and the picker hides it ONLY on a KNOWN
   * backend answer of false (AI_VENDOR unset) — unknown (unpaired, or
   * never heartbeated) stays visible, with the relay's `503
   * hosted-ai-off` as the honest backstop.
   */
  hostedAiAvailable: boolean
  /**
   * add-guided-builder (task 4.4): the trial snapshot, when a matching
   * cache carried it. Undefined = unknown (unpaired, never heartbeated, or
   * a lagging backend) — the panel then renders the honest unknown line
   * rather than guessing a state.
   */
  trial?: { state: 'unused' | 'in-progress' | 'used'; costUsd: number }
}

/**
 * Pure resolution (unit-pinned): unpaired → NO plan at all (inert consumers);
 * paired without a matching cache → the honest `free`/all-off default
 * (corrected at the first heartbeat — with enforcement off the backend
 * reports the full set, so the free default never outlives the first
 * contact). `hostedAiAvailable` follows the route-visibility rule above:
 * only a cache that says false hides the route.
 */
export function resolvePlan(settings: DeviceSettings, cache: PlanCache | undefined): ResolvedPlan {
  if (!isPairedSettings(settings))
    return {
      paired: false,
      known: false,
      plan: FREE_PLAN,
      entitlements: NO_ENTITLEMENTS,
      hostedAiAvailable: true,
    }
  const valid = cache !== undefined && cache.deviceId === settings.deviceId
  return {
    paired: true,
    known: valid,
    plan: valid ? cache.plan : FREE_PLAN,
    entitlements: valid ? cache.entitlements : NO_ENTITLEMENTS,
    // Only a matching cache that explicitly says false hides the route.
    hostedAiAvailable: !(valid && cache.hostedAiAvailable === false),
    // Trial snapshot (add-guided-builder 4.4): only a matching cache that
    // carried it (a stale pairing's cache never shows for a new one).
    ...(valid && cache.trial !== undefined ? { trial: cache.trial } : {}),
  }
}

/** The effective plan for this device, from storage (the panel's poll reads this). */
export async function loadPlan(): Promise<ResolvedPlan> {
  const [settings, cache] = await Promise.all([
    loadSettings(),
    getStorageDriver().get<PlanCache>(STORAGE_KEYS.planCache),
  ])
  return resolvePlan(settings, cache)
}

/**
 * Persist one contact's answer. Called from the heartbeat's success path —
 * the ONLY writer. A returned entitlement that came back TRUE clears a
 * recorded upgrade notice for it (the "Upgrade reaches the device"
 * scenario: the prompt disappears at the same contact that grants it).
 * `extras.hostedAiAvailable` (add-hosted-ai-drafting task 3.1) rides along
 * when the contact carried the route flag; an absent flag keeps the
 * cached value as is.
 */
export async function savePlanCache(
  deviceId: string,
  plan: PlanName,
  entitlements: PlanEntitlements,
  at: string,
  extras: { hostedAiAvailable?: boolean; trial?: { state: 'unused' | 'in-progress' | 'used'; costUsd: number } } = {},
): Promise<void> {
  const existing = await getStorageDriver().get<PlanCache>(STORAGE_KEYS.planCache)
  const hostedAiAvailable =
    extras.hostedAiAvailable !== undefined ? extras.hostedAiAvailable : (existing?.hostedAiAvailable ?? undefined)
  // Trial (add-guided-builder 4.4): same keep-as-is rule — an omission from
  // a lagging backend never blanks the cached snapshot.
  const trial = extras.trial !== undefined ? extras.trial : existing?.trial
  await getStorageDriver().set(STORAGE_KEYS.planCache, {
    deviceId,
    plan,
    entitlements,
    at,
    ...(hostedAiAvailable !== undefined ? { hostedAiAvailable } : {}),
    ...(trial !== undefined ? { trial } : {}),
  } satisfies PlanCache)
  const cleared: PlanEntitlementName[] = []
  const notice = (await loadSettings()).planUpgradeNotice
  if (notice !== undefined && entitlements[notice.entitlement] === true) cleared.push(notice.entitlement)
  if (cleared.length > 0) await updateSettings({ planUpgradeNotice: undefined })
}

/** Remove the cache (a pairing teardown on the loops' 401/410 paths). */
export async function clearPlanCache(): Promise<void> {
  await getStorageDriver().remove(STORAGE_KEYS.planCache)
}

/**
 * Patch ONE entitlement in the cached record (add-billing task 4.2): a
 * runtime 402 plan-required answer is a contact answer about that feature —
 * the cache learns `false` from it so the local gate skips the call until a
 * later contact corrects the value. A cache that does not match the current
 * pairing (or does not exist) is left alone: one 402 never invents a whole
 * cache (the other entitlements would be guesses).
 */
export async function patchPlanEntitlement(entitlement: PlanEntitlementName, value: boolean): Promise<void> {
  await withStoreLock(STORAGE_KEYS.planCache, async () => {
    const [settings, cache] = await Promise.all([
      loadSettings(),
      getStorageDriver().get<PlanCache>(STORAGE_KEYS.planCache),
    ])
    if (!isPairedSettings(settings) || cache === undefined || cache.deviceId !== settings.deviceId) return
    if (cache.entitlements[entitlement] === value) return
    await getStorageDriver().set(STORAGE_KEYS.planCache, {
      ...cache,
      entitlements: { ...cache.entitlements, [entitlement]: value },
    } satisfies PlanCache)
  })
}

/**
 * The settings mirror of a RUNTIME plan answer (add-billing task 4.2): when
 * a 402 plan-required arrives outside a choice click (a Watch batch's
 * change lines refused at ingest, an attachment upload refused), the device
 * records the answer once so the panel can surface the upgrade prompt it
 * could not show at the (already past) choice point. Written only when not
 * already recorded for the same entitlement ("surface once"); cleared when
 * a later contact grants the entitlement (savePlanCache) or by
 * `clearPlanUpgradeNotice`.
 */
export async function recordPlanUpgradeNotice(entitlement: PlanEntitlementName, at: string): Promise<void> {
  await withStoreLock(STORAGE_KEYS.settings, async () => {
    const settings = await loadSettings()
    if (settings.planUpgradeNotice?.entitlement === entitlement) return // already surfaced
    await getStorageDriver().set(STORAGE_KEYS.settings, {
      ...settings,
      planUpgradeNotice: { entitlement, at },
    })
  })
}

/** Forget a recorded runtime plan answer (used when the entitlement returns). */
export async function clearPlanUpgradeNotice(): Promise<void> {
  await updateSettings({ planUpgradeNotice: undefined })
}
