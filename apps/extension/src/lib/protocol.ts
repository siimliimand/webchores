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
import type { AutonomyEvent, CaseReplayResult, RatingRecord, TestCaseRecord } from './stores'

/*
 * Drafting types (add-own-ai-drafting): TYPE-ONLY imports — protocol.ts
 * keeps zero runtime dependencies, so the drafting module graph never lands
 * in contexts that only need the wire shapes.
 */
import type { DraftingProviderId, MarkedInput, StandingAnswers } from '@bwa/drafting'
/** The workflow's drafting session as the panel renders it (drafting/service.ts). */
export type DraftingSessionStatus = import('../drafting/service').DraftingSessionStatus
/** Re-exported for the panel's wrappers (api.ts) — the provider ids ride the wire shapes. */
export type { DraftingProviderId }

/*
 * Repair types (add-repair-flow): TYPE-ONLY imports, same rule as the
 * drafting block — the repair module graph never lands in contexts that
 * only need the wire shapes.
 */
/** The repair session as the panel renders it (repair/session.ts). */
export type RepairSessionStatus = import('../repair/session').RepairSessionStatus
export type RepairRoute = import('../repair/session').RepairRoute
/** The stored proposal as the panel renders it (the diff is computed panel-side). */
export type RepairProposalStatus = import('../repair/session').RepairProposalStatus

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
  /* ---------------------------------------------------------------- */
  /* Readiness evidence (add-readiness-check tasks 3.2–3.4)            */
  /* ---------------------------------------------------------------- */
  /**
   * Run the self-test of one draft version (task 3.2): an on-demand run of
   * THAT version with the recorded input values; the terminal hook compares
   * it with the recording and stores the report per version.
   */
  | { type: 'run-self-test'; workflowId: string; version: number }
  /**
   * Run a trial (task 3.3): an on-demand run of one version with
   * user-chosen (other-item) input values, flagged as a trial so its
   * outcome is stored per version until the user confirms it.
   */
  | { type: 'start-trial-run'; workflowId: string; version: number; inputs: Record<string, string> }
  /** The user's answer to a trial's "Is this the right result?" (task 3.3). */
  | { type: 'confirm-trial-run'; workflowId: string; version: number; runId: string; confirmed: boolean }
  /** The user recorded that there are no other items (task 3.3's alternative). */
  | { type: 'set-no-other-items'; workflowId: string; version: number }
  /** One-tap "only shows results" confirmations for a version's steps (task 3.4). */
  | { type: 'set-effect-confirmed'; workflowId: string; version: number; stepIds: string[] }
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
  /* ---------------------------------------------------------------- */
  /* Drafting (add-own-ai-drafting tasks 2.1–2.3 + 3.2/4.2)           */
  /* ---------------------------------------------------------------- */
  /** One workflow's drafting session state + key config + disclosure marker. */
  | { type: 'drafting-get-state'; workflowId: string }
  /**
   * Store the provider key (chrome.storage.local only). The PANEL requests
   * the provider's API origin permission ITSELF, in the key-form click —
   * `browser.permissions.request` needs the live user gesture, which a
   * background handler reached via runtime.sendMessage cannot rely on
   * (decision 8). This message arrives after the panel's request resolved;
   * the background only verifies the grant (already-granted passes).
   */
  | { type: 'drafting-configure-key'; provider: DraftingProviderId; apiKey: string; model: string }
  /** Remove the key AND release the provider origin — one action (design decision 5). */
  | { type: 'drafting-remove-key'; provider: DraftingProviderId }
  /** The user acknowledged the own-AI disclosure (task 5.2 shows it once). */
  | { type: 'drafting-ack-disclosure' }
  /**
   * The user acknowledged the route-A first-use disclosure
   * (add-hosted-ai-drafting task 3.2) — its own one-time marker.
   */
  | { type: 'drafting-ack-hosted-disclosure' }
  /**
   * Start a drafting session for a workflow lineage: 'manual' (route D),
   * 'hosted' (route A — the hosted relay, add-hosted-ai-drafting), or a
   * provider id (route B). `markedInputs` carries the review screen's
   * marked inputs; the background reads the MASKED recording (placeholders
   * intact, the mapping store NEVER read — design decision 7).
   */
  | {
      type: 'drafting-start'
      workflowId: string
      provider: 'manual' | 'hosted' | DraftingProviderId
      notes: string
      standingAnswers: StandingAnswers
      markedInputs: MarkedInput[]
    }
  /** The EXACT pending user-turn text (what leaves the device; decision 7). */
  | { type: 'drafting-copy-text'; workflowId: string }
  /**
   * Route-agnostic submission: a pasted model reply (route D) or the user's
   * question answers (route B). Records an attempt (design decision 6).
   */
  | { type: 'drafting-submit-answer'; workflowId: string; text: string }
  /** Drop the session (the rolling-day attempt budget stays). */
  | { type: 'drafting-cancel'; workflowId: string }
  /* ---------------------------------------------------------------- */
  /* Chat connector (add-chat-connector task 4.1)                      */
  /* ---------------------------------------------------------------- */
  /**
   * Build the route-D payload for the "Draft in my chat" share (the SAME
   * builder route D's first user turn uses — `startSession` over the masked
   * recording, design decision 4 of add-chat-connector: "the upload is the
   * exact masked payload that route D would put on the clipboard"). The
   * reply's `text` is what the panel previews; the upload carries exactly
   * that text back (byte-identical preview ↔ stored recording, the privacy
   * spec's scenario). No drafting session is created and no attempt is
   * consumed — route C's model work happens in the user's chat app.
   */
  | {
      type: 'connector-prepare-share'
      workflowId: string
      notes: string
      standingAnswers: StandingAnswers
      markedInputs: MarkedInput[]
    }
  /**
   * Upload the previewed text (pinned contract 1: `POST
   * /api/v1/connector/recordings`). Paired only; the background uploads the
   * text VERBATIM — it never rebuilds — so the stored recording is
   * byte-identical to what the user previewed.
   */
  | { type: 'connector-share-recording'; workflowId: string; name: string; text: string }
  /**
   * The user deleted a workflow that had a shared recording (pinned
   * contract 4): the background forgets the stored recordingId↔workflow
   * ref and DELETEs the recording server-side. Best-effort — a network
   * failure is logged, the local ref is dropped either way, and the reply
   * is still ok (the workflow deletion itself already happened).
   */
  | { type: 'connector-delete-recording'; workflowId: string }
  /* ---------------------------------------------------------------- */
  /* Repair (add-repair-flow tasks 3.1–3.4)                           */
  /* ---------------------------------------------------------------- */
  /**
   * One waiting page-changed run's repair view in one shape: the failure
   * (kind/step/message) for the header, the workflow's name, and the
   * session projection (null before `repair-start`). The panel renders the
   * offer without other round-trips.
   */
  | { type: 'repair-get-state'; runId: string }
  /**
   * Start (or replace) the repair session for one waiting page-changed
   * run: 'manual' (route D, copy-and-paste), 'hosted' (route A) or a
   * provider id (route B). `notes` carries the user's typed context (and
   * the hand-over evidence when the capture had no role/name).
   */
  | { type: 'repair-start'; runId: string; provider: 'manual' | 'hosted' | DraftingProviderId; notes?: string }
  /** Route-agnostic submission: a pasted model reply (route D) or the answers (route B). */
  | { type: 'repair-submit-answer'; runId: string; text: string }
  /** The EXACT pending user-turn text (route D's copy text). */
  | { type: 'repair-copy-text'; runId: string }
  /** Drop the session (the shared day budget stays; the wait is untouched). */
  | { type: 'repair-cancel'; runId: string }
  /** Apply the proposal itself — only when the session's self-apply gate passed (task 3.2). */
  | { type: 'repair-apply'; runId: string }
  /**
   * Arm the ONE-SHOT hand-over capture in the run's tab (task 3.3): the
   * first click/select/type/check the user performs is captured, masked and
   * classified like the recorder's. The reply carries the stored draft
   * (role+name captured) or the masked evidence (pass it into
   * `repair-start` as `notes`). `repair-handover-cancel` or the 5-minute
   * window disarms.
   */
  | { type: 'repair-handover-start'; runId: string }
  /** Disarm the armed hand-over capture. */
  | { type: 'repair-handover-cancel'; runId: string }
  /**
   * Give up on this occurrence WITHOUT a repair: the waiting run ends
   * stopped-by-user (the expiry path minus the expiry semantics), the
   * repair session + context + snapshot are consumed, and a page-changed
   * schedule pause stays as-is (the user resumes it or repairs later).
   */
  | { type: 'repair-stop'; runId: string }
  /* ---------------------------------------------------------------- */
  /* Ratings, flags and the version gate (add-ratings-and-autonomy     */
  /* tasks 3.1/4.1/4.2/5.4)                                            */
  /* ---------------------------------------------------------------- */
  /**
   * The rating sheet's answer (task 3.1): good / needs-fix / wrong with an
   * optional note. `saveRating` feeds the level engine (needs-fix/wrong
   * demote one rung) and — for a needs-fix/wrong verdict — captures the
   * run as a test case. Answered by `rate-run-result`.
   */
  | { type: 'rate-run'; runId: string; workflowId: string; verdict: 'good' | 'needs-fix' | 'wrong'; note?: string }
  /**
   * The flag action on a run row (task 3.1): records the device-side flag
   * (one demotion, never a promotion) and marks the backup dirty — the
   * LEVEL is backed-up state. Answered by `flag-run-result`.
   */
  | { type: 'flag-run'; runId: string; workflowId: string; reason?: string }
  /**
   * Retire one active test case with its recorded reason (task 4.1):
   * approval is possible again when the remaining cases pass, and the
   * retirement + reason show in the history. Cases ride the backup, so the
   * backup push follows. Answered by `retire-test-case-result`.
   */
  | { type: 'retire-test-case'; workflowId: string; caseId: string; reason: string }
  /**
   * Start the version gate (task 4.1): enqueue one read-only replay per
   * ACTIVE test case of that version (through the queue — the one-run-at-a-
   * time rule holds). Results stream into the per-(version, case) cache;
   * poll `get-version-gate` to watch them land. Answered by
   * `version-gate-started`.
   */
  | { type: 'run-version-gate'; workflowId: string; version: number }
  /**
   * Read the version gate's current status (task 4.1): one entry per active
   * case and whether approval may proceed ("Approve" stays disabled while a
   * case fails or is still running). Answered by `version-gate`.
   */
  | { type: 'get-version-gate'; workflowId: string; version: number }
  /**
   * The version-history view's device-side record (task 6.1): the
   * workflow's autonomy events (promotions / demotions / resets / flags
   * with their reasons), the ratings, the test cases INCLUDING retired
   * ones (a retirement with its reason is part of the history) and the
   * cached replay verdicts for those cases. Assembled from the wave-1
   * stores; answered by `autonomy-history`.
   */
  | { type: 'get-autonomy-history'; workflowId: string }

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
    /**
     * The version's readiness evidence (add-readiness-check, design
     * decision 5): absent = none yet — a new version's natural state.
     * OPTIONAL (additive-field convention) so older snapshot literals keep
     * compiling.
     */
    evidence?: import('./stores').VersionEvidence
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
   * add-watch-workflows (task 3.4): the workflow's device-side Watch state —
   * baseline moment, last committed check and the latest check's new item
   * texts. Present only when the device holds a seen-items entry for the
   * workflow; read from chrome.storage.local (the watch store), never from
   * the server. OPTIONAL, same additive-field convention.
   */
  watch?: { baselineAt?: string; lastCheckAt?: string; latestNewItems?: string[]; latestNewAt?: string }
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
  /**
   * add-ratings-and-autonomy: the workflow's autonomy LEVEL (raw — the UI
   * maps it to a label; the ladder is 0 draft / 2 automatic-with-review /
   * 3 quiet; a missing store entry reads as the task-1.1 default 2).
   * OPTIONAL (additive-field convention).
   */
  level?: number
  /**
   * add-ratings-and-autonomy (task 3.1): the open "rate this run" prompt
   * for the workflow's LATEST terminal run — set when the run has no rating
   * yet and either it succeeded at level 0 (a trial run the user should
   * judge) or a flag exists for it (the web app's flag asks for the user's
   * verdict). Absent when there is nothing to ask. OPTIONAL (additive-field
   * convention).
   */
  ratingRequest?: { runId: string; reason: 'trial-run' | 'flagged' }
}

/**
 * The facts behind one workflow's rating request (add-ratings-and-autonomy
 * task 3.1), as the snapshot builder assembles them from the stores.
 * `run` is the workflow's LATEST TERMINAL run record (or undefined when it
 * has none), `hasRating` whether that run was rated, `flagged` whether a
 * flag (device or server) exists for it.
 */
export interface RatingRequestFacts {
  level: number
  run?: { runId: string; status: import('@bwa/interpreter').RunStatus }
  hasRating: boolean
  flagged: boolean
}

/**
 * The pure rating-request decision (task 3.1, design decision 4): the
 * latest terminal run is asked for a rating when the user has not rated it
 * yet AND either a flag exists for that run (the web app's flag asks for
 * the user's verdict — checked FIRST, the more specific prompt) or the run
 * succeeded while the workflow sits at level 0 (a trial run). Every other
 * shape (no run, rated already, unflagged success above level 0, failed
 * run — its case is already captured) asks nothing.
 */
export function computeRatingRequest(facts: RatingRequestFacts): { runId: string; reason: 'trial-run' | 'flagged' } | undefined {
  const run = facts.run
  if (run === undefined || facts.hasRating) return undefined
  if (facts.flagged) return { runId: run.runId, reason: 'flagged' }
  if (run.status === 'succeeded' && facts.level === 0) return { runId: run.runId, reason: 'trial-run' }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Version-gate replies (add-ratings-and-autonomy tasks 4.1/4.2)       */
/* ------------------------------------------------------------------ */

/** `rate-run` reply: the verdict is stored and the engine fed. */
export interface RateRunResultReply {
  type: 'rate-run-result'
  ok: boolean
  error?: string
}

/** `flag-run` reply: the flag is recorded and the (demote-only) level move applied. */
export interface FlagRunResultReply {
  type: 'flag-run-result'
  ok: boolean
  error?: string
}

/** `retire-test-case` reply: `ok: false` names a case that was not active (a stale click). */
export interface RetireTestCaseResultReply {
  type: 'retire-test-case-result'
  ok: boolean
  error?: string
}

/**
 * `run-version-gate` reply: how many ACTIVE cases were enqueued for replay
 * and how many were skipped (already cached for this (version, case) pair —
 * reopening the approval screen does not replay an answered pair again).
 */
export interface VersionGateStartedReply {
  type: 'version-gate-started'
  workflowId: string
  version: number
  started: number
  skipped: number
  error?: string
}

/**
 * `get-version-gate` reply (task 4.1): one entry per ACTIVE case and
 * whether approval may proceed. `canApprove` is false while any case is
 * `pending` or `fail` — the approval screen keeps "Approve" disabled on it.
 */
export interface VersionGateReply {
  type: 'version-gate'
  workflowId: string
  version: number
  cases: import('../host/versionGate').VersionGateCaseStatus[]
  canApprove: boolean
  error?: string
}

/**
 * `get-autonomy-history` reply (task 6.1): the version-history view's
 * "Autonomy & ratings" data in one payload, assembled from the wave-1
 * stores. `cases` includes RETIRED records — a retirement with its reason
 * is part of the history — and `caseResults` is filtered to exactly those
 * cases' cached verdicts.
 */
export interface AutonomyHistoryReply {
  type: 'autonomy-history'
  workflowId: string
  /** Promotions / demotions / resets / flags, oldest first (the store's log order). */
  events: AutonomyEvent[]
  /** The user's verdicts per run, oldest first. */
  ratings: RatingRecord[]
  /** Saved test cases, active AND retired (retirements are history). */
  cases: TestCaseRecord[]
  /** The cached per-(version, case) replay verdicts for `cases`. */
  caseResults: CaseReplayResult[]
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

/* ------------------------------------------------------------------ */
/* Drafting replies (add-own-ai-drafting tasks 2.1–2.3 + 3.2/4.2)      */
/* ------------------------------------------------------------------ */

/** One provider's key config as the panel renders it (design decision 5). */
export interface DraftingKeyStatus {
  provider: DraftingProviderId
  /** The model in use — the panel shows it in the key settings. */
  model: string
  /** False → the panel shows the untested-model warning. */
  tested: boolean
}

/** `drafting-get-state` reply: the workflow's drafting view in one shape. */
export interface DraftingStateReply {
  type: 'drafting-state'
  workflowId: string
  /** The persisted session, or null when none exists for the workflow. */
  session: DraftingSessionStatus | null
  /** Per-provider key config; null where no key is stored. */
  keys: Record<DraftingProviderId, DraftingKeyStatus | null>
  /** Whether the own-AI disclosure has been acknowledged on this device. */
  disclosureSeen: boolean
  /**
   * Whether the route-A first-use disclosure has been acknowledged
   * (add-hosted-ai-drafting task 3.2) — its own marker.
   */
  hostedDisclosureSeen: boolean
  /**
   * Attempts left for this workflow (session + rolling day) — computed even
   * WITHOUT a session, because the day budget (10) survives sessions and a
   * cancelled one must not hide a spent day (design decision 6).
   */
  attemptsRemaining: { session: number; day: number }
}

/** `drafting-configure-key` reply. */
export interface DraftingConfigureKeyReply {
  type: 'drafting-key-result'
  ok: boolean
  /**
   * Whether the provider-origin permission is granted. The PANEL requests it
   * in the key-form click (the gesture lives there); the background only
   * verifies — already-granted passes, a still-ungranted origin reports
   * false (an MV3 service worker cannot raise the prompt itself).
   */
  originGranted?: boolean
  /** False → the panel shows the untested-model warning for this model. */
  tested?: boolean
  error?: string
}

/**
 * One drafting flow step's outcome (`drafting-start` /
 * `drafting-submit-answer`): the discriminator drives the panel's next view
 * (copy box, question form, approval hand-off, limit notice).
 */
export interface DraftingFlowReply {
  type: 'drafting-start-result' | 'drafting-submit-result'
  ok: boolean
  workflowId: string
  outcome:
    | 'needs_answers'
    | 'draft_valid'
    | 'limit_reached'
    | 'pending_paste'
    | 'no_session'
    | 'session_closed'
    | 'session_busy'
    | 'no_key'
    | 'no_recording'
    | 'bad_request'
    | 'provider_error'
  /** The session state after the step; null when none exists. */
  status?: DraftingSessionStatus | null
  /** needs_answers: the model's questions (≤3). */
  questions?: string[]
  questionsTruncated?: boolean
  /** draft_valid: the stored version + doc for the approval hand-off. */
  version?: number
  doc?: unknown
  /** no_key: the provider that has no key. */
  provider?: 'manual' | 'hosted' | DraftingProviderId
  /** provider_error: the mapped kind (bad_key | quota | network | bad_request | provider | plan_required | ai_cap). */
  errorKind?: string
  error?: string
  /**
   * ONLY on an `ai_cap` provider_error (add-hosted-ai-drafting task 3.2):
   * which server-enforced cap was reached — the panel names it, the reset
   * time, and the other routes.
   */
  capScope?: 'workflow' | 'month'
  /** ONLY on an `ai_cap` provider_error: when the cap lifts (ISO). */
  resetsAt?: string
}

/** `drafting-copy-text` reply: the EXACT pending user-turn text. */
export interface DraftingCopyTextReply {
  type: 'drafting-copy-text'
  ok: boolean
  /** Null when no pending user turn exists (no session, or route B mid-flight). */
  text?: string | null
  error?: string
}

/* ------------------------------------------------------------------ */
/* Chat-connector replies (add-chat-connector task 4.1)                */
/* ------------------------------------------------------------------ */

/** `connector-prepare-share` reply: the EXACT payload text for the preview. */
export interface ConnectorShareTextReply {
  type: 'connector-share-text'
  ok: boolean
  /** The route-D payload verbatim (absent when no recording exists). */
  text?: string
  error?: string
}

/** `connector-share-recording` reply: the upload's outcome. */
export interface ConnectorShareResultReply {
  type: 'connector-share-result'
  ok: boolean
  /** The server-assigned recording id (contract 1) on success. */
  recordingId?: string
  error?: string
}

/* ------------------------------------------------------------------ */
/* Repair replies (add-repair-flow tasks 3.1–3.4)                      */
/* ------------------------------------------------------------------ */

/** The failure facts a repair view's header renders (`repair-get-state`). */
export interface RepairFailureInfo {
  kind: 'not-found' | 'ambiguous' | 'list-missing'
  stepId: string
  message: string
}

/** `repair-get-state` reply: the offer + the session in one shape. */
export interface RepairStateReply {
  type: 'repair-state'
  runId: string
  /** False when the run is not waiting (ended, resumed, repaired or stopped). */
  found: boolean
  workflowId?: string
  workflowName?: string
  /** The classified failure (present only while a page-changed run waits). */
  failure?: RepairFailureInfo
  /** The repair session, or null before `repair-start`. */
  session: RepairSessionStatus | null
  /** The typed unavailable reply's honest text (STORE_THIN builds). */
  error?: string
}

/**
 * One repair flow step's outcome (`repair-start` / `repair-submit-answer`):
 * the discriminator drives the panel's next view (copy box, question form,
 * the proposal card, the limit notice).
 */
export interface RepairFlowReply {
  type: 'repair-start-result' | 'repair-submit-result'
  ok: boolean
  runId: string
  outcome:
    | 'needs_answers'
    | 'proposal_stored'
    | 'limit_reached'
    | 'pending_paste'
    | 'no_run'
    | 'not_repairable'
    | 'no_session'
    | 'session_closed'
    | 'no_key'
    | 'bad_request'
    | 'provider_error'
  /** The session state after the step; null when none exists. */
  status?: RepairSessionStatus | null
  /** needs_answers: the model's questions (≤3). */
  questions?: string[]
  questionsTruncated?: boolean
  /** proposal_stored: the stored version + doc (the panel diffs against `status.lastProposal.baselineVersion`). */
  version?: number
  doc?: unknown
  /** no_key: the provider that has no key. */
  provider?: string
  /** provider_error: the mapped kind (bad_key | quota | network | bad_request | provider | plan_required | ai_cap). */
  errorKind?: string
  error?: string
  /** ONLY on an `ai_cap` provider_error: which server cap was reached. */
  capScope?: 'workflow' | 'month'
  /** ONLY on an `ai_cap` provider_error: when the cap lifts (ISO). */
  resetsAt?: string
}

/** `repair-copy-text` reply: the EXACT pending user-turn text. */
export interface RepairCopyTextReply {
  type: 'repair-copy-text'
  ok: boolean
  /** Null when no pending user turn exists. */
  text?: string | null
  error?: string
}

/** `repair-apply` reply (task 3.2): the self-applied version + the restart's fresh run id. */
export interface RepairApplyReply {
  type: 'repair-apply-result'
  ok: boolean
  runId: string
  /** The version that became active. */
  version?: number
  /** The restarted run's fresh id (null when the restart seam is unwired). */
  restartedRunId?: string | null
  error?: string
}

/** `repair-handover-start` reply (task 3.3). */
export interface RepairHandoverReply {
  type: 'repair-handover-result'
  ok: boolean
  runId: string
  outcome:
    | 'draft_stored'
    | 'evidence'
    | 'cancelled'
    | 'timeout'
    | 'no_run'
    | 'no_session'
    | 'no_tab'
    | 'sensitive'
    | 'error'
  /** draft_stored: the stored version + doc (never self-applied — approve it). */
  version?: number
  doc?: unknown
  /** evidence: the masked capture serialization — pass it into `repair-start` as `notes`. */
  evidence?: string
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
  'run-self-test': RunAcceptedReply
  'start-trial-run': RunAcceptedReply
  'confirm-trial-run': OperationResult
  'set-no-other-items': OperationResult
  'set-effect-confirmed': OperationResult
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
  'drafting-get-state': DraftingStateReply
  'drafting-configure-key': DraftingConfigureKeyReply
  'drafting-remove-key': OperationResult
  'drafting-ack-disclosure': OperationResult
  'drafting-ack-hosted-disclosure': OperationResult
  'drafting-start': DraftingFlowReply
  'drafting-copy-text': DraftingCopyTextReply
  'drafting-submit-answer': DraftingFlowReply
  'drafting-cancel': OperationResult
  'connector-prepare-share': ConnectorShareTextReply
  'connector-share-recording': ConnectorShareResultReply
  'connector-delete-recording': OperationResult
  'repair-get-state': RepairStateReply
  'repair-start': RepairFlowReply
  'repair-submit-answer': RepairFlowReply
  'repair-copy-text': RepairCopyTextReply
  'repair-cancel': OperationResult
  'repair-apply': RepairApplyReply
  'repair-handover-start': RepairHandoverReply
  'repair-handover-cancel': OperationResult
  'repair-stop': OperationResult
  'rate-run': RateRunResultReply
  'flag-run': FlagRunResultReply
  'retire-test-case': RetireTestCaseResultReply
  'run-version-gate': VersionGateStartedReply
  'get-version-gate': VersionGateReply
  'get-autonomy-history': AutonomyHistoryReply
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
  /**
   * Read EVERY row of a scoped list/table target (add-watch-workflows task
   * 2.2): the same `within` scope resolution as `read-page`, then all
   * visible elements inside the resolved container answering the FIRST
   * locator with any match — page order, zero rows a valid answer (an empty
   * list). Table rows carry their cells by column-header name.
   */
  | { type: 'read-rows'; runId: string; stepId: string; target: Target }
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
  'read-rows': {
    type: 'read-rows-result'
    result: import('@bwa/interpreter').RowsReadResult
    frameUrl?: string
  }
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
  'run-self-test',
  'start-trial-run',
  'confirm-trial-run',
  'set-no-other-items',
  'set-effect-confirmed',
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
  'drafting-get-state',
  'drafting-configure-key',
  'drafting-remove-key',
  'drafting-ack-disclosure',
  'drafting-ack-hosted-disclosure',
  'drafting-start',
  'drafting-copy-text',
  'drafting-submit-answer',
  'drafting-cancel',
  'repair-get-state',
  'repair-start',
  'repair-submit-answer',
  'repair-copy-text',
  'repair-cancel',
  'repair-apply',
  'repair-handover-start',
  'repair-handover-cancel',
  'repair-stop',
  'rate-run',
  'flag-run',
  'retire-test-case',
  'run-version-gate',
  'get-version-gate',
  'get-autonomy-history',
  'connector-prepare-share',
  'connector-share-recording',
  'connector-delete-recording',
] as const

const BACKGROUND_TO_CONTENT_TYPES = [
  'resolve-locator',
  'dispatch-event',
  'wait-for',
  'read-page',
  'read-rows',
  'is-captcha-present',
  'page-ready',
] as const

const CONTENT_TO_BACKGROUND_TYPES = [
  'resolve-locator-result',
  'dispatch-event-result',
  'wait-for-result',
  'read-page-result',
  'read-rows-result',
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
  'drafting-state',
  'drafting-key-result',
  'drafting-start-result',
  'drafting-submit-result',
  'drafting-copy-text',
  'repair-state',
  'repair-start-result',
  'repair-submit-result',
  'repair-copy-text',
  'repair-apply-result',
  'repair-handover-result',
  'rate-run-result',
  'flag-run-result',
  'retire-test-case-result',
  'version-gate-started',
  'version-gate',
  'autonomy-history',
  'connector-share-text',
  'connector-share-result',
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
