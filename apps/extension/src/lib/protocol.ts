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

import type { StepLogEntry, WaitCheck, PlainEvent, ReadResult, RunState, WaitOutcome, Locator, ScopeWire, ScopedTarget } from '@bwa/interpreter'
import type { InputType, RecordingDocument, ScheduleTrigger, WorkflowDocument } from '@bwa/workflow-schema'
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
  /** "Go on now" (add-nested-repeats-pauses-and-live-rows): ends the active run's planned pause; `ok: false` when none runs. */
  | { type: 'go-on-now' }
  /** "Let the AI suggest the matching": sends the Sheet's header names, the step's column names and the goal; only after the press. */
  | { type: 'builder-suggest-matching'; headers: string[]; columns: string[] }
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
  /** When the workflow runs by itself (decision 034): five-field cron in the device's timezone; null = never. */
  | { type: 'set-schedule'; workflowId: string; cron: string | null }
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
  /* ---------------------------------------------------------------- */
  /* Guided builder session (add-guided-builder tasks 3.1–3.6)         */
  /* One session at a time on the device (the recorder's rule). The     */
  /* panel drives every user decision through these requests; the      */
  /* background answers with `builder-result` and additionally PUSHES  */
  /* `builder-event` after every state change (see BuilderEvent).      */
  /* ---------------------------------------------------------------- */
  /**
   * The live builder session projection, or `session: null` when idle.
   * The panel can render the whole conversation from the status alone.
   */
  | { type: 'builder-get-state' }
  /**
   * Start a guided session FROM THE PANEL ON THE START PAGE (teaching-loop
   * spec "Session started on the start page"): the start URL is the ACTIVE
   * tab's URL and `origin` its bare hostname. `standingAnswers` are the two
   * product questions answered on the panel's start screen (they ride the
   * session-start prompt and are re-confirmable after the done claim).
   *
   * add-guided-builder design decision 8 (guided EDIT sessions): `goal`
   * OPTIONAL — when `workflowId` + `editRequest` are both present and
   * `goal` is omitted, the session opens as an EDIT session on that
   * workflow's latest approved version instead of a build session.
   */
  | {
      type: 'builder-start'
      /** What the finished workflow should do (optional): background for the AI. Starting sends no AI request. */
      goal?: string
      name: string
      provider: 'hosted' | DraftingProviderId
      /** Edit sessions pass the workflow's answers; a new workflow has none until the final questions. */
      standingAnswers?: StandingAnswers
      workflowId?: string
      editRequest?: string
      /** The tab the job starts on, fixed at the click. */
      tabId?: number
    }
  /** Throw the session away (scripts unregistered; the day budget stays). */
  | { type: 'builder-cancel' }
  /** The panel APPROVED the pending proposal — the step may run now. */
  /** `site`: the site the user named for a new tab whose address could not be read. */
  /** `each`: the user's other choice on an AI-led question, every item or only this one. */
  /** `texts`: the texts the user ticked, for the question which of them count. */
  | { type: 'builder-approve-step'; site?: string; each?: boolean; texts?: string[] }
  /**
   * The panel REJECTED the pending proposal (before it ran) or rejected the
   * confirmed step (after it ran); `words` is the user's optional reason
   * that reaches the model in the next turn.
   */
  | { type: 'builder-reject-step'; words?: string }
  /** The user CONFIRMED the step that ran and passed its checks. */
  /** `valueName`: the user's own name for the value a read step reads. */
  | { type: 'builder-confirm-step'; keepAnyway?: boolean; each?: boolean; valueName?: string }
  /** 'next-step': the user ends the building part ("That's everything"); the goal checks run on the device. */
  | { type: 'builder-finish'; anyway?: boolean }
  /** 'next-step' with an open repeat: go back to the list without an AI request. */
  | { type: 'builder-end-repeat' }
  /**
   * The effect question's answer (decision 2's data-sent hold): the step ran
   * and the page sent data — `changes` drops the step from the session log
   * (version 1 cannot repeat it), `show-only` keeps it.
   */
  | { type: 'builder-answer-effect'; answer: 'changes' | 'show-only' }
  /** The user's answers to the model's ≤3 questions (`id`s from the status). */
  | { type: 'builder-answer-questions'; answers: BuilderQuestionAnswer[] }
  /**
   * Point at the next element, in the tab in front (`inSessionTab`: in the
   * session's own). Drops what waits for the user, the step on the card
   * included. `whenMoved` answers the moved-page notice.
   */
  | { type: 'builder-pick-start'; inSessionTab?: boolean; whenMoved?: 'go-back' | 'continue' }
  /** Continue in the tab in front (status `tabMove`), on the site the user allowed. */
  | { type: 'builder-use-tab'; site: string }
  /** Shows a confirmed step again: the next step takes its place. Needs no AI request by itself. */
  | { type: 'builder-change-step'; stepId: string }
  /** Later steps do not work after a change: remove them, or keep the old step and everything as it was. */
  | { type: 'builder-change-answer'; answer: 'remove' | 'keep-old' }
  /** Changes a step in place: the name of its value, its comparison, or the file of a row. No AI request. */
  | { type: 'builder-edit-step'; stepId: string; name?: string; file?: string; text?: string; is?: BuilderConditionIs; as?: 'number' | 'text'; decimal?: '.' | ',' }
  /** Drops the open step, also while the AI works; confirmed steps stay and nothing is sent. */
  | { type: 'builder-cancel-step' }
  /** AI-led session: show the next step instead, undo the last one, send a correction (with what is pointed at), or let the AI go on. */
  | { type: 'builder-led'; action: 'show-me' | 'undo' | 'send' | 'go-on' | 'only-this-one'; words?: string }
  /** AI-led session: halts what the AI is doing; confirmed steps stay. */
  | { type: 'builder-stop' }
  /** Pause pointing: clicks reach the page again until the next `builder-pick-start`. */
  | { type: 'builder-pick-stop' }
  /** Mean the surroundings of the picked element, or go back to the smaller one. */
  | { type: 'builder-pick-resize'; direction: 'larger' | 'smaller' }
  /** "Only this one" or "All N similar": what the next click on the page means. */
  | { type: 'builder-pick-group'; mode: 'only' | 'all' }
  /** The answer to "which one do you mean?": the caption the words or the picked element meant. */
  | { type: 'builder-pick-caption'; caption: string }
  /** What to do with the picked element, in the user's own words: the AI makes ONE step on it. */
  | { type: 'builder-pick-choice'; instruction: string }
  /** The value the user typed for a proposed step's input name (no captured value exists). */
  | { type: 'builder-set-value'; value: string }
  /** The user's own text for the condition on the card (the card shows the verdict again). */
  | { type: 'builder-edit-condition'; text?: string; is?: BuilderConditionIs; as?: 'number' | 'text'; decimal?: '.' | ',' }
  /** After a condition is confirmed: all or any of its comparisons, and what happens when it is not met (only while no step follows it). */
  | { type: 'builder-condition-choice'; join?: 'all' | 'any'; otherwise?: 'skip' | 'path' }
  /** Ends the open path: "If yes" goes on to "Otherwise", "Otherwise" to the steps both share. */
  | { type: 'builder-end-path' }
  /** Opens a named tab from an address, or from the tab the user is looking at (`site` names its site). Needs no AI request. */
  | { type: 'builder-open-tab'; name: string; url?: string; site?: string }
  /** Goes to a tab opened before. */
  | { type: 'builder-go-to-tab'; name: string }
  /** "Find one that goes this way": looks through the open repeat's list for an item that leads to the open path. */
  | { type: 'builder-find-path-item' }
  /** 'next-step': takes one confirmed step out; a step that opens a page or starts a repeat takes the later ones too, after the user agrees. */
  | { type: 'builder-remove-step'; stepId: string; answer: 'ask' | 'yes' | 'no' }
  /** Tries a repeat's steps on other items (no downloads, no rows, no AI request): the named one, else the open one. */
  | { type: 'builder-try-repeat'; repeatId?: string }
  | { type: 'builder-repeat-pause'; repeatId: string; which: 'items' | 'pages'; pause: { unit: string; min: number; max?: number } | null }
  /** 'next-step' with an open repeat: one row for each item, made by the extension (the address and/or the values read). */
  | { type: 'builder-add-row'; file: string; address: boolean; to?: 'google_sheet' | 'google_doc' }
  /** The "Save data" card: opens it (for a new step, or for the saving step that exists), changes it, closes it, or confirms it. */
  | { type: 'builder-saving'; do: 'open' | 'close' | 'confirm' }
  | { type: 'builder-saving'; do: 'set'; patch: BuilderSavingPatch }
  /** The screenshot request's answer (decision 4: the user consents first). */
  | { type: 'builder-grant-screenshot'; granted: boolean }
  /**
   * The two standing answers, confirmed or changed after the done claim was
   * accepted (decision 7: asked before the cold replay). Values are the
   * schema enums; they are written into the draft's `cases`.
   */
  | { type: 'builder-standing-answers'; nothingFound?: StandingAnswers['nothingFound']; several?: StandingAnswers['several'] }
  /**
   * The privacy spec's first-request gate (teaching-loop spec "viewable
   * before it is sent"): the session holds its FIRST model request in
   * `first-request` with the full masked text as `pendingRequest` and sends
   * NOTHING until this message arrives. Later sends never wait (the panel
   * still sees each one as it is composed, via `pendingRequest`).
   */
  | { type: 'builder-send-request' }
  /** status 'error': send the failed AI request again (the session was kept). */
  | { type: 'builder-retry-turn' }
  /** status 'replay-failed': run the same draft again (no AI turn). */
  | { type: 'builder-retry-replay' }
  /** status 'replay-failed': go back to just before the failing step and point at its element again (no AI request). */
  | { type: 'builder-fix-replay' }
  /* ---------------------------------------------------------------- */
  /* Workflow rename (add-guided-builder task 4.3: a DIRECT control —  */
  /* no AI call anywhere on this path). Answered by the shared         */
  /* `OperationResult` envelope.                                       */
  /* ---------------------------------------------------------------- */
  | { type: 'workflow-rename'; workflowId: string; name: string }
  /**
   * Test one provider key with a MINIMAL live call (task 4.4's test button):
   * the background reads the STORED key for `provider` (never the reply,
   * never a log) and probes the provider with a 1-token request. Answered
   * by `drafting-test-key-result`.
   */
  | { type: 'drafting-test-key'; provider: DraftingProviderId; model: string }
  /**
   * The panel's debug AI-usage totals (task 6.1): the device usage store's
   * rows — one row per builder AI send, counts and sizes only — with
   * `sessionId` filtering to ONE session's rows; omit it for every stored
   * row. The reply's `totals` sum exactly the rows in it, so an unfiltered
   * reply's totals are all-time. Answered by `builder-usage`.
   */
  | { type: 'builder-get-usage'; sessionId?: string }

/* ------------------------------------------------------------------ */
/* Background → Panel replies (typed per request)                      */
/* ------------------------------------------------------------------ */

/** Acknowledgement shape shared by the simple toggle-style requests. */
/** The AI's suggested matching of a step's columns to a Sheet's header names, for the user to change. */
export interface MatchingSuggestionReply {
  type: 'matching-suggestion'
  ok: boolean
  matching?: Record<string, string>
  error?: string
}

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
  /** The active version's schedule trigger, when it has one. */
  trigger?: ScheduleTrigger
  /** The longest single pause the active version's repeats can take, in seconds (absent without repeats). */
  longestPauseSeconds?: number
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
  /** True when the guided AI builder made it: the builder makes the workflow, so no Create draft / Replay. */
  guided: boolean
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

/**
 * `drafting-test-key` reply (add-guided-builder task 4.4's test button): a
 * MINIMAL live call against the provider with the STORED key. `ok: true`
 * echoes the tested model; `ok: false` carries the honest mapped error
 * (bad key, quota, network — the `DraftingApiError` vocabulary). The key
 * itself never appears in the reply or in any log (it travels in a request
 * header only, pinned by both providers' tests).
 */
export interface DraftingTestKeyReply {
  type: 'drafting-test-key-result'
  ok: boolean
  /** The tested model (echoed on success). */
  model?: string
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

/* ------------------------------------------------------------------ */
/* Guided-builder replies + events (add-guided-builder tasks 3.1–3.6)  */
/* ------------------------------------------------------------------ */

/** One answered model question (`builder-answer-questions` payload; ids from the status). */
export interface BuilderQuestionAnswer {
  id: string
  question: string
  answer: string
}

/**
 * The pending proposal as the panel renders it: the step number, the action
 * (kind/target-id/value/expect in plain words), the target's masked outline
 * entry, and HOW it will run — `auto` (runs without asking, decision 2) or
 * `needs-approval` (the panel must approve first). A money-blocked proposal
 * never reaches a proposal state (the step is refused outright); the notice
 * rides the status's `moneyBlocked`.
 */
export interface BuilderProposalView {
  step: number
  kind: string
  targetId: string
  value?: string
  expectText?: string
  entry: import('../content/outline').OutlineEntry | null
  effect: 'auto' | 'needs-approval'
  /** The other site this step's link opens: the panel asks for access to it with the approval. */
  leavesTo?: string
  /** True when the step ALREADY ran and opened that site in a new tab (allowing moves the session there). */
  inNewTab?: boolean
  /** The new tab's address cannot be read: the user names its site (`siteHint` pre-fills the field). */
  siteUnknown?: boolean
  siteHint?: string
  /** The steps from this one on are done for each item of a list: how many it has now, and the first names. */
  each?: { count: number; names: string[] }
  /** The read is inside each item of the list the page shows: how many rows there are and in how many of them the field was found. */
  inRow?: { count: number; presentIn: number }
  /** The step is one of several similar items and every item is allowed: the user may choose "all N items" (preselected when `each` is set). */
  similar?: { count: number; names: string[] }
  /** The user made the step with a button: the AI has no part in it. */
  userMade?: boolean
  /** The step is a comparison of a condition on the shown page or item (a read the extension compares). */
  condition?: {
    is: BuilderConditionIs
    value: string
    as?: 'number'
    decimal?: '.' | ','
    /** A further comparison of the open condition; `earlier` are the sentences of its comparisons so far. */
    further?: boolean
    earlier?: string[]
    join: 'all' | 'any'
  }
  /** The step goes on to the next result pages; page 2 was opened and counted. */
  pages?: { by: 'link' | 'number'; itemsOnNextPage: number; itemsOnFirstPage: number }
  /** The step saves one row for each item (nothing runs on the page). */
  row?: { columns: Array<{ name: string; from: string }>; file: string; /** A Google file the rows are added to instead of a CSV file. */ to?: 'google_sheet' | 'google_doc' }
}

/** The ways a comparison of a condition reads (add-condition-paths-tabs-and-google-files). */
export type BuilderConditionIs = 'contains' | 'not_contains' | 'equals' | 'not_equals' | 'less' | 'less_or_equal' | 'greater' | 'greater_or_equal' | 'empty' | 'not_empty'

/** The condition that was just confirmed and still takes comparisons, a join and a choice for "not met". */
export interface BuilderOpenCondition {
  id: string
  join: 'all' | 'any'
  otherwise: 'skip' | 'path'
  comparisons: string[]
  /** No step follows it yet: the join and the choice can still change. */
  canChange: boolean
  canAddMore: boolean
}

/** The three automatic per-step checks + the one-line result (decision 3). */
export interface BuilderStepResultView {
  step: number
  resultLine: string
  checks: { expectedMet: boolean; locatorUnique: boolean; noOpenEffectQuestion: boolean }
  checkNotes: string[]
  /** True when the target's locators matched several elements (the overlay shows "N matches"). */
  ambiguous?: boolean
  /** A condition's verdict on the shown item: true when it matches. */
  conditionMatched?: boolean
  /** The result of each comparison of the condition, in order. */
  comparisons?: Array<{ sentence: string; met: boolean; unreadable?: 'left' | 'right'; reason?: 'none' | 'several' | 'unclear' }>
  /** A number comparison on a text whose decimal sign is unclear: the user answers first. */
  needsDecimal?: boolean
  /** What stood there when a condition did not match (its beginning). Shown here only; never sent to the AI. */
  readText?: string
}

/** Something still open when the user says "That's everything". */
export interface BuilderLooseEnd {
  text: string
  /** The repeat it is about, and what settles it. */
  repeatId?: string
  action?: 'end' | 'try'
}

/** One confirmed step as the step list shows it. */
export interface BuilderStepView {
  id: string
  /** Its number in the list, from 1. */
  number: number
  kind: 'tab' | 'open' | 'click' | 'download' | 'read' | 'condition' | 'comparison' | 'row' | 'type' | 'choose' | 'tick' | 'wait' | 'save'
  /** What the step does, verb first, without the element's long name. */
  title: string
  /** The element's name, when the title does not say it. */
  detail?: string
  /** kind 'read': the name the value is kept under (a column of a saved row). */
  value?: string
  /** The step is inside repeats that stand inside each other: 2 or 3 (a list on an item's page); absent on the first level. */
  level?: number
  /** The step has an element, so the user can show it again ("Change"). */
  canChange?: true
  /** What can be changed in place, without the page or the AI. */
  edit?: { name?: string; file?: string; comparison?: { is: BuilderConditionIs; value: string; as?: 'number'; decimal?: '.' | ',' } }
}

/** One path of a condition, as its own block in the step list. */
export interface BuilderPathBlock {
  conditionId: string
  side: 'then' | 'else'
  /** "If yes" or "Otherwise". */
  name: string
  /** The path is open: the next step is made in it. */
  open: boolean
  steps: BuilderStepView[]
}

/** The steps done for each item of a list, shown together. */
export interface BuilderStepBlock {
  /** The id of the step that starts the repeat. */
  repeatId: string
  count: number
  /** The repeat goes on to the next result pages. */
  pages: boolean
  /** Not ended yet: the next step is repeated too. */
  open: boolean
  tried: boolean
  /** Trying it on other items makes sense (more than one item, and something to see). */
  triable: boolean
  /** Each item is opened; false when it is read inside the list itself. */
  opensItems: boolean
  steps: BuilderStepView[]
  /** The pauses set on this repeat (the defaults apply to what is missing). */
  pause?: { items?: { unit: string; min: number; max?: number }; pages?: { unit: string; min: number; max?: number } }
  /** The entry that ended it (removing it goes on with the item). */
  endStepId?: string
  /** The entry that added the result pages. */
  pagesStepId?: string
}

/**
 * The last provider-send failure's structured facts (Gap 3 of the
 * session/protocol task): the cap vocabulary mirrors `DraftingFlowReply`'s
 * errorKind/capScope/resetsAt fields, with `capScope` widened by `'trial'`
 * for the hosted relay's global daily trial cap (`429 trial-capacity`). The
 * mapped kind for the relay's 402 is `plan-required` and for the trial cap
 * `trial-capacity` (the relay's own refusal names — the panel renders them
 * directly).
 */
export interface BuilderLastError {
  kind: string
  scope?: 'month' | 'workflow' | 'trial'
  resetsAt?: string
  message?: string
}

/**
 * The live guided-builder session as the panel renders it (the wire shape;
 * `builder/session.ts` imports it and every `builder-event` /
 * `builder-result` carries it verbatim). Everything on the wire is masked
 * page text (outline entries, placeholders) or product text — never a
 * masking mapping, never raw field values.
 */
/** The card's destination: where the rows go. */
export type BuilderSavingDestination = 'new_sheet' | 'existing_sheet' | 'google_doc' | 'csv'

/** What the panel changes on the card; the values are ticked by id. */
export interface BuilderSavingPatch {
  destination?: BuilderSavingDestination
  name?: string
  ticked?: string[]
  /** The ticked values a filled Sheet cell may be replaced for. */
  overwrite?: string[]
}

/** The "Save data" card as the panel draws it. The Sheet's own column names are NOT here: they stay in the panel. */
export interface BuilderSavingView {
  destination: BuilderSavingDestination
  name: string
  values: Array<{ id: string; column: string; kind: 'read' | 'address' | 'date'; ticked: boolean; overwrite?: boolean }>
  /** The names of the ticked columns, in order: the header of a new Sheet, and the names to match for an old one. */
  columns: string[]
  /** One row for each item (inside a repeat) or for each run (outside). */
  perItem: boolean
  changing: boolean
  problem: string | null
  /** One example row: the column and what the shown page gives it. Only for the panel; never sent to an AI. */
  example: Array<{ column: string; value: string }>
}

/** What sits beside "Save data": the values read and not saved. */
export interface BuilderSaveHint {
  unsaved: string[]
  /** A saving step exists: the button opens it again. */
  saves: boolean
}

export type LedHelpReason = 'no' | 'stuck' | 'take-over' | 'undo' | 'missing' | 'change' | 'stopped'

export interface BuilderSessionStatus {
  /** Present on an AI-led session: what its card shows. */
  led?: {
    /** The question about the step that waits for "Yes" or "No"; null while none waits. */
    question: string | null
    /** What the question is about when it is not one step. */
    ask?: 'itemDone' | 'back' | 'nextPages' | 'finished' | 'onlyWhen' | 'drop' | 'pay'
    /** The texts found for a field, to tick; `without` pages of the `looked` ones do not have the field. */
    choice?: { texts: Array<{ text: string; count: number; ticked: boolean }>; looked: number; without: number }
    /** Other items are being looked at. */
    looking?: true
    say: string
    /** What the last kept step did, offered to undo; `sent`: it sent data, so the site may have changed. */
    last: { stepId: string; line: string; sent?: true } | null
    /** What the AI did, oldest first, in plain words. A try and a step that changed something are no part of the workflow. */
    done?: Array<{ line: string; tried?: true; changed?: true }>
    /** A repeat is open that can be cut down to the one item it was made on. */
    onlyThisOne?: true
    /** Why the help card is open. */
    help: { reason: LedHelpReason; looked?: string; tried?: string; items?: true } | null
    /** Times "No" was said since a step was last kept: after two the card asks for pointing. */
    noes: number
  }
  workflowId: string
  name: string
  /** The granted origin (bare hostname). */
  origin: string
  startUrl: string
  goal: string
  provider: 'hosted' | DraftingProviderId
  /**
   * 'goal-set' initial · 'proposing' a model turn is in flight ·
   * 'first-request' the FIRST model request is composed and HELD (the
   * privacy gate — nothing is sent until `builder-send-request` arrives;
   * `builder-cancel` still works from here) · 'approval' a proposal awaits
   * the panel's approve/reject · 'running' the step executes · 'confirm'
   * the step ran + checks done, awaiting confirm/reject · 'effect-question'
   * the data-sent hold · 'questions' the model asked ≤3 · 'pick' pick mode
   * armed / a pick awaits its choice · 'screenshot' a screenshot request
   * awaits grant/deny · 'value' a proposed step needs a value the user must
   * type · 'standing-questions' the done claim was accepted, the two
   * standing answers await confirmation · 'replay' the cold replay runs ·
   * 'replay-failed' it failed: test again, or point at the failing step again ·
   * 'draft-ready' the draft is stored and the replay is decided (approval
   * hand-off) · 'limit-reached' the attempt budget ran out (draft + report
   * kept) · 'next-step' pointing is paused or could not start
   * and no AI request is sent while it waits · 'error' an honest failure (the session stays; the next user
   * action retries).
   */
  status:
    | 'goal-set'
    | 'first-request'
    | 'proposing'
    | 'next-step'
    | 'approval'
    | 'running'
    | 'confirm'
    | 'effect-question'
    | 'questions'
    | 'pick'
    | 'screenshot'
    | 'value'
    | 'standing-questions'
    | 'replay'
    | 'replay-failed'
    | 'draft-ready'
    | 'limit-reached'
    | 'error'
  /**
   * Which kind of session this is (design decision 8): 'build' drafts a NEW
   * workflow lineage; 'edit' revises an EXISTING approved workflow (its
   * `workflowId` names the edited lineage and its draft lands as a new
   * version of it).
   */
  mode: 'build' | 'edit'
  startedAt: string
  /** Confirmed steps in the session log (rejected steps never enter it). */
  stepCount: number
  /** AI turns this session sent, and the session's turn cap. */
  turnsUsed?: number
  turnsMax?: number
  /** The model's last plain words for the user (may be empty mid-loop). */
  say: string
  /** The instruction the AI is carrying out now (null while waiting or on an older session). */
  instruction: { kind: 'user' | 'suggest' | 'fix'; text: string } | null
  /** The words to offer again after a question was answered by pointing. */
  keptWords?: string
  /** The confirmed steps as the workflow will run them, the steps for each item together. */
  stepList: Array<BuilderStepView | BuilderStepBlock | BuilderPathBlock>
  /** The condition that can still take comparisons, or its join and choice changed. */
  openCondition?: BuilderOpenCondition | null
  /** The path the next step belongs to (two paths are being built). */
  /** The tabs of the session once a second one was opened: the names, `main` first, and the one being worked in. */
  tabs?: { names: string[]; active: string } | null
  openPath?: { side: 'then' | 'else'; name: string; steps: number; /** Whether the page shown leads to this path (null: not known yet). */ fits?: boolean | null; /** A list is open and the page shown does not fit: "Find one that goes this way" can look through it. */ canFind?: boolean } | null
  /** A confirmed step is being changed: the next step takes its place. `broken`: the later steps that do not work after it. */
  change?: { stepId: string; number: number; title: string; broken: string[] | null } | null
  /** An edit session's change request, in the user's words. */
  changeRequest?: string
  /** status 'replay-failed': the steps "Show the failing step again" takes out. */
  replayRemoves?: string[]
  /** Removing a step that opens a page or starts a repeat takes the later steps too: the panel asks first, naming them. */
  /** The open "Save data" card, or null. */
  saving?: BuilderSavingView | null
  /** Set when a value was read or a repeat is open: "Save data" is offered, with what is not saved yet. */
  saveHint?: BuilderSaveHint | null
  removeQuestion?: { stepId: string; steps: string[]; /** The step is a condition: its comparisons and path steps go with it. */ condition?: true } | null
  /** "That's everything" found loose ends: named, each with what settles it. */
  looseEnds?: BuilderLooseEnd[] | null
  /** The last trial of a repeat on other items. */
  trial?: import('../builder/store').BuilderTrial | null
  /** A repeat for every item is open: how many items the page has now. */
  openRepeat: { count: number } | null
  /** 'next-step': the page is not where the last confirmed step ended (nothing is sent until the user chooses). */
  movedByHand: { from: string; to: string } | null
  /** A product notice for the user (a refused "That's everything", a repeat that could not be ended). Never AI text. */
  notice: string | null
  /**
   * The next model request's text, masked, set every time the session
   * composes a turn to send. In 'first-request' it is HELD with
   * `isFirst: true` until `builder-send-request`; every later send refreshes
   * it with `isFirst: false` as it goes out. NEVER carries the masking value
   * map (the privacy spec: masked placeholders only).
   */
  pendingRequest: { text: string; isFirst: boolean } | null
  /**
   * The last provider-send failure's structured facts (cap scope + reset
   * instant + plan-required), null after a send succeeds. Mirrored onto the
   * `builder-result` reply's errorKind/capScope/resetsAt fields.
   */
  lastError: BuilderLastError | null
  /** status 'approval': the proposal awaiting approve/reject. */
  proposal: BuilderProposalView | null
  /** The built workflow saves files: finishing asks Chrome for the downloads permission. */
  needsDownloads?: boolean
  /** The user points in another tab: offer to continue there (`site` empty when unreadable). */
  tabMove?: { site: string }
  /** status 'confirm': the ran step's checks + one-line result. */
  stepResult: BuilderStepResultView | null
  /** status 'questions': the model's questions with panel-side ids. */
  questions: Array<{ id: string; question: string; options?: string[] }> | null
  /** status 'screenshot': why the model asked (shown before the grant). */
  screenshotReason: string | null
  /** status 'pick': the picked element's outline entry (null outside the outline). */
  picked: import('../content/outline').OutlineEntry | null
  /** The group the picked element belongs to and the user's choice (absent: it stands alone, or nothing is picked). */
  pickedGroup?: BuilderPickedGroupView | null
  /** The picked element is the next link or a number of a pager, and a repeat was just ended: it can go through all result pages. */
  pickedPager?: boolean
  /** The words name another caption than the picked element's: which one is meant? Values are shown here only. */
  captionQuestion?: { instruction: string; options: Array<{ caption: string; value: string }> } | null
  /** status 'value': the input name awaiting the user's value. */
  pendingValueName: string | null
  /** status 'effect-question': the step the question is held for (plain words). */
  effectQuestionStep: string | null
  /** status 'standing-questions': the answers to confirm (pre-filled from the start screen). */
  standingAnswers: import('@bwa/drafting').StandingAnswers | null
  /**
   * status 'draft-ready' / 'replay': the stored draft hand-off. On an edit
   * session `changeNote` carries the plain-text change note stored with the
   * version (≤500 chars — the document's `changeNote` field).
   */
  draft: { version: number; replayPassed: boolean | null; replayError?: string; changeNote?: string } | null
  /** status 'limit-reached'/'error': the honest failure text. */
  error: string | null
  /** The money block notice when a proposal was refused outright (decision 2). */
  moneyBlocked: string | null
}

/** Reply to every `builder-*` panel request: the outcome + the fresh status. */
export interface BuilderResultReply {
  type: 'builder-result'
  /** The request `type` this reply answers. */
  request: PanelToBackground['type']
  ok: boolean
  error?: string
  /** The session after the request; null when none exists. */
  session: BuilderSessionStatus | null
  /** `builder-start` ok: the workflow lineage the session will draft into. */
  workflowId?: string
  /**
   * Structured cap/plan failure facts (the session/protocol task's Gap 3),
   * mirrored from the session's `lastError` when a provider send failed:
   * field NAMES mirror `DraftingFlowReply`; `capScope` is widened by
   * `'trial'` for the hosted relay's global trial cap.
   */
  errorKind?: string
  capScope?: 'month' | 'workflow' | 'trial'
  resetsAt?: string
}

/**
 * PUSHED to the panel after every session state change (background → panel,
 * fire-and-forget). The panel re-renders from `session`; no other builder
 * event shapes exist — one union, one renderer.
 */
export interface BuilderEvent {
  type: 'builder-event'
  session: BuilderSessionStatus
}

/**
 * The usage row the builder session records per AI send (task 6.1), as the
 * panel's debug view reads it — counts and sizes ONLY (the store's privacy
 * rule: no prompt, answer or outline text). `route` 'hosted' rows carry
 * null tokens/cost (the server's ledger owns them) but the same
 * attribution, so session totals stay consistent across routes.
 */
export type BuilderUsageRow = import('../builder/usage').BuilderUsageRow

/** The sums over one `builder-usage` reply's rows (null tokens count as 0). */
export interface BuilderUsageTotals {
  calls: number
  inputTokens: number
  outputTokens: number
  costMicroUsd: number
}

/**
 * `builder-get-usage` reply (task 6.1): the device usage store's rows,
 * oldest first — one session's when the request carried `sessionId`,
 * every stored row otherwise (the store caps at the newest 500) — and
 * `totals` summed over exactly those rows.
 */
export interface BuilderUsageReply {
  type: 'builder-usage'
  /** Present only when the request filtered to one session. */
  sessionId?: string
  rows: BuilderUsageRow[]
  totals: BuilderUsageTotals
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
  'go-on-now': OperationResult
  'builder-suggest-matching': MatchingSuggestionReply
  'run-on-demand': RunAcceptedReply
  'run-self-test': RunAcceptedReply
  'start-trial-run': RunAcceptedReply
  'confirm-trial-run': OperationResult
  'set-no-other-items': OperationResult
  'set-effect-confirmed': OperationResult
  'resume-schedule': OperationResult
  'set-success-notices': OperationResult
  'set-schedule': OperationResult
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
  'drafting-test-key': DraftingTestKeyReply
  'connector-prepare-share': ConnectorShareTextReply
  'connector-share-recording': ConnectorShareResultReply
  'connector-delete-recording': OperationResult
  'workflow-rename': OperationResult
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
  /* Guided builder (add-guided-builder): one shared reply shape — the
     `request` field names which request it answers; `builder-event` is the
     pushed state change (spontaneous, not a request reply). */
  'builder-get-state': BuilderResultReply
  'builder-start': BuilderResultReply
  'builder-cancel': BuilderResultReply
  'builder-approve-step': BuilderResultReply
  'builder-reject-step': BuilderResultReply
  'builder-confirm-step': BuilderResultReply
  'builder-cancel-step': BuilderResultReply
  'builder-led': BuilderResultReply
  'builder-stop': BuilderResultReply
  'builder-change-step': BuilderResultReply
  'builder-change-answer': BuilderResultReply
  'builder-edit-step': BuilderResultReply
  'builder-next-step': BuilderResultReply
  'builder-suggest-step': BuilderResultReply
  'builder-finish': BuilderResultReply
  'builder-end-repeat': BuilderResultReply
  'builder-drop-instruction': BuilderResultReply
  'builder-answer-effect': BuilderResultReply
  'builder-answer-questions': BuilderResultReply
  'builder-pick-start': BuilderResultReply
  'builder-use-tab': BuilderResultReply
  'builder-pick-stop': BuilderResultReply
  'builder-pick-group': BuilderResultReply
  'builder-pick-caption': BuilderResultReply
  'builder-pick-choice': BuilderResultReply
  'builder-set-value': BuilderResultReply
  'builder-edit-condition': BuilderResultReply
  'builder-condition-choice': BuilderResultReply
  'builder-end-path': BuilderResultReply
  'builder-open-tab': BuilderResultReply
  'builder-go-to-tab': BuilderResultReply
  'builder-find-path-item': BuilderResultReply
  'builder-remove-last-step': BuilderResultReply
  'builder-remove-step': BuilderResultReply
  'builder-try-repeat': BuilderResultReply
  'builder-repeat-pause': BuilderResultReply
  'builder-add-row': BuilderResultReply
  'builder-saving': BuilderResultReply
  'builder-grant-screenshot': BuilderResultReply
  'builder-standing-answers': BuilderResultReply
  'builder-send-request': BuilderResultReply
  'builder-retry-turn': BuilderResultReply
  'builder-retry-replay': BuilderResultReply
  'builder-fix-replay': BuilderResultReply
  'builder-event': BuilderEvent
  /* Task 6.1's debug seam: its own reply shape (a data read, not a session
     mutation — the one builder request BuilderResultReply does not answer). */
  'builder-get-usage': BuilderUsageReply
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
  | { type: 'resolve-locator'; runId: string; stepId: string; locators: Locator[]; within?: ScopeWire }
  /** Dispatch one plain DOM event onto the matched element. */
  | { type: 'dispatch-event'; runId: string; stepId: string; locator: import('@bwa/interpreter').Locator; event: PlainEvent; within?: ScopeWire }
  /** Observer-based wait inside the page until every check holds or the deadline passes. */
  | { type: 'wait-for'; runId: string; stepId: string; check: WaitCheck; deadlineIso: string }
  /** Resolve + read the target (ranked-locator info, nearby text, field value). */
  | { type: 'read-page'; runId: string; stepId: string; target: ScopedTarget }
  /**
   * Read EVERY row of a scoped list/table target (add-watch-workflows task
   * 2.2): the same `within` scope resolution as `read-page`, then all
   * visible elements inside the resolved container answering the FIRST
   * locator with any match — page order, zero rows a valid answer (an empty
   * list). Table rows carry their cells by column-header name.
   */
  | {
      type: 'read-rows'
      runId: string
      stepId: string
      target: ScopedTarget
      /** Collect columns to read inside each row (add-workflow-memory task 3.4); absent for a Watch compare. */
      columns?: Array<{ name: string; field?: string; locators?: string[]; read?: 'text' | 'link' }>
    }
  /**
   * The next result page of a repeat (`loop.pages`): `probe` reports whether a
   * usable control exists, `click` clicks it. Only visible controls count.
   */
  | { type: 'next-page'; runId: string; stepId: string; spec: { by: 'link' | 'number'; target: string[] }; currentPage: number; act: 'probe' | 'click' }
  /** What tells the items of a list apart: each one's link, else its text (one call for the whole page). */
  | { type: 'item-identities'; runId: string; stepId: string; locators: string[] }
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
  'dispatch-event': { type: 'dispatch-event-result'; ok: boolean; error?: string; /** Not clicked: a clear payment button of this name. */ paymentButton?: string }
  'wait-for': { type: 'wait-for-result'; result: WaitOutcome }
  'read-page': { type: 'read-page-result'; result: ReadResult; frameUrl?: string }
  'read-rows': {
    type: 'read-rows-result'
    result: import('@bwa/interpreter').RowsReadResult
    frameUrl?: string
  }
  'next-page': { type: 'next-page-result'; pagerSeen: boolean; nextFound: boolean; ok?: boolean; error?: string; frameUrl?: string; /** Not clicked: a clear payment button of this name. */ paymentButton?: string }
  'item-identities': { type: 'item-identities-result'; matched: boolean; items: Array<{ link?: string; text: string }>; frameUrl?: string }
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
export type ExternalToBackground =
  | { type: 'bring-window-forward'; site: string }
  /** The file page's answer (add-condition-paths-tabs-and-google-files 6.3): the nonce of the choice started in the panel and the picked file. */
  | { type: 'google-file-chosen'; nonce: string; fileId: string; name: string; mimeType: string }
  /** The connect page's answer (add-ai-led-building 2.2): the panel's nonce and an ordinary pairing code. */
  | { type: 'connect-device'; nonce: string; code: string }

export interface ConnectDeviceReply {
  type: 'connect-device-result'
  ok: boolean
  error?: string
}

export interface GoogleFileChosenReply {
  type: 'google-file-chosen-result'
  ok: boolean
  /** One sentence for the person when the file was not taken. */
  error?: string
}

export interface BringWindowForwardReply {
  type: 'bring-window-forward-result'
  ok: boolean
  error?: string
}

export type BackgroundToExternal = BringWindowForwardReply | GoogleFileChosenReply | ConnectDeviceReply | NotImplementedReply

/* ------------------------------------------------------------------ */
/* Background ↔ builder frame content script (add-guided-builder)      */
/* ------------------------------------------------------------------ */

/**
 * Commands the builder session (background) sends the dynamically
 * registered builder-frame script (`entrypoints/builder-frame.ts`, ISOLATED
 * world, one instance per frame). A SEPARATE union from `BackgroundToContent`
 * on purpose: the run adapter's inpage script ignores these (its guard does
 * not match) and the builder frame ignores run traffic — the two content
 * scripts never answer each other's commands. Every command carries
 * `sessionId` so a frame can drop stale traffic after a session ends.
 */
export type BuilderToContent =
  /** Build a fresh outline; the frame KEEPS the id → element index and returns the masking ONCE. */
  /** `keep`: an id of the previous outline whose element is described again in the new one (`kept`). */
  /** `marks`: number list items and flag pagers (the AI-led building); the frame keeps doing so for this session. */
  | { type: 'builder-outline'; sessionId: string; keep?: string; marks?: boolean }
  /**
   * Remember which elements are on the page now (before an action). A later `builder-outline` with `marks`
   * in the same document lists what appeared since then first, and says so in `appeared`.
   */
  | { type: 'builder-mark-seen'; sessionId: string }
  /** The web address of an item: of the link the element is in, or of the only link inside it. */
  | { type: 'builder-item-link'; sessionId: string; locator: string }
  /** The `{"outline":"more","near":id}` follow-up from the already-built index. */
  | { type: 'builder-outline-more'; sessionId: string; near: string }
  /** The `{"outline":"region","landmark":name}` follow-up. */
  | { type: 'builder-outline-region'; sessionId: string; landmark: string }
  /**
   * Highlight the proposal target (3px amber, "Step N: kind", scrolled into
   * view) and compute the element's ranked locator candidates. `ok: false`
   * with `reason: 'unknown-id'` names a stale/unknown outline id.
   */
  /** `whole`: a rule about words reads this, so a part of a section or list stands for all of it. */
  | { type: 'builder-highlight-proposal'; sessionId: string; id: string; step: number; kind: string; whole?: true }
  /**
   * Resolve one locator in this frame and show EVERY match numbered ("N
   * matches") — the ambiguity display when a target's candidates are not
   * unique (decision 5's several-matches state).
   */
  | { type: 'builder-highlight-locator'; sessionId: string; locator: string }
  /** Find a list again whose own locator no longer answers, from the recorded locators of one of its items. */
  | { type: 'builder-find-list'; sessionId: string; itemLocators: string[] }
  /** Is this element on the page? Nothing is read or clicked. `rows`: look inside the rows of this list; `mark`: outline it as the element a step uses now. */
  | { type: 'builder-find-element'; sessionId: string; locators: string[]; rows?: string; mark?: true }
  /**
   * Result pages: what the user pointed at is the next link (`link`) or any
   * number of a pager (`number`, with the pager's container as the target).
   */
  | { type: 'builder-pager'; sessionId: string; id: string }
  /** Look for (`probe`) or click (`open`) the control to the page after `currentPage` (counted from 1). */
  | { type: 'builder-next-page'; sessionId: string; spec: { by: 'link' | 'number'; target: string[] }; currentPage: number; act: 'probe' | 'open' }
  /** Remove every builder visual in this frame. */
  | { type: 'builder-clear-highlight'; sessionId: string }
  /** Arm pick mode in this frame; the picked element arrives as `builder-picked`. */
  /** `resume`: point again with the last picked element and its group, so the user can take an element out. */
  | { type: 'builder-pick-start'; sessionId: string; resume?: true }
  /** Disarm pick mode (the panel's "Stop pointing"). */
  | { type: 'builder-pick-stop'; sessionId: string }
  /**
   * The caption (or column heading) of the picked element, and the other
   * captions on the page with their values. Device-only: the panel shows them,
   * the AI never gets them (add-point-first-building design decision 5).
   */
  | { type: 'builder-captions'; sessionId: string; id: string }
  /**
   * The page's captions with their short texts (add-ai-led-building design decision 12). Only the checked field's texts may go to the AI.
   * With `words`, a field whose text is too long to be listed says which of these words are in it, never the text itself.
   */
  | { type: 'builder-fields'; sessionId: string; words?: string[] }
  /** The outline's own entry for a caption on the page (a pick that names the caption, never its value). */
  | { type: 'builder-caption-entry'; sessionId: string; caption: string }
  /**
   * The row the picked element sits in and the locators that find the same field in any row
   * (add-point-first-building decision 6). With `rows`, the rows are those of the open repeat.
   */
  | { type: 'builder-row'; sessionId: string; id: string; rows?: string }
  /**
   * What the next click means while pointing (add-point-first-building,
   * design decision 1): `only` picks the clicked element instead, `all`
   * adds it to the group or, when the group holds it, removes it.
   */
  | { type: 'builder-pick-mode'; sessionId: string; mode: 'only' | 'all' }
  /** Picks the element around the picked one, or the smaller one again. */
  | { type: 'builder-pick-resize'; sessionId: string; direction: 'larger' | 'smaller' }
  /**
   * Execute ONE step in this frame (decision 1: the extension acts, as a
   * one-step run): resolve `locators`, apply the action, then evaluate
   * `expect` with the interpreter's assertion logic. `value` arrives ALREADY
   * RESOLVED by the background (placeholder → captured value); `extractName`
   * names the variable an `extract` fills. navigate steps NEVER arrive here —
   * they run background-side in the session tab.
   */
  | {
      type: 'builder-run-step'
      sessionId: string
      step: number
      kind: 'click' | 'type' | 'select' | 'check' | 'extract' | 'wait_for' | 'download' | 'save_page'
      locators: string[]
      within?: { role: string; containsText: string }
      /** Resolve the locators inside this row of the list (a read inside the current item). */
      inRow?: { items: string[]; position: number }
      value?: string
      extractName?: string
      expect?: { textVisible?: string; fieldEquals?: string; elementPresent?: string; timeoutMs?: number }
      /** The user said yes to this one payment (AI-led building): the button's words as they were then. */
      payment?: string
    }
  /** Evaluate `expect` against the CURRENT page (the background's navigate follow-up). */
  | { type: 'builder-check-expect'; sessionId: string; step: number; expect: { textVisible?: string; fieldEquals?: string; elementPresent?: string; timeoutMs?: number } }
  /** True when the page sent data within the window AFTER `sinceIso` (decision 2's observer). */
  | { type: 'builder-data-sent-since'; sessionId: string; sinceIso: string }
  /** The addresses the page opened in new tabs at or after `sinceIso` (window.open, new-tab links). */
  | { type: 'builder-opened-urls-since'; sessionId: string; sinceIso: string }
  /** Visible textual-field boxes (viewport coordinates) for the screenshot mask. */
  | { type: 'builder-field-rects'; sessionId: string }
  /** Cheap page probe: current URL + document readiness (the navigate wait). */
  | { type: 'builder-page-status'; sessionId: string }

/** Reply map for the builder frame commands (rides the request's sendResponse). */
export interface BuilderContentReplyMap {
  'builder-outline': {
    type: 'builder-outline-result'
    /** The kept element under its new id; null when it is gone. Present only when `keep` was asked for. */
    kept?: import('../content/outline').OutlineEntry | null
    outline: import('../content/outline').PageOutline
    /** Device-side masking mappings — returned ONCE per outline build, never with the outline again. */
    masking: import('../content/outline').OutlineMasking[]
    url: string
    /** Present with `marks` when `builder-mark-seen` was answered by this same document: what appeared since. */
    appeared?: import('../content/outline').OutlineAppeared
  } | null
  'builder-mark-seen': { type: 'builder-mark-seen-result'; ok: true }
  'builder-item-link': { type: 'builder-item-link-result'; ok: boolean; href?: string }
  'builder-outline-more': {
    type: 'builder-outline-more-result'
    outline: import('../content/outline').PageOutline
    /** Present ONLY when the frame rebuilt (every old id was stale after a navigation). */
    masking?: import('../content/outline').OutlineMasking[]
  } | null
  'builder-outline-region': {
    type: 'builder-outline-region-result'
    outline: import('../content/outline').PageOutline
    /** Present ONLY when the frame rebuilt (every old id was stale after a navigation). */
    masking?: import('../content/outline').OutlineMasking[]
  } | null
  'builder-highlight-proposal': {
    type: 'builder-highlight-proposal-result'
    ok: boolean
    reason?: 'unknown-id' | 'no-outline'
    entry?: import('../content/outline').OutlineEntry
    /** The element's ranked locator candidates (the run + the log step use these). */
    locators?: Array<{ locator: string; matches: number; within?: string }>
    /** The absolute http(s) address of the link the target is in, or of the only link inside it (navigate steps run from it). */
    href?: string
    /** The target is a link that leads to a web address (not `#…` or a script). */
    webLink?: boolean
    /** The clear payment button a click on the target would press, or null when it is none. */
    paymentName?: string | null
    /** What the control a click here activates is called, all of it. */
    pressLabel?: string
    /** The target is a password field: the AI never types into it. */
    password?: true
    /** The list this element is one item of (for "for each item" steps). */
    similar?: import('../content/similarItems').SimilarItems
  }
  'builder-highlight-locator': { type: 'builder-highlight-locator-result'; matched: boolean; matches: number }
  'builder-find-element': { type: 'builder-find-element-result'; found: boolean }
  'builder-find-list': { type: 'builder-find-list-result'; list?: { locator: string; count: number } }
  'builder-pager': { type: 'builder-pager-result'; ok: boolean; by?: 'link' | 'number'; target?: string[]; reason?: string }
  'builder-next-page': { type: 'builder-next-page-result'; pagerSeen: boolean; nextFound: boolean }
  'builder-clear-highlight': { type: 'builder-clear-highlight-result' }
  'builder-pick-start': {
    type: 'builder-pick-start-result'
    ok: boolean
    /** Present when the frame had to (re)build its outline to arm pick mode — adopt like any outline reply. */
    outline?: import('../content/outline').PageOutline
    masking?: import('../content/outline').OutlineBuild['masking']
    /** `resume` worked: the element picked before and its group as it stands. */
    resumed?: { entry: import('../content/outline').OutlineEntry; group: BuilderGroupInfo }
  }
  'builder-pick-stop': { type: 'builder-pick-stop-result' }
  'builder-pick-mode': { type: 'builder-pick-mode-result'; ok: boolean }
  'builder-pick-resize': { type: 'builder-pick-resize-result'; ok: boolean }
  'builder-caption-entry': { type: 'builder-caption-entry-result'; ok: boolean; entry?: import('../content/outline').OutlineEntry }
  'builder-row': { type: 'builder-row-result' } & (
    | { ok: true; rows: { locator: string; count: number }; position: number; fields: string[]; presentIn: number }
    | { ok: false; reason: 'no-group' | 'no-rows' | 'not-in-row' | 'no-field' | 'several-in-row' | 'unknown-id' | 'no-outline' }
  )
  'builder-captions': {
    type: 'builder-captions-result'
    ok: boolean
    /** The picked element's own caption and the value it shows. */
    own?: { caption: string; value: string }
    others: Array<{ caption: string; value: string }>
  }
  'builder-fields': {
    type: 'builder-fields-result'
    fields: Array<{ caption: string; value: string }>
    /** The fields with a text too long for `fields`: which of the asked words are in each (never the text). */
    long: Array<{ caption: string; words: string[] }>
  }
  'builder-run-step': {
    type: 'builder-run-step-result'
    ok: boolean
    /** 'not-found' | 'ambiguous' | a plain failure message. */
    error?: string
    /** Not clicked: a clear payment button of this name. */
    paymentButton?: string
    paymentLabel?: string
    /** Nothing was done on the page: it is certain, not only that the step failed. */
    notPressed?: true
    matchedLocator?: string | null
    matchCount?: number
    /** The page URL after the action. */
    url?: string
    /** The expect checks' results (check/passed/expected) — decision 3's first check. */
    checks?: Array<{ check: string; passed: boolean; expected?: string }>
    /** An extract step's captured values (device-side page data; the log masks them). */
    extracted?: Array<{ name: string; value: string }>
  }
  'builder-check-expect': {
    type: 'builder-check-expect-result'
    checks: Array<{ check: string; passed: boolean; expected?: string }>
    url: string
  }
  'builder-data-sent-since': { type: 'builder-data-sent-since-result'; sent: boolean }
  'builder-opened-urls-since': { type: 'builder-opened-urls-since-result'; urls: string[] }
  'builder-field-rects': { type: 'builder-field-rects-result'; rects: Array<{ x: number; y: number; width: number; height: number }> }
  'builder-page-status': { type: 'builder-page-status-result'; url: string; ready: boolean; picking: boolean }
}

export type BuilderContentReply = BuilderContentReplyMap[keyof BuilderContentReplyMap]

/**
 * Spontaneous builder-frame report: the user confirmed a pick (Enter) while
 * pick mode was armed. `entry` is null when the element has no outline entry
 * (picked outside the outline) — the session tells the panel "not in the
 * outline" and the model gets it as context anyway.
 */
export interface BuilderPickedReport {
  type: 'builder-picked'
  sessionId: string
  entry: import('../content/outline').OutlineEntry | null
  /** The group the element belongs to, or null when it stands alone (add-point-first-building). */
  group?: BuilderGroupInfo | null
}

/** Esc while pointing: the page has its clicks again and the session pauses pointing. */
export interface BuilderPickCancelledReport {
  type: 'builder-pick-cancelled'
  sessionId: string
}

/** The builder frame was installed in a tab's page (top frame only): a new document has no pick mode yet. */
export interface BuilderFrameReadyReport {
  type: 'builder-frame-ready'
}

/** What the panel shows of a picked group (add-point-first-building 3.4). */
export interface BuilderPickedGroupView {
  count: number
  /** True: all of them; false: only the picked element. */
  chosen: boolean
  /** False when "All N similar" is not allowed, with the reason in `blocked`. */
  choosable: boolean
  blocked?: 'repeat-open' | 'repeat-levels'
  /** What the user's last click in the page did; 'no-rule' means these elements cannot be told apart by one rule. */
  lastClick?: 'added' | 'removed' | 'no-rule' | 'unchanged'
}

/** A group of similar elements found by the frame: the rule, the number and the items' names (never their text beyond the outline's own). */
export interface BuilderGroupInfo {
  locator: string
  count: number
  names: string[]
  /** The names of the items that are clear payment buttons: a step that clicks is refused while they are in the group. */
  paymentButtons?: string[]
  /** Every item has a web address of its own (`builder-highlight-proposal` only). */
  linked?: true
}

/**
 * Pointing went on after the first pick: a click added an element to the
 * group, took one out, or fitted no rule (and was undone). `entry` is the
 * clicked element's outline entry.
 */
export interface BuilderGroupReport {
  type: 'builder-group'
  sessionId: string
  change: 'added' | 'removed' | 'no-rule' | 'unchanged'
  entry: import('../content/outline').OutlineEntry | null
  group: BuilderGroupInfo | null
}

/** Guard for the builder frame's command set (separate from `isBackgroundToContent`). */
export function isBuilderToContent(value: unknown): value is BuilderToContent {
  return hasKnownType(value, BUILDER_TO_CONTENT_TYPES)
}

/** Guard for the frame's replies + the spontaneous pick report. */
export function isBuilderContentMessage(value: unknown): value is BuilderContentReply | BuilderPickedReport | BuilderGroupReport | BuilderPickCancelledReport | BuilderFrameReadyReport {
  return hasKnownType(value, [
    ...BUILDER_TO_CONTENT_TYPES.map((type) => `${type}-result`),
    'builder-picked',
    'builder-group',
    'builder-pick-cancelled',
    'builder-frame-ready',
  ])
}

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
  'go-on-now',
  'builder-suggest-matching',
  'run-on-demand',
  'run-self-test',
  'start-trial-run',
  'confirm-trial-run',
  'set-no-other-items',
  'set-effect-confirmed',
  'resume-schedule',
  'set-success-notices',
  'set-schedule',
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
  'builder-get-state',
  'builder-start',
  'builder-cancel',
  'builder-approve-step',
  'builder-reject-step',
  'builder-confirm-step',
  'builder-cancel-step',
  'builder-led',
  'builder-stop',
  'builder-change-step',
  'builder-change-answer',
  'builder-edit-step',
  'builder-finish',
  'builder-end-repeat',
  'builder-answer-effect',
  'builder-answer-questions',
  'builder-use-tab',
  'builder-pick-start',
  'builder-pick-stop',
  'builder-pick-resize',
  'builder-pick-group',
  'builder-pick-caption',
  'builder-pick-choice',
  'builder-set-value',
  'builder-edit-condition',
  'builder-condition-choice',
  'builder-end-path',
  'builder-open-tab',
  'builder-go-to-tab',
  'builder-find-path-item',
  'builder-remove-step',
  'builder-try-repeat',
  'builder-repeat-pause',
  'builder-add-row',
  'builder-saving',
  'builder-grant-screenshot',
  'builder-standing-answers',
  'builder-send-request',
  'builder-retry-turn',
  'builder-retry-replay',
  'builder-fix-replay',
  'builder-get-usage',
  'workflow-rename',
  'drafting-test-key',
] as const

const BUILDER_TO_CONTENT_TYPES = [
  'builder-outline',
  'builder-mark-seen',
  'builder-item-link',
  'builder-outline-more',
  'builder-outline-region',
  'builder-highlight-proposal',
  'builder-highlight-locator',
  'builder-find-list',
  'builder-find-element',
  'builder-pager',
  'builder-next-page',
  'builder-clear-highlight',
  'builder-pick-start',
  'builder-pick-stop',
  'builder-pick-mode',
  'builder-pick-resize',
  'builder-captions',
  'builder-fields',
  'builder-caption-entry',
  'builder-row',
  'builder-run-step',
  'builder-check-expect',
  'builder-data-sent-since',
  'builder-opened-urls-since',
  'builder-field-rects',
  'builder-page-status',
] as const

const BACKGROUND_TO_CONTENT_TYPES = [
  'resolve-locator',
  'dispatch-event',
  'wait-for',
  'read-page',
  'read-rows',
  'next-page',
  'item-identities',
  'is-captcha-present',
  'page-ready',
] as const

const CONTENT_TO_BACKGROUND_TYPES = [
  'resolve-locator-result',
  'dispatch-event-result',
  'wait-for-result',
  'read-page-result',
  'read-rows-result',
  'next-page-result',
  'item-identities-result',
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

const EXTERNAL_MESSAGE_TYPES = ['bring-window-forward', 'google-file-chosen', 'connect-device'] as const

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
  'builder-result',
  'builder-event',
  'builder-usage',
  'drafting-test-key-result',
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
