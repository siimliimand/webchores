/**
 * The runtime message protocol (task 4.1).
 *
 * Pure types plus `isMessage` guards — NO runtime dependencies, importable
 * from every context (service worker, side panel, content script) and from
 * pure-Node unit tests. Wire formats here are the contract for task groups
 * 5–8: the runner host implements the background handlers, the side panel
 * sends panel requests, the chrome PageAdapter (4.7) speaks the content
 * command set.
 *
 * Envelope: every message is the JSON object itself, discriminated by its
 * `type` field. Replies ride the request's `sendResponse` promise channel;
 * the reply unions exist so both ends can type their `sendMessage` result.
 * Guards only check the discriminator — payload validation happens in the
 * handler (workflow docs additionally through `validateWorkflow`).
 */

import type { StepLogEntry, WaitCheck, PlainEvent, ReadResult, RunState, WaitOutcome, Locator } from '@bwa/interpreter'
import type { InputType, RecordingDocument, Target, WorkflowDocument } from '@bwa/workflow-schema'
import type { RecorderFrameToBackground } from '../recorder/messages'
import type { AwaySummary, QueueEntry, RunRecord } from './stores'

/* ------------------------------------------------------------------ */
/* Panel → Background                                                  */
/* ------------------------------------------------------------------ */

/** Everything the side panel can ask the service worker to do. */
export type PanelToBackground =
  | { type: 'ping' }
  | { type: 'list-workflows' }
  | { type: 'approve-version'; workflowId: string; version: number }
  | { type: 'decline-version'; workflowId: string; version: number }
  /** `doc` arrives untrusted; the background validates it (task 4.4). */
  | { type: 'import-workflow'; doc: WorkflowDocument }
  /**
   * Fetch the stored document for EXPORT (task 1.3 of add-store-thin-build):
   * the panel saves the reply's `doc` verbatim as a JSON file. `version`
   * absent → the background picks the active version, else the newest.
   */
  | { type: 'export-workflow'; workflowId: string; version?: number }
  | { type: 'schedule-version'; workflowId: string; version: number }
  | { type: 'unschedule-version'; workflowId: string; version: number }
  /**
   * Restore an earlier version as the active one (task 2.3 of
   * add-version-history-and-diff): the store's `restoreVersion` — refused
   * with `restore-without-approval` when the version has no approval record
   * on this device, which the panel answers by opening its approval screen
   * instead. Answered by the shared `OperationResult` envelope.
   */
  | { type: 'restore-version'; workflowId: string; version: number }
  | { type: 'engage-kill-switch' }
  | { type: 'release-kill-switch' }
  /**
   * Stop one waiting, queued or held run (add-waiting-run-stop): the
   * terminal `stopped-by-user`, reported like any terminal state. The reply
   * is `ok: false` when the run is neither waiting nor queued anymore — a
   * stale Stop click, never an error surface.
   */
  | { type: 'stop-run'; runId: string }
  /** Bring the automation window forward for this site's sign-in (task 6.3). */
  | { type: 'bring-window-forward'; site?: string }
  /**
   * Run on demand (task 3.4, design decision 5): `inputs` carries the
   * on-demand form's explicit values (unset inputs keep their defaults);
   * `rerun: true` is the CONFIRMED "Fetch again" answer after the panel
   * asked "Already fetched on …" — the run bypasses only its own succeeded
   * key and is recorded `rerun`. Both fields OPTIONAL (the plain Run now
   * sends neither).
   */
  | { type: 'run-on-demand'; workflowId: string; inputs?: Record<string, string>; rerun?: boolean }
  /** Resume a paused schedule (task 3.3): clears the pause, sets `enabledAt`. */
  | { type: 'resume-schedule'; workflowId: string }
  /** Per-workflow success-notice toggle (task 6.1). */
  | { type: 'set-success-notices'; workflowId: string; enabled: boolean }
  /**
   * The schedule owner for the approval screen (task 5.2, design decision
   * 8): asks the backend who owns this workflow's schedule right now.
   */
  | { type: 'get-schedule-owner'; workflowId: string }
  /** The user dismissed the device notices (withdrawals / pauses). */
  | { type: 'dismiss-device-notices' }
  /** Returns everything the side panel renders (see `StatusSnapshot`). */
  | { type: 'get-status' }
  /** Exchange the web app's one-time pairing code for a device token (task 8.3). */
  | { type: 'pair-device'; code: string }
  /** Flush the result outbox immediately (the paired section's "Sync now"). */
  | { type: 'sync-now' }
  /** The device's pairing/delivery state for the Account section (task 8.3). */
  | { type: 'get-delivery-status' }
  /** Restore every backed-up workflow as unapproved drafts (task 9.13, paired only). */
  | { type: 'restore-from-backup' }
  /** Fetch one run's step log from run history (the away summary's item expansion, task 2.3). */
  | { type: 'get-run-log'; runId: string }
  /** The user opened the away summary — `seen` flips, the badge mark clears (task 2.3). */
  | { type: 'mark-away-summary-seen' }
  /* ---------------------------------------------------------------- */
  /* Recorder (tasks 2.1/2.6/2.8/2.9/2.10 + 4.x of add-recorder)       */
  /* ---------------------------------------------------------------- */
  /**
   * Start a recording session on a granted origin. `workflowId` pins an
   * existing lineage (re-record replaces); absent → a fresh lineage id is
   * minted. `origin` is a bare hostname (the recording's `domains` entry).
   */
  | { type: 'recorder-start'; workflowId?: string; name: string; origin: string }
  /** Stop capture and save the recording (an empty recording is valid). */
  | { type: 'recorder-stop' }
  /** Throw the live recording away (scripts unregistered, mappings dropped). */
  | { type: 'recorder-cancel' }
  /** The recorder-list rows (one per stored recording). */
  | { type: 'recorder-list' }
  /** One recording document, for the review/inspect view. */
  | { type: 'recorder-get'; workflowId: string }
  /** Review-time step edit: note (2.6), effect answer (3.1), input marking (2.8). */
  | { type: 'recorder-update-step'; workflowId: string; stepId: string; update: RecorderStepUpdate }
  /** One masked screenshot for an ambiguous step (task 2.9). */
  | { type: 'recorder-request-screenshot'; workflowId: string; stepId: string }
  /** Create the draft workflow version from a recording (task 4.3). */
  | { type: 'recorder-create-draft'; workflowId: string; name?: string }
  /** Replay a recording as an on-demand run (task 4.1, design 8). */
  | { type: 'recorder-replay'; workflowId: string }
  /** Delete a recording (+ its device-only mappings) without touching the workflow. */
  | { type: 'recorder-delete'; workflowId: string }

/* ------------------------------------------------------------------ */
/* Background → Panel replies (typed per request)                      */
/* ------------------------------------------------------------------ */

/** Acknowledgement shape shared by the simple toggle-style requests. */
export interface OperationResult {
  type: 'operation-result'
  /** The `type` of the request this reply answers. */
  request: PanelToBackground['type']
  ok: boolean
  error?: string
}

/** Approval / decline outcome (design.md decision 8: permissions requested in the click). */
export interface ApprovalResultReply {
  type: 'approval-result'
  workflowId: string
  version: number
  outcome: 'approved' | 'declined'
  ok: boolean
  error?: string
}

/** Result of an `import-workflow` request (validation runs before storing). */
export interface ImportResultReply {
  type: 'import-result'
  ok: boolean
  workflowId?: string
  version?: number
  errors?: string[]
}

/**
 * Result of an `export-workflow` request (task 1.3 of add-store-thin-build):
 * `doc` is the STORED document verbatim — the file the panel writes must
 * round-trip byte-stable at the JSON-data level (workflow-schema spec:
 * "Workflows are portable files"), so the background re-serialises nothing.
 * `version` names the exported version (resolved active-or-newest when the
 * request omitted it) so the panel can derive the `<id>.v<n>.json` filename.
 */
export interface ExportWorkflowReply {
  type: 'export-workflow-result'
  ok: boolean
  workflowId: string
  version?: number
  doc?: WorkflowDocument
  error?: string
}

/** `run-on-demand` acknowledgement; the run itself then appears in the queue. */
export interface RunAcceptedReply {
  type: 'run-accepted'
  ok: boolean
  runId?: string
  error?: string
}

/**
 * The device's pairing + delivery state, for the panel's Account section
 * (task 8.3). `paired` mirrors the stored credentials (a device token is
 * stored and was not revoked); the sync fields carry the flush loop's last
 * attempt honestly. The task-9.13 sync error fields carry the schedule-
 * registration and backup push loops' last failures the same way — a
 * silently-failed schedule sync means missed-run protection is dormant, so
 * the panel must show it.
 */
export interface DeliveryStatus {
  paired: boolean
  /** The backend-assigned device id, when paired. */
  deviceId?: string
  /** Last successful ingest (ISO); null when nothing was ever delivered. */
  lastSyncAt: string | null
  /** The last flush failure's honest text; null when the last attempt was fine. */
  lastSyncError: string | null
  /** Outbox entries currently waiting for delivery. */
  pendingCount: number
  /** The schedule-registration sync's last failure; null when fine or never attempted. */
  schedulesSyncError: string | null
  /** The account-backup push's last failure; null when fine or never attempted. */
  backupSyncError: string | null
  /**
   * add-account-data-rights: true when the backend answered
   * `410 account-deleted` for this device's token — the account was deleted,
   * the pairing is cleared, and every local workflow keeps running.
   */
  accountDeleted: boolean
  /** Whether the panel has already shown the one-time deletion notice (the persisted settings flag). */
  accountDeletedNoticeSeen: boolean
}

export interface DeliveryStatusReply {
  type: 'delivery-status'
  status: DeliveryStatus
}

/**
 * Result of a `restore-from-backup` request (task 9.13): `restored` counts
 * DISTINCT workflows imported as unapproved drafts; `messages` carries the
 * honest summary line plus any per-version validation skips; `error` is set
 * when nothing was restored (unpaired, backend unreachable).
 */
export interface RestoreResultReply {
  type: 'restore-result'
  ok: boolean
  restored?: number
  messages?: string[]
  error?: string
}

/**
 * One run's step log, fetched from run history (`get-run-log`, task 2.3 of
 * add-offline-aware-scheduling): the away summary's items link here because
 * the panel has no run-detail page. `found` is false when no history record
 * carries the runId (capped history, unknown id).
 */
export interface RunLogReply {
  type: 'run-log'
  runId: string
  found: boolean
  /** The full per-step log (empty when not found). NEVER page content (task 8.1). */
  log: StepLogEntry[]
}

/** One workflow with its versions, approval state and schedule flags. */
export interface WorkflowStatusEntry {
  id: string
  name: string
  activeVersion: number | null
  versions: Array<{
    version: number
    importedAt: string
    approved: boolean
    approvedAt?: string
    /** Origins + optional permissions the approval requested (decision 8). */
    requestedOrigins: string[]
    requestedOptionalPermissions: string[]
    scheduled: boolean
    active: boolean
  }>
  /**
   * Task 3.3 (design decision 7): the workflow's schedule is paused after a
   * `pause_and_notify` failure — the panel shows the paused state and a
   * Resume action. OPTIONAL (additive-field convention) so literals built
   * by older tests / fixtures may omit it.
   */
  schedulePaused?: boolean
  /**
   * Task 6.1: true when the user turned success notices ON for this
   * workflow (they then flow for every success). OPTIONAL, same convention.
   */
  successNotices?: boolean
  /**
   * add-email-file-attachments (task 3.3, file-capture "a missing attachment
   * is explained"): present ONLY when the workflow's active version attaches
   * a file AND the device is NOT paired — the attachment needs the paired
   * backend, so the panel says why the file will not be emailed and where it
   * is. `filename` names the saved file when a run log carries the skip
   * note; absent → the panel says "the file". OPTIONAL (additive-field
   * convention) so older snapshot literals keep compiling.
   */
  unpairedAttachment?: { filename?: string }
}

/* ------------------------------------------------------------------ */
/* Recorder replies (tasks 2.1/2.6–2.10 + 4.x of add-recorder)         */
/* ------------------------------------------------------------------ */

/**
 * One review-time step edit (the `recorder-update-step` payload). `note` of
 * '' clears the note; `markInput: null` clears a previous marking; `markInput`
 * with a name declares/updates the typed input (task 2.8).
 */
export interface RecorderStepUpdate {
  note?: string
  effectAnswer?: 'changes' | 'show-only'
  markInput?: { name: string; type: InputType } | null
}

/** `recorder-start` reply. `recordingId` equals `workflowId` (one recording per lineage). */
export interface RecorderStartResultReply {
  type: 'recorder-start-result'
  ok: boolean
  recordingId?: string
  workflowId?: string
  error?: string
}

/** `recorder-stop` reply: the recording's lineage id when it saved. */
export interface RecorderStopResultReply {
  type: 'recorder-stop-result'
  ok: boolean
  workflowId?: string
  error?: string
}

/** One `recorder-list` row: what the recorder list renders. */
export interface RecorderListRow {
  workflowId: string
  name: string
  capturedAt: string
  domains: string[]
  stepCount: number
  /** True when capture suspended for a sign-in during this recording (design 10). */
  signInSuspended: boolean
  /** True when a draft workflow (any version) already exists for this lineage. */
  hasDraft: boolean
}

/** `recorder-list` reply. */
export interface RecorderListReply {
  type: 'recorder-list-result'
  recordings: RecorderListRow[]
}

/** `recorder-get` reply: the recording document, or `found: false` when absent. */
export interface RecorderDetailReply {
  type: 'recorder-detail'
  found: boolean
  recording: RecordingDocument | null
}

/** `recorder-create-draft` reply (task 4.3). */
export interface RecorderDraftResultReply {
  type: 'recorder-draft-result'
  ok: boolean
  workflowId?: string
  version?: number
  errors?: string[]
}

/** `recorder-replay` reply (task 4.1): the queued run's id when accepted. */
export interface RecorderReplayResultReply {
  type: 'recorder-replay-result'
  ok: boolean
  runId?: string
  error?: string
}

/** Toolbar badge as the side panel should render it. */
export interface BadgeState {
  text: string | null
  color: string | null
  title: string | null
}

/**
 * Everything the side panel renders in one reply (`get-status`):
 * workflows with versions + approval state + scheduled flag, the active run,
 * waiting runs, queued runs, the kill-switch hold flag, the last run per
 * workflow and the badge state.
 */
/** An open sign-in request, keyed by site (task 6.2). */
export interface SignInRequestStatus {
  /** The site key (registrable domain) the request is open for. */
  site: string
  /** When the request was first raised (ISO). */
  openedAt: string
  /** How many waiting runs are joined to this request right now. */
  waitingRunCount: number
  /** What raised it: a waiting run or the early session check. */
  source: 'run' | 'early-check'
}

export interface StatusSnapshot {
  workflows: WorkflowStatusEntry[]
  activeRun: RunState | null
  waitingRuns: RunState[]
  queuedRuns: QueueEntry[]
  /** Open sign-in requests, oldest first (task 6.2). */
  signInRequests: SignInRequestStatus[]
  /** True while the kill switch is engaged (device on hold). */
  held: boolean
  /** Workflow id → most recent recorded run (from run history). */
  lastRunPerWorkflow: Record<string, RunRecord>
  /**
   * The away summary ("While your computer was off", task 2.3 of
   * add-offline-aware-scheduling): the last away period's processed
   * occurrences with their `seen` flag; null when none was ever recorded.
   * Built on the device — present unpaired too.
   */
  awaySummary: AwaySummary | null
  /**
   * Device notices (tasks 3.3/5.2 of harden-run-correctness): schedule
   * pauses and ownership withdrawals, oldest first, until the user
   * dismisses them. OPTIONAL (additive-field convention).
   */
  deviceNotices?: DeviceNotice[]
  /**
   * The live recording session (tasks 2.1/2.10 of add-recorder); null when
   * idle. The panel renders the REC state and the suspension from it.
   * OPTIONAL (additive-field convention): the snapshot builder always
   * provides it, but literals built by older tests / external fixtures may
   * omit it — readers null-coalesce.
   */
  recorderSession?: RecorderSessionStatus | null
  badge: BadgeState
}

/** One device notice as the panel lists it (task 3.3/5.2). */
export type DeviceNotice = import('./stores').DeviceNotice

/**
 * The schedule-owner answer for the approval screen (task 5.2, design
 * decision 8): `ownedHere` is true when no live schedule owner exists, the
 * backend could not be asked, or the owner IS this device — the screen
 * stays silent in all three. Only a foreign owner with a known name
 * produces the "This workflow is scheduled on <device>; approving moves it
 * here" line.
 */
export interface ScheduleOwnerReply {
  type: 'schedule-owner'
  workflowId: string
  ownedHere: boolean
  /** The owning device's name, when one exists and it is not this device. */
  deviceName?: string
  /** Honest failure text (backend unreachable); the screen stays silent. */
  error?: string
}

/** The live recording session as the side panel renders it (task 2.1). */
export interface RecorderSessionStatus {
  workflowId: string
  name: string
  origin: string
  startedAt: string
  status: 'recording' | 'suspended-sign-in'
  /** Steps recorded so far (write-through per step). */
  stepCount: number
}

export interface StatusReply {
  type: 'status'
  snapshot: StatusSnapshot
}

/** Stub reply used until a handler is implemented (task groups 5–8). */
export interface NotImplementedReply {
  type: 'not-implemented'
  /** The request `type` that had no handler. */
  request: string
}

export interface PingReply {
  type: 'pong'
  at: string
}

/** Reply map: request `type` → the reply the handler must produce. */
export interface BackgroundToPanelMap {
  ping: PingReply
  'list-workflows': { type: 'workflow-list'; workflows: WorkflowStatusEntry[] }
  'approve-version': ApprovalResultReply
  'decline-version': ApprovalResultReply
  'import-workflow': ImportResultReply
  'export-workflow': ExportWorkflowReply
  'schedule-version': OperationResult
  'unschedule-version': OperationResult
  'restore-version': OperationResult
  'engage-kill-switch': OperationResult
  'release-kill-switch': OperationResult
  'stop-run': OperationResult
  'run-on-demand': RunAcceptedReply
  'resume-schedule': OperationResult
  'set-success-notices': OperationResult
  'get-schedule-owner': ScheduleOwnerReply
  'dismiss-device-notices': OperationResult
  'get-status': StatusReply
  'pair-device': OperationResult
  'sync-now': OperationResult
  'get-delivery-status': DeliveryStatusReply
  'restore-from-backup': RestoreResultReply
  'get-run-log': RunLogReply
  'mark-away-summary-seen': OperationResult
  'recorder-start': RecorderStartResultReply
  'recorder-stop': RecorderStopResultReply
  'recorder-cancel': OperationResult
  'recorder-list': RecorderListReply
  'recorder-get': RecorderDetailReply
  'recorder-update-step': OperationResult
  'recorder-request-screenshot': OperationResult
  'recorder-create-draft': RecorderDraftResultReply
  'recorder-replay': RecorderReplayResultReply
  'recorder-delete': OperationResult
}

export type BackgroundToPanel = BackgroundToPanelMap[keyof BackgroundToPanelMap] | NotImplementedReply

/* ------------------------------------------------------------------ */
/* Background ↔ Content script (the adapter command set, task 4.7)     */
/* ------------------------------------------------------------------ */

/**
 * Commands the background's PageAdapter sends into the run's page. Shapes
 * mirror `packages/interpreter/src/adapter.ts`: plain DOM events only, no
 * trusted-input channel anywhere (design.md decision 2). `runId` / `stepId`
 * ride along so the page side can correlate with the run log.
 *
 * HARDEN-RUN-CORRECTNESS (task 2.3 of the schema/interpreter wave, wired
 * here): `within` is the ADDITIVE optional scope ({ role, containsText },
 * JSON-serialisable) on `resolve-locator` and `dispatch-event` — the page
 * side re-resolves the scope (exactly one visible container) and resolves
 * the locators INSIDE it. `read-page` already carries the full schema
 * `Target`, so its `within` rides without a protocol change.
 */
export type BackgroundToContent =
  /** Try the target's locators in declared order; report which matched first. */
  | { type: 'resolve-locator'; runId: string; stepId: string; locators: Locator[]; within?: { role: string; containsText: string } }
  /** Dispatch one plain DOM event onto the matched element. */
  | { type: 'dispatch-event'; runId: string; stepId: string; locator: import('@bwa/interpreter').Locator; event: PlainEvent; within?: { role: string; containsText: string } }
  /** Observer-based wait inside the page until every check holds or the deadline passes. */
  | { type: 'wait-for'; runId: string; stepId: string; check: WaitCheck; deadlineIso: string }
  /** Resolve + read the target (ranked-locator info, nearby text, field value). */
  | { type: 'read-page'; runId: string; stepId: string; target: Target }
  /** Captcha probe (task 3.10): true pauses the run for the user. */
  | { type: 'is-captcha-present'; runId: string; stepId: string }
  /** Page readiness probe used before/at run start and after restarts. */
  | { type: 'page-ready'; runId: string; stepId: string }

/** Reply map for the adapter commands (rides the request's sendResponse). */
export interface ContentToBackgroundMap {
  'resolve-locator': {
    type: 'resolve-locator-result'
    matched: boolean
    locatorIndex: number | null
    matchedLocator: string | null
    /**
     * The replying frame's own URL (task 4.7 multi-frame resolution): the
     * adapter maps it to the frame id recorded from the frame's
     * `page-ready-notify` and dispatches into THAT frame.
     */
    frameUrl?: string
    /**
     * Counting + scope plumbing (harden-run-correctness): how many visible
     * elements the matched locator saw, and the `within` scope outcome when
     * the scope itself failed. ADDITIVE — the dispatch path reads only
     * `matched` today.
     */
    matchCount?: number
    scope?: { kind: 'ambiguous' | 'not-found'; count: number }
  }
  'dispatch-event': { type: 'dispatch-event-result'; ok: boolean; error?: string }
  'wait-for': { type: 'wait-for-result'; result: WaitOutcome }
  'read-page': { type: 'read-page-result'; result: ReadResult; frameUrl?: string }
  'is-captcha-present': {
    type: 'captcha-present-result'
    present: boolean
    /** What the in-page heuristic matched (selectors/labels — log-safe, task 4.7). */
    matched?: string[]
  }
  'page-ready': { type: 'page-ready-result'; ready: boolean; url: string }
}

/** Spontaneous report from a content script (errors, observer failures). Never page content. */
export interface ContentErrorReport {
  type: 'content-error'
  runId?: string
  stepId?: string
  message: string
}

/**
 * Posted by EVERY frame of an approved page on load (task 4.7): the
 * background learns the frame's identity (`sender.frameId` arrives only on
 * this spontaneous path — `tabs.sendMessage` replies carry no sender) and
 * registers it for multi-frame resolution and targeted dispatch. Fire and
 * forget; no reply.
 */
export interface PageReadyNotify {
  type: 'page-ready-notify'
  url: string
}

export type ContentToBackground =
  | ContentToBackgroundMap[keyof ContentToBackgroundMap]
  | ContentErrorReport
  | PageReadyNotify
  /** Recorder capture frames (tasks 2.2/2.5/2.10 of add-recorder) — see `recorder/messages.ts`. */
  | RecorderFrameToBackground

/* ------------------------------------------------------------------ */
/* Background ↔ Offscreen document (the file-saver bridge, design 11)  */
/* ------------------------------------------------------------------ */

/**
 * Requests the background sends the offscreen document (task 4.10): service
 * workers cannot create blob URLs, the offscreen page can. `bytes` is the
 * captured file as base64 — the saver never persists them.
 */
export type BackgroundToOffscreen =
  /** Create a blob URL for the captured bytes; reply carries `url`. */
  | { type: 'create-blob-url'; id: string; bytes: string; mime: string }
  /** Release a blob URL the saver created earlier. */
  | { type: 'revoke-blob-url'; url: string }
  /**
   * Mask a captured screenshot (task 2.9 of add-recorder): paint opaque
   * black `rects` over the image, downscale to ≤480px wide JPEG (quality
   * 0.6) and return the masked data URL — masking happens BEFORE storage
   * (design decision 6), so the raw capture never persists.
   */
  | { type: 'mask-screenshot'; dataUrl: string; rects: Array<{ x: number; y: number; width: number; height: number }> }
  /* -------------------------------------------------------------- */
  /* Attachment store (add-email-file-attachments tasks 3.1/3.2)     */
  /* -------------------------------------------------------------- */
  /**
   * Keep one run's captured file for the attachment upload (task 3.1): the
   * download hooks send this after the file saved to disk, ONLY for an
   * attach-source step captured by a byte method within the 10 MB cap. The
   * store keys by `${runId}:${stepId}` (the run's CLIENT id); duplicates
   * overwrite — the outbox entry is the once-token, not this store.
   */
  | { type: 'store-attachment'; runId: string; stepId: string; filename: string; mime: string; base64: string }
  /** Read one stored attachment (the flush loop, task 3.2, before its upload). */
  | { type: 'get-attachment'; runId: string; stepId: string }
  /** Drop the local copy — sent ONLY after the backend confirmed the upload (2xx). */
  | { type: 'delete-attachment'; runId: string; stepId: string }

/** Replies from the offscreen document (rides the request's sendResponse). */
export type OffscreenToBackground =
  | { type: 'create-blob-url-result'; id: string; ok: boolean; url?: string; error?: string }
  | { type: 'revoke-blob-url-result'; ok: boolean; error?: string }
  | { type: 'mask-screenshot-result'; ok: boolean; dataUrl?: string; error?: string }
  /** The attachment store's replies (add-email-file-attachments tasks 3.1/3.2). */
  | { type: 'store-attachment-result'; runId: string; stepId: string; ok: boolean; error?: string }
  | { type: 'get-attachment-result'; runId: string; stepId: string; found: boolean; filename?: string; mime?: string; base64?: string; error?: string }
  | { type: 'delete-attachment-result'; runId: string; stepId: string; ok: boolean; error?: string }

/* ------------------------------------------------------------------ */
/* External (web app via onMessageExternal, design.md decision 10)     */
/* ------------------------------------------------------------------ */

/** Messages the paired web app may send through `externally_connectable`. */
export type ExternalToBackground = | { type: 'bring-window-forward'; site: string }

export interface BringWindowForwardReply {
  type: 'bring-window-forward-result'
  ok: boolean
  error?: string
}

export type BackgroundToExternal = BringWindowForwardReply | NotImplementedReply

/* ------------------------------------------------------------------ */
/* Guards                                                              */
/* ------------------------------------------------------------------ */

const PANEL_MESSAGE_TYPES = [
  'ping',
  'list-workflows',
  'approve-version',
  'decline-version',
  'import-workflow',
  'export-workflow',
  'schedule-version',
  'unschedule-version',
  'restore-version',
  'engage-kill-switch',
  'release-kill-switch',
  'stop-run',
  'run-on-demand',
  'resume-schedule',
  'set-success-notices',
  'get-schedule-owner',
  'dismiss-device-notices',
  'get-status',
  'pair-device',
  'sync-now',
  'get-delivery-status',
  'restore-from-backup',
  'get-run-log',
  'mark-away-summary-seen',
  'recorder-start',
  'recorder-stop',
  'recorder-cancel',
  'recorder-list',
  'recorder-get',
  'recorder-update-step',
  'recorder-request-screenshot',
  'recorder-create-draft',
  'recorder-replay',
  'recorder-delete',
] as const

const BACKGROUND_TO_CONTENT_TYPES = [
  'resolve-locator',
  'dispatch-event',
  'wait-for',
  'read-page',
  'is-captcha-present',
  'page-ready',
] as const

const CONTENT_TO_BACKGROUND_TYPES = [
  'resolve-locator-result',
  'dispatch-event-result',
  'wait-for-result',
  'read-page-result',
  'captcha-present-result',
  'page-ready-result',
  'content-error',
  'page-ready-notify',
  // Recorder capture frames (tasks 2.2/2.5/2.10 of add-recorder).
  'recorder-capture',
  'recorder-suspended',
  'recorder-resumed',
] as const

const BACKGROUND_TO_OFFSCREEN_TYPES = ['create-blob-url', 'revoke-blob-url', 'mask-screenshot', 'store-attachment', 'get-attachment', 'delete-attachment'] as const

const OFFSCREEN_TO_BACKGROUND_TYPES = [
  'create-blob-url-result',
  'revoke-blob-url-result',
  'mask-screenshot-result',
  'store-attachment-result',
  'get-attachment-result',
  'delete-attachment-result',
] as const

const EXTERNAL_MESSAGE_TYPES = ['bring-window-forward'] as const

const BACKGROUND_TO_PANEL_TYPES = [
  'pong',
  'workflow-list',
  'approval-result',
  'import-result',
  'export-workflow-result',
  'operation-result',
  'run-accepted',
  'status',
  'delivery-status',
  'restore-result',
  'run-log',
  'schedule-owner',
  'not-implemented',
  'recorder-start-result',
  'recorder-stop-result',
  'recorder-list-result',
  'recorder-detail',
  'recorder-draft-result',
  'recorder-replay-result',
] as const

function hasKnownType(value: unknown, types: readonly string[]): boolean {
  if (typeof value !== 'object' || value === null) return false
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' && (types as readonly string[]).includes(type)
}

export function isPanelToBackground(value: unknown): value is PanelToBackground {
  return hasKnownType(value, PANEL_MESSAGE_TYPES)
}

export function isBackgroundToPanel(value: unknown): value is BackgroundToPanel {
  return hasKnownType(value, BACKGROUND_TO_PANEL_TYPES)
}

export function isBackgroundToContent(value: unknown): value is BackgroundToContent {
  return hasKnownType(value, BACKGROUND_TO_CONTENT_TYPES)
}

export function isContentToBackground(value: unknown): value is ContentToBackground {
  return hasKnownType(value, CONTENT_TO_BACKGROUND_TYPES)
}

export function isBackgroundToOffscreen(value: unknown): value is BackgroundToOffscreen {
  return hasKnownType(value, BACKGROUND_TO_OFFSCREEN_TYPES)
}

export function isOffscreenToBackground(value: unknown): value is OffscreenToBackground {
  return hasKnownType(value, OFFSCREEN_TO_BACKGROUND_TYPES)
}

export function isExternalToBackground(value: unknown): value is ExternalToBackground {
  return hasKnownType(value, EXTERNAL_MESSAGE_TYPES)
}
