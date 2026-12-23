/**
 * The side panel's I/O layer (tasks 4.3 / 4.4 / 4.12): one typed helper per
 * protocol member the panel sends, over `browser.runtime.sendMessage`.
 *
 * Every helper answers a single question with a nullable reply: `null` means
 * "the background did not answer" — asleep, reloading, or the handler not
 * implemented yet (the current worker replies `not-implemented`). Callers
 * render that as an inline notice and rely on the status poll to recover;
 * nothing here throws, and the panel never uses alert().
 */

import { startConnect } from '../../account/connect'
import { isIconClicked, staysOpenAfterClick } from '../../lib/iconClick'
import { autoGrantOrRequest } from '../../lib/e2eGrant'
import { browser } from '#imports'
import type { StandingAnswers } from '@bwa/drafting'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { isBackgroundToPanel } from '../../lib/protocol'
import type {
  ApprovalResultReply,
  BackgroundToPanel,
  BuilderQuestionAnswer,
  BuilderResultReply,
  BuilderSavingPatch,
  BuilderSessionStatus,
   ConnectorShareResultReply,
  ConnectorShareTextReply,
  DeliveryStatus,
  DeliveryStatusReply,
  DraftingConfigureKeyReply,
  DraftingCopyTextReply,
  DraftingFlowReply,
  DraftingProviderId,
  DraftingStateReply,
  DraftingTestKeyReply,
  ExportWorkflowReply,
  ImportResultReply,
  MatchingSuggestionReply,
  OperationResult,
  PanelToBackground,
  BuilderUsageReply,
  RecorderDetailReply,
  RecorderDraftResultReply,
  RecorderListReply,
  RecorderReplayResultReply,
  RecorderStartResultReply,
  RecorderStepUpdate,
  RecorderStopResultReply,
  RepairApplyReply,
  RepairCopyTextReply,
  RepairFlowReply,
  RepairHandoverReply,
  RepairStateReply,
  RestoreResultReply,
  RunAcceptedReply,
  RunLogReply,
  ScheduleOwnerReply,
  StatusReply,
  StatusSnapshot,
  AutonomyHistoryReply,
  FlagRunResultReply,
  RateRunResultReply,
  RetireTestCaseResultReply,
  VersionGateReply,
  VersionGateStartedReply,
  BuilderConditionIs,
} from '../../lib/protocol'
import { loadDraftingKeys, PROVIDER_ORIGINS, type DraftingKeyStore } from '../../drafting/keys'
import { siteFromInput } from '../../lib/siteInput'
import { loadDevFlags, loadPlan, loadSettings, type DevFlags } from '../../lib/stores'
import { toPlanPanelState, type PlanPanelState } from './plan-logic'

/** One send + reply guard; `null` = no (usable) answer. */
async function send(message: PanelToBackground): Promise<BackgroundToPanel | null> {
  try {
    const reply: unknown = await browser.runtime.sendMessage(message)
    return isBackgroundToPanel(reply) ? reply : null
  } catch {
    // Extension context invalidated / worker reloading — the poll retries.
    return null
  }
}

function replyOf<T extends BackgroundToPanel>(reply: BackgroundToPanel | null, type: T['type']): T | null {
  // The discriminator check is the contract (guards in protocol.ts only
  // check `type` too); the single cast narrows to the requested reply.
  return reply !== null && reply.type === type ? (reply as T) : null
}

/* ------------------------------------------------------------------ */
/* Panel requests (one helper per protocol member)                     */
/* ------------------------------------------------------------------ */

/**
 * Boot-time health check (scaffold behaviour kept): the panel shows whether
 * the service worker answered at all, separate from `get-status` — which may
 * legitimately reply `not-implemented` until the background task groups land.
 */
export async function ping(): Promise<boolean> {
  try {
    const reply: unknown = await browser.runtime.sendMessage({ type: 'ping' })
    return isBackgroundToPanel(reply) && reply.type === 'pong'
  } catch {
    return false
  }
}

export async function getStatus(): Promise<StatusSnapshot | null> {
  const reply = await send({ type: 'get-status' })
  const status = replyOf<StatusReply>(reply, 'status')
  return status === null ? null : status.snapshot
}

export async function approveVersion(workflowId: string, version: number): Promise<ApprovalResultReply | null> {
  const reply = await send({ type: 'approve-version', workflowId, version })
  return replyOf<ApprovalResultReply>(reply, 'approval-result')
}

export async function declineVersion(workflowId: string, version: number): Promise<ApprovalResultReply | null> {
  const reply = await send({ type: 'decline-version', workflowId, version })
  return replyOf<ApprovalResultReply>(reply, 'approval-result')
}

export async function importWorkflow(doc: WorkflowDocument): Promise<ImportResultReply | null> {
  const reply = await send({ type: 'import-workflow', doc })
  return replyOf<ImportResultReply>(reply, 'import-result')
}

/**
 * Fetch the stored document for EXPORT (task 1.3 of add-store-thin-build):
 * `version` omitted → the background picks the active version, else the
 * newest. The reply carries the stored document verbatim; the panel writes
 * the file itself (blob + anchor download, ExportControl.tsx).
 */
export async function exportWorkflow(workflowId: string, version?: number): Promise<ExportWorkflowReply | null> {
  const reply = await send({ type: 'export-workflow', workflowId, ...(version !== undefined ? { version } : {}) })
  return replyOf<ExportWorkflowReply>(reply, 'export-workflow-result')
}

/**
 * The bundled sample workflow's package URL (task 1.2 of
 * add-store-thin-build): the file ships at the package root (src/public is
 * copied verbatim to the output). The panel only saves it to Downloads on
 * the user's click — importing it stays an explicit file pick; nothing
 * loads it automatically.
 */
export function sampleWorkflowUrl(): string {
  // The cast mirrors background.ts's getURL dep: WXT types getURL's
  // argument as the PublicPath union (generated), which does not know the
  // copied-verbatim package file yet.
  return browser.runtime.getURL('sample-workflow.json' as Parameters<typeof browser.runtime.getURL>[0])
}

/**
 * The bundled restricted-sites list's package URL (harden-for-public-launch
 * task 2.1): ships at the package root like the sample (src/public is
 * copied verbatim). The panel fetches it once at mount for the
 * restricted-site warnings — never fetched from the network, only from the
 * package.
 */
export function restrictedSitesUrl(): string {
  return browser.runtime.getURL('restricted-sites.json' as Parameters<typeof browser.runtime.getURL>[0])
}

export async function scheduleVersion(workflowId: string, version: number): Promise<OperationResult | null> {
  const reply = await send({ type: 'schedule-version', workflowId, version })
  return replyOf<OperationResult>(reply, 'operation-result')
}

export async function unscheduleVersion(workflowId: string, version: number): Promise<OperationResult | null> {
  const reply = await send({ type: 'unschedule-version', workflowId, version })
  return replyOf<OperationResult>(reply, 'operation-result')
}

/**
 * Restore an earlier version as the active one (task 2.3 of
 * add-version-history-and-diff). The background answers with the shared
 * `operation-result` envelope (`request` names this message); a reply for a
 * DIFFERENT request reads as "no answer" so a stale reply can never pass as
 * a restore. `ok: false` carries the store's honest reason — notably
 * `restore-without-approval`, which the caller answers by opening the
 * version's approval screen instead.
 */
export async function restoreVersion(workflowId: string, version: number): Promise<OperationResult | null> {
  const reply = await send({ type: 'restore-version', workflowId, version })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'restore-version' ? result : null
}

/**
 * Run on demand (task 3.4, design decision 5): `inputs` carries the
 * on-demand form's values; `rerun` is the confirmed "Fetch again" answer.
 */
export async function runOnDemand(workflowId: string, opts?: { inputs?: Record<string, string>; rerun?: boolean }): Promise<RunAcceptedReply | null> {
  const reply = await send({ type: 'run-on-demand', workflowId, ...(opts?.inputs !== undefined ? { inputs: opts.inputs } : {}), ...(opts?.rerun === true ? { rerun: true } : {}) })
  return replyOf<RunAcceptedReply>(reply, 'run-accepted')
}

/**
 * Resume a paused schedule (task 3.3): clears the pause and sets
 * `enabledAt` on the device. `null` = no answer; `ok: false` = nothing to
 * resume (the panel renders the error inline).
 */
export async function resumeSchedule(workflowId: string): Promise<OperationResult | null> {
  const reply = await send({ type: 'resume-schedule', workflowId })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'resume-schedule' ? result : null
}

/** When the workflow runs by itself (decision 034). */
export async function setSchedule(workflowId: string, cron: string | null): Promise<OperationResult | null> {
  const reply = await send({ type: 'set-schedule', workflowId, cron })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'set-schedule' ? result : null
}

/** Toggle the per-workflow success notices (task 6.1). */
export async function setSuccessNotices(workflowId: string, enabled: boolean): Promise<OperationResult | null> {
  const reply = await send({ type: 'set-success-notices', workflowId, enabled })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'set-success-notices' ? result : null
}

/**
 * The schedule owner for the approval screen (task 5.2, design decision
 * 8). `null` = no answer; `ownedHere: true` covers "no live owner",
 * "this device owns it" and "could not ask" — only a foreign owner with a
 * name produces the move warning.
 */
export async function getScheduleOwner(workflowId: string): Promise<ScheduleOwnerReply | null> {
  const reply = await send({ type: 'get-schedule-owner', workflowId })
  return replyOf<ScheduleOwnerReply>(reply, 'schedule-owner')
}

/** The user dismissed the device notices (withdrawals / pauses). */
export async function dismissDeviceNotices(): Promise<OperationResult | null> {
  const reply = await send({ type: 'dismiss-device-notices' })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'dismiss-device-notices' ? result : null
}

export async function engageKillSwitch(): Promise<OperationResult | null> {
  const reply = await send({ type: 'engage-kill-switch' })
  return replyOf<OperationResult>(reply, 'operation-result')
}

export async function releaseKillSwitch(): Promise<OperationResult | null> {
  const reply = await send({ type: 'release-kill-switch' })
  return replyOf<OperationResult>(reply, 'operation-result')
}

/**
 * Stop one waiting, queued or held run (add-waiting-run-stop). The shared
 * `operation-result` envelope answers; a reply for a DIFFERENT request reads
 * as "no answer" (the stale-reply rule), and `ok: false` means the run
 * already ended or resumed — the next status poll shows the truth.
 */
export async function stopRun(runId: string): Promise<OperationResult | null> {
  const reply = await send({ type: 'stop-run', runId })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'stop-run' ? result : null
}

/** "Go on now": ends the running pause of the active run (add-nested-repeats-pauses-and-live-rows). */
/** Asks the AI for a matching; nothing is sent before this call. */
export async function builderSuggestMatching(headers: string[], columns: string[]): Promise<{ ok: boolean; matching?: Record<string, string>; error?: string }> {
  const reply = replyOf<MatchingSuggestionReply>(await send({ type: 'builder-suggest-matching', headers, columns }), 'matching-suggestion')
  return reply ?? { ok: false, error: 'The suggestion could not be asked for.' }
}

export async function goOnNow(): Promise<OperationResult | null> {
  const reply = await send({ type: 'go-on-now' })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'go-on-now' ? result : null
}

/* ------------------------------------------------------------------ */
/* Readiness (add-readiness-check tasks 4.1–4.2)                        */
/* ------------------------------------------------------------------ */

/*
 * The readiness view's five sends, over the messages task group 3 landed
 * (lib/protocol.ts): run the self-test, start a trial with other values,
 * answer "Is this the right result?", record "no other items", and the
 * one-tap effect confirmations. Same rules as every wrapper above — `null`
 * means the background did not (usably) answer, and `operation-result`
 * replies must name their request or they read as "no answer".
 */

/** Run the self-test of one version (replays it with the recorded values; the report lands per version). */
export async function runSelfTest(workflowId: string, version: number): Promise<RunAcceptedReply | null> {
  const reply = await send({ type: 'run-self-test', workflowId, version })
  return replyOf<RunAcceptedReply>(reply, 'run-accepted')
}

/** Start a trial run of one version with OTHER input values (the trial's stored outcome prompts for confirmation). */
export async function startTrialRun(workflowId: string, version: number, inputs: Record<string, string>): Promise<RunAcceptedReply | null> {
  const reply = await send({ type: 'start-trial-run', workflowId, version, inputs })
  return replyOf<RunAcceptedReply>(reply, 'run-accepted')
}

/** Answer the trial prompt for one stored trial run. */
export async function confirmTrialRun(workflowId: string, version: number, runId: string, confirmed: boolean): Promise<OperationResult | null> {
  const reply = await send({ type: 'confirm-trial-run', workflowId, version, runId, confirmed })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'confirm-trial-run' ? result : null
}

/** Record the trials alternative answer: there are no other items. */
export async function setNoOtherItems(workflowId: string, version: number): Promise<OperationResult | null> {
  const reply = await send({ type: 'set-no-other-items', workflowId, version })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'set-no-other-items' ? result : null
}

/** One-tap "only shows results" confirmations for steps without a recorded effect answer (design decision 7). */
export async function setEffectConfirmed(workflowId: string, version: number, stepIds: string[]): Promise<OperationResult | null> {
  const reply = await send({ type: 'set-effect-confirmed', workflowId, version, stepIds })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'set-effect-confirmed' ? result : null
}

/**
 * Bring the automation window forward (task 6.3, design.md decision 10) —
 * the panel button next to every open sign-in request. The background
 * answers with the shared `operation-result` envelope (`request` names this
 * message); a reply for a DIFFERENT request reads as "no answer" so a stale
 * reply can never pass as success.
 */
export async function bringWindowForward(site?: string): Promise<OperationResult | null> {
  const reply = await send({ type: 'bring-window-forward', site })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'bring-window-forward' ? result : null
}

/* ------------------------------------------------------------------ */
/* Account / pairing (task 8.3)                                         */
/* ------------------------------------------------------------------ */

/**
 * Pair the device with the web app's one-time code. The shared
 * `operation-result` envelope answers (the `request` field names this
 * message); a reply for a DIFFERENT request reads as "no answer" so a
 * stale reply can never pass as success — same rule as bringWindowForward.
 */
export async function pairDevice(code: string): Promise<OperationResult | null> {
  const reply = await send({ type: 'pair-device', code })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'pair-device' ? result : null
}

/** Flush the outbox immediately ("Sync now"). */
export async function syncNow(): Promise<OperationResult | null> {
  const reply = await send({ type: 'sync-now' })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'sync-now' ? result : null
}

/** The device's pairing/delivery state for the Account section. */
export async function getDeliveryStatus(): Promise<DeliveryStatus | null> {
  const reply = await send({ type: 'get-delivery-status' })
  const status = replyOf<DeliveryStatusReply>(reply, 'delivery-status')
  return status === null ? null : status.status
}

/**
 * Restore every backed-up workflow as unapproved drafts (task 9.13). The
 * dedicated `restore-result` reply answers; any other reply reads as "no
 * answer" so a stale reply can never pass as a restore.
 */
export async function restoreFromBackup(): Promise<RestoreResultReply | null> {
  const reply = await send({ type: 'restore-from-backup' })
  return replyOf<RestoreResultReply>(reply, 'restore-result')
}

/* ------------------------------------------------------------------ */
/* Away summary (task 2.3 of add-offline-aware-scheduling)             */
/* ------------------------------------------------------------------ */

/**
 * One run's step log from run history (the away summary's item expansion —
 * the panel has no run-detail page, so the log expands in place). `null`
 * means the background did not answer; `found: false` means no history
 * record carries the runId.
 */
export async function getRunLog(runId: string): Promise<RunLogReply | null> {
  const reply = await send({ type: 'get-run-log', runId })
  return replyOf<RunLogReply>(reply, 'run-log')
}

/**
 * The user opened the away summary: `seen` flips and the badge mark clears
 * in the background (it recomputes the toolbar badge itself).
 */
export async function markAwaySummarySeen(): Promise<OperationResult | null> {
  const reply = await send({ type: 'mark-away-summary-seen' })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'mark-away-summary-seen' ? result : null
}

/* ------------------------------------------------------------------ */
/* The dev-flag read (task 4.4)                                        */
/* ------------------------------------------------------------------ */

/**
 * Reads the background-owned `devFlags` storage key through the same driver
 * seam the service worker uses (`lib/stores` → `lib/storage`, whose default
 * driver IS chrome.storage.local — no `setStorageDriver` call needed). The
 * single-writer contract stands: the worker writes flags, the panel only
 * reads. Returns null when storage is unreachable (e.g. a non-extension
 * runtime) — callers treat that as "flags off", so the recorder pilot
 * tooling (inspect / delete, the only flags left after add-store-thin-build
 * task 1.3 unflagged file import) stays hidden. Re-read on every status tick
 * so toggling a flag takes effect without reloading the panel.
 */
export async function readDevFlags(): Promise<DevFlags | null> {
  try {
    return await loadDevFlags()
  } catch {
    return null
  }
}

/**
 * add-billing (tasks 4.1/4.2): the cached plan + entitlements + the Billing
 * link, read DIRECTLY from storage the same way (the heartbeat writes the
 * cache in the service worker; the panel only reads). Null when storage is
 * unreachable — every plan line and prompt then renders nothing, never a
 * wrong plan. Re-read on every status tick, so an upgrade's next contact
 * flips the panel within one poll.
 */
export async function readPlan(): Promise<PlanPanelState | null> {
  try {
    const [plan, settings] = await Promise.all([loadPlan(), loadSettings()])
    return toPlanPanelState({ ...plan, backendUrl: settings.backendUrl })
  } catch {
    return null
  }
}

/**
 * add-guided-builder (task 4.4): the per-provider key entries, read
 * DIRECTLY from the drafting key store (chrome.storage.local, the same
 * driver seam readPlan/readDevFlags use). The builder's route picker needs
 * to know WHICH provider has a key before a workflow exists — the
 * `drafting-get-state` message is keyed per workflow and there is none yet
 * on the start screen. Saving/removing still goes through the background
 * (`drafting-configure-key` / `drafting-remove-key`) so the provider-origin
 * permission stays in one place. Null when storage is unreachable — the
 * picker then treats both key routes as unconfigured (the honest disabled
 * state, never a wrong "ready").
 */
export async function readDraftingKeys(): Promise<DraftingKeyStore | null> {
  try {
    return await loadDraftingKeys()
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* Parsed-file guard for the import flow                               */
/* ------------------------------------------------------------------ */

/**
 * Shallow guard over the parsed JSON file: the panel only checks that it
 * looks like a document object — REAL validation is the background's job
 * (`import-workflow` carries the doc untrusted, protocol.ts contract), and
 * its reply reports the named validation codes and paths.
 */
export function asWorkflowDocument(value: unknown): WorkflowDocument | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  if (typeof (value as { id?: unknown }).id !== 'string') return null
  if (!Array.isArray((value as { steps?: unknown }).steps)) return null
  return value as WorkflowDocument
}

/* ------------------------------------------------------------------ */
/* Recorder (add-recorder tasks 2.1 / 4.x)                              */
/* ------------------------------------------------------------------ */

/*
 * Thin wrappers over the recorder protocol members (lib/protocol.ts): one
 * helper per message, same rules as every wrapper above — `null` means the
 * background did not (usably) answer, and `operation-result` replies must
 * name their request or they read as "no answer" (stale-reply rule).
 */

/** Start a recording session (task 2.1). Called right after the origin grant, in the click's gesture chain. */
export async function startRecording(request: { workflowId?: string; name: string; origin: string }): Promise<RecorderStartResultReply | null> {
  const reply = await send({ type: 'recorder-start', ...request })
  return replyOf<RecorderStartResultReply>(reply, 'recorder-start-result')
}

/** Stop the live session; the finished recording is kept (its workflowId comes back for the link). */
export async function stopRecording(): Promise<RecorderStopResultReply | null> {
  const reply = await send({ type: 'recorder-stop' })
  return replyOf<RecorderStopResultReply>(reply, 'recorder-stop-result')
}

/** Cancel the live session; nothing is kept. */
export async function cancelRecording(): Promise<OperationResult | null> {
  const reply = await send({ type: 'recorder-cancel' })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'recorder-cancel' ? result : null
}

/** Every stored recording, one row per workflow lineage (task 4.5 list part). */
export async function listRecordings(): Promise<RecorderListReply | null> {
  const reply = await send({ type: 'recorder-list' })
  return replyOf<RecorderListReply>(reply, 'recorder-list-result')
}

/** One recording document (the review and inspect screens load it directly). */
export async function getRecording(workflowId: string): Promise<RecorderDetailReply | null> {
  const reply = await send({ type: 'recorder-get', workflowId })
  return replyOf<RecorderDetailReply>(reply, 'recorder-detail')
}

/** Per-step edits from the review screen: note, effect answer, mark-as-input (tasks 2.6/2.8/3.1). */
export async function updateRecorderStep(workflowId: string, stepId: string, update: RecorderStepUpdate): Promise<OperationResult | null> {
  const reply = await send({ type: 'recorder-update-step', workflowId, stepId, update })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'recorder-update-step' ? result : null
}

/**
 * One masked screenshot (task 2.9), only after the user agreed on the
 * review screen; the background refuses when the structure is not ambiguous
 * or the step is money-locked.
 */
export async function requestRecorderScreenshot(workflowId: string, stepId: string): Promise<OperationResult | null> {
  const reply = await send({ type: 'recorder-request-screenshot', workflowId, stepId })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'recorder-request-screenshot' ? result : null
}

/** Turn the recording into a draft workflow version (task 4.3). */
export async function createRecorderDraft(workflowId: string, name?: string): Promise<RecorderDraftResultReply | null> {
  const reply = await send({ type: 'recorder-create-draft', workflowId, name })
  return replyOf<RecorderDraftResultReply>(reply, 'recorder-draft-result')
}

/** Replay the recording as an ordinary on-demand run (tasks 4.1/4.2). */
export async function replayRecording(workflowId: string): Promise<RecorderReplayResultReply | null> {
  const reply = await send({ type: 'recorder-replay', workflowId })
  return replyOf<RecorderReplayResultReply>(reply, 'recorder-replay-result')
}

/** Delete one recording (it dies with its workflow, task 4.5). */
export async function deleteRecording(workflowId: string): Promise<OperationResult | null> {
  const reply = await send({ type: 'recorder-delete', workflowId })
  const result = replyOf<OperationResult>(reply, 'operation-result')
  return result !== null && result.request === 'recorder-delete' ? result : null
}

/* ------------------------------------------------------------------ */
/* Drafting (add-own-ai-drafting, panel half)                          */
/* ------------------------------------------------------------------ */

/*
 * INTEGRATED: these wrappers speak the REAL protocol types (lib/protocol.ts)
 * through the shared `send()` + `isBackgroundToPanel` guard above — the
 * panel-local contract copy (drafting-contract.ts) is gone. Every helper
 * keeps the nullable convention: `null` = "the background did not answer".
 */

/** The `drafting-start` payload minus its wire discriminator. */
export type DraftingStartRequest = Omit<Extract<PanelToBackground, { type: 'drafting-start' }>, 'type'>

/**
 * Request the provider's API origin permission IN THE PANEL, from the
 * key-form click: `browser.permissions.request` needs the live user
 * gesture, which a background handler reached via runtime.sendMessage
 * cannot rely on (decision 8 — the same reason the approve click does it).
 * Resolves false when the user refused or the prompt failed.
 */
export async function requestProviderOriginPermission(provider: DraftingProviderId): Promise<boolean> {
  try {
    return (await browser.permissions.request({ origins: [PROVIDER_ORIGINS[provider]] })) === true
  } catch {
    return false
  }
}

/**
 * The downloads permission for the built workflow's test run — from the
 * panel click that finishes the build. False when the user refused.
 */
export async function requestDownloadsAccess(): Promise<boolean> {
  try {
    return (await browser.permissions.request({ permissions: ['downloads'] })) === true
  } catch {
    return false
  }
}

/**
 * Request site access for the site a builder step's link opens — IN THE
 * PANEL, from the approve click (the live user gesture; call it before any
 * other await in the handler). Per-scheme patterns, never `*://` (soak
 * finding 1). Resolves false when the user refused or the prompt failed.
 */
export async function requestBuilderSiteAccess(host: string): Promise<boolean> {
  try {
    return (await browser.permissions.request({ origins: [`http://*.${host}/*`, `https://*.${host}/*`] })) === true
  } catch {
    return false
  }
}

/** The drafting session + key + disclosure + attempt state for one workflow. */
export async function draftingGetState(workflowId: string): Promise<DraftingStateReply | null> {
  return replyOf<DraftingStateReply>(await send({ type: 'drafting-get-state', workflowId }), 'drafting-state')
}

/**
 * Store a route-B key (the panel requested the origin permission in its
 * click FIRST — `requestProviderOriginPermission` above). The key travels
 * once to the background for storage and is NEVER returned to the panel —
 * the view shows provider + model + tested only. `originGranted: false` =
 * the provider's site permission is not granted (the honest notice
 * renders; the key itself may be saved).
 */
export async function draftingConfigureKey(provider: DraftingProviderId, apiKey: string, model: string): Promise<DraftingConfigureKeyReply | null> {
  return replyOf<DraftingConfigureKeyReply>(await send({ type: 'drafting-configure-key', provider, apiKey, model }), 'drafting-key-result')
}

/** Remove the key for one provider (also releases the provider's site permission — background side). */
export async function draftingRemoveKey(provider: DraftingProviderId): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'drafting-remove-key', provider }), 'operation-result')
  return result !== null && result.request === 'drafting-remove-key' ? result : null
}

/** The user accepted the first-draft disclosure (task 5.2). */
export async function draftingAckDisclosure(): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'drafting-ack-disclosure' }), 'operation-result')
  return result !== null && result.request === 'drafting-ack-disclosure' ? result : null
}

/** The user acknowledged the route-A first-use disclosure (add-hosted-ai-drafting task 3.2). */
export async function draftingAckHostedDisclosure(): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'drafting-ack-hosted-disclosure' }), 'operation-result')
  return result !== null && result.request === 'drafting-ack-hosted-disclosure' ? result : null
}

/**
 * Start a drafting session: API routes answer with the session mid-flight
 * (`active`), the manual route with the copy text pending — in both cases
 * the reply carries the session state AFTER the step (`status`).
 */
export async function draftingStart(request: DraftingStartRequest): Promise<DraftingFlowReply | null> {
  return replyOf<DraftingFlowReply>(await send({ type: 'drafting-start', ...request }), 'drafting-start-result')
}

/** The EXACT text to copy (route D) — the copy box shows it and nothing is added on paste. */
export async function draftingCopyText(workflowId: string): Promise<DraftingCopyTextReply | null> {
  return replyOf<DraftingCopyTextReply>(await send({ type: 'drafting-copy-text', workflowId }), 'drafting-copy-text')
}

/**
 * Submit one conversation turn: a pasted answer (route D) or the model's
 * answers (route B). The reply carries the session AFTER the whole turn —
 * including the draft's self-test replay (task 4.1). `draft_valid` =
 * the replay PASSED; `version` names the stored draft for the approval
 * hand-off. On a failed replay the session's `lastReport` carries the
 * failing step + check.
 */
export async function draftingSubmitAnswer(workflowId: string, text: string): Promise<DraftingFlowReply | null> {
  return replyOf<DraftingFlowReply>(await send({ type: 'drafting-submit-answer', workflowId, text }), 'drafting-submit-result')
}

/** Cancel the live session. */
export async function draftingCancel(workflowId: string): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'drafting-cancel', workflowId }), 'operation-result')
  return result !== null && result.request === 'drafting-cancel' ? result : null
}

/* ------------------------------------------------------------------ */
/* Chat connector (add-chat-connector, panel half)                     */
/* ------------------------------------------------------------------ */

/*
 * Route C's three sends, same rules as every wrapper above. `Prepare`
 * builds the route-D payload in the background (the same builder, no
 * session, no attempt); `Share` uploads the exact previewed text; the
 * delete wrapper rides the workflow-deletion path (contract 4).
 */

/** The `connector-prepare-share` payload minus its wire discriminator. */
export type ConnectorPrepareShareRequest = Omit<Extract<PanelToBackground, { type: 'connector-prepare-share' }>, 'type'>

/** Build the exact upload text (the route-D payload) for the preview. */
export async function connectorPrepareShare(request: ConnectorPrepareShareRequest): Promise<ConnectorShareTextReply | null> {
  return replyOf<ConnectorShareTextReply>(await send({ type: 'connector-prepare-share', ...request }), 'connector-share-text')
}

/** Upload the previewed text (the reply's `recordingId` confirms the share). */
export async function connectorShareRecording(workflowId: string, name: string, text: string): Promise<ConnectorShareResultReply | null> {
  return replyOf<ConnectorShareResultReply>(await send({ type: 'connector-share-recording', workflowId, name, text }), 'connector-share-result')
}

/**
 * Tell the backend a deleted workflow's shared recording is no longer
 * wanted (contract 4). Fire-and-forget by contract — the reply is `ok` even
 * when the backend could not be reached (the background logged it).
 */
export async function connectorDeleteRecording(workflowId: string): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'connector-delete-recording', workflowId }), 'operation-result')
  return result !== null && result.request === 'connector-delete-recording' ? result : null
}

/* ------------------------------------------------------------------ */
/* Repair (add-repair-flow, panel half)                                */
/* ------------------------------------------------------------------ */

/** The waiting run's repair view: the failure header + the session in one shape. */
export async function repairGetState(runId: string): Promise<RepairStateReply | null> {
  return replyOf<RepairStateReply>(await send({ type: 'repair-get-state', runId }), 'repair-state')
}

/** Start (or replace) the repair session for one waiting page-changed run. */
export async function repairStart(request: { runId: string; provider: 'manual' | 'hosted' | DraftingProviderId; notes?: string }): Promise<RepairFlowReply | null> {
  return replyOf<RepairFlowReply>(await send({ type: 'repair-start', ...request }), 'repair-start-result')
}

/** Submit one repair turn: a pasted reply (route D) or the question answers (route B). */
export async function repairSubmitAnswer(runId: string, text: string): Promise<RepairFlowReply | null> {
  return replyOf<RepairFlowReply>(await send({ type: 'repair-submit-answer', runId, text }), 'repair-submit-result')
}

/** The EXACT text to copy (route D). */
export async function repairCopyText(runId: string): Promise<RepairCopyTextReply | null> {
  return replyOf<RepairCopyTextReply>(await send({ type: 'repair-copy-text', runId }), 'repair-copy-text')
}

/** Drop the repair session (the shared day budget stays). */
export async function repairCancel(runId: string): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'repair-cancel', runId }), 'operation-result')
  return result !== null && result.request === 'repair-cancel' ? result : null
}

/** Apply the proposal itself (only when the self-apply gate passed); the occurrence restarts. */
export async function repairApply(runId: string): Promise<RepairApplyReply | null> {
  return replyOf<RepairApplyReply>(await send({ type: 'repair-apply', runId }), 'repair-apply-result')
}

/**
 * Arm the one-shot hand-over capture. `draft_stored` = a role+name capture
 * became a draft version (approve it through the normal approval screen);
 * `evidence` = the masked capture to pass into `repairStart` as `notes`.
 */
export async function repairHandoverStart(runId: string): Promise<RepairHandoverReply | null> {
  return replyOf<RepairHandoverReply>(await send({ type: 'repair-handover-start', runId }), 'repair-handover-result')
}

/** Disarm the armed hand-over capture. */
export async function repairHandoverCancel(runId: string): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'repair-handover-cancel', runId }), 'operation-result')
  return result !== null && result.request === 'repair-handover-cancel' ? result : null
}

/** Give up on this occurrence without a repair (the run ends stopped-by-user). */
export async function repairStop(runId: string): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'repair-stop', runId }), 'operation-result')
  return result !== null && result.request === 'repair-stop' ? result : null
}

/* ------------------------------------------------------------------ */
/* Ratings, flags and the version gate (add-ratings-and-autonomy)      */
/* ------------------------------------------------------------------ */

/*
 * One helper per protocol member, same rules as every wrapper above:
 * `null` means the background did not (usably) answer, and the `ok:
 * false` replies carry the honest inline error the caller renders.
 */

/** The rating sheet's answer (task 3.1): good / needs-fix / wrong with an optional note. */
export async function rateRun(runId: string, workflowId: string, verdict: 'good' | 'needs-fix' | 'wrong', note?: string): Promise<RateRunResultReply | null> {
  const reply = await send({ type: 'rate-run', runId, workflowId, verdict, ...(note !== undefined ? { note } : {}) })
  return replyOf<RateRunResultReply>(reply, 'rate-run-result')
}

/** The flag action on a run row (task 3.1): records the device flag (demote-only) with its optional reason. */
export async function flagRun(runId: string, workflowId: string, reason?: string): Promise<FlagRunResultReply | null> {
  const reply = await send({ type: 'flag-run', runId, workflowId, ...(reason !== undefined ? { reason } : {}) })
  return replyOf<FlagRunResultReply>(reply, 'flag-run-result')
}

/**
 * Retire one active test case with its recorded reason (task 4.1).
 * `ok: false` = a stale click (the case was not active anymore) — the
 * caller shows the already-retired line, never an error surface.
 */
export async function retireTestCase(workflowId: string, caseId: string, reason: string): Promise<RetireTestCaseResultReply | null> {
  const reply = await send({ type: 'retire-test-case', workflowId, caseId, reason })
  return replyOf<RetireTestCaseResultReply>(reply, 'retire-test-case-result')
}

/** Start the version gate (task 4.1): enqueue one read-only replay per active case. */
export async function runVersionGate(workflowId: string, version: number): Promise<VersionGateStartedReply | null> {
  const reply = await send({ type: 'run-version-gate', workflowId, version })
  return replyOf<VersionGateStartedReply>(reply, 'version-gate-started')
}

/** The version gate's current status (task 4.1): polled while cases run. */
export async function getVersionGate(workflowId: string, version: number): Promise<VersionGateReply | null> {
  const reply = await send({ type: 'get-version-gate', workflowId, version })
  return replyOf<VersionGateReply>(reply, 'version-gate')
}

/** The version-history view's autonomy + ratings record (task 6.1). */
export async function getAutonomyHistory(workflowId: string): Promise<AutonomyHistoryReply | null> {
  const reply = await send({ type: 'get-autonomy-history', workflowId })
  return replyOf<AutonomyHistoryReply>(reply, 'autonomy-history')
}

/* ------------------------------------------------------------------ */
/* Guided builder session (add-guided-builder, panel half)             */
/* ------------------------------------------------------------------ */

/*
 * One helper per `builder-*` protocol member, same rules as every wrapper
 * above: every reply is the shared `builder-result` envelope (`request`
 * names which request it answers), and `null` means the background did not
 * (usably) answer — asleep, reloading, or a STORE_THIN build without the
 * builder. The fresh `session` inside the reply drives the whole view; the
 * `builder-event` PUSH (subscribe in the view) covers changes made outside
 * a request/reply pair (the frame's pick report, the loop's own steps).
 */

/** The `builder-start` payload minus its wire discriminator (goal omitted + workflowId/editRequest present = EDIT mode). */
export type BuilderStartRequest = Omit<Extract<PanelToBackground, { type: 'builder-start' }>, 'type'>

/**
 * The EDIT-mode start payload (add-guided-builder task 4.2): `workflowId` +
 * `editRequest` present, goal ABSENT — the contract's edit-mode rule.
 */
export interface BuilderEditStartRequest {
  workflowId: string
  name: string
  editRequest: string
  provider: 'hosted' | DraftingProviderId
  standingAnswers?: StandingAnswers
}

/** The live session projection, or `session: null` when idle. */
export async function builderGetState(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-get-state' }), 'builder-result')
}

/** Start a guided session on the ACTIVE tab (the start page) — or an EDIT session when workflowId + editRequest ride along. */
export async function builderStart(request: BuilderStartRequest): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-start', ...request }), 'builder-result')
}

/** Start an EDIT session on an existing workflow (see BuilderEditStartRequest). */
export async function builderStartEdit(request: BuilderEditStartRequest): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-start', ...request }), 'builder-result')
}

/** Send the HELD first request (the privacy gate's Send — the session waits in `first-request` until this arrives). */
export async function builderSendRequest(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-send-request' }), 'builder-result')
}

/** Throw the session away (scripts unregistered; the day budget stays). */
export async function builderCancel(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-cancel' }), 'builder-result')
}

/** Approve the pending proposal — the step may run now. */
export async function builderApproveStep(site?: string, each?: boolean, texts?: string[]): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-approve-step', ...(site !== undefined ? { site } : {}), ...(each !== undefined ? { each } : {}), ...(texts !== undefined ? { texts } : {}) }), 'builder-result')
}

/** Reject the pending proposal (pre-run) or the confirmed step (post-run); `words` is optional. */
export async function builderRejectStep(words?: string): Promise<BuilderResultReply | null> {
  const reply = await send({ type: 'builder-reject-step', ...(words !== undefined && words.trim() !== '' ? { words } : {}) })
  return replyOf<BuilderResultReply>(reply, 'builder-result')
}

/** Confirm the step that ran and passed its checks. */
export async function builderConfirmStep(keepAnyway = false, each?: boolean, valueName?: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(
    await send({ type: 'builder-confirm-step', ...(keepAnyway ? { keepAnyway: true } : {}), ...(each !== undefined ? { each } : {}), ...(valueName !== undefined ? { valueName } : {}) }),
    'builder-result',
  )
}

/** "Change": goes to the page of a confirmed step, where it is shown again. */
export async function builderChangeStep(stepId: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-change-step', stepId }), 'builder-result')
}

/** Later steps stopped working after a change: remove them, or keep the old step. */
export async function builderChangeAnswer(answer: 'remove' | 'keep-old'): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-change-answer', answer }), 'builder-result')
}

/** Changes a value's name, a comparison or a row's file name in place. */
export async function builderEditStep(
  stepId: string,
  change: { name?: string; file?: string; text?: string; is?: BuilderConditionIs; as?: 'number' | 'text'; decimal?: '.' | ',' },
): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-edit-step', stepId, ...change }), 'builder-result')
}

/** "Cancel this step": also while the AI works. */
export async function builderCancelStep(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-cancel-step' }), 'builder-result')
}

export async function builderStop(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-stop' }), 'builder-result')
}

export async function builderLed(action: 'show-me' | 'undo' | 'send' | 'go-on' | 'only-this-one', words?: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-led', action, ...(words !== undefined ? { words } : {}) }), 'builder-result')
}

/** "That's everything": the goal checks run on the device, no AI request. */
export async function builderFinish(anyway = false): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-finish', ...(anyway ? { anyway: true } : {}) }), 'builder-result')
}

/** Removes one confirmed step; a step that moves the page takes the later ones, after "yes". */
export async function builderRemoveStep(stepId: string, answer: 'ask' | 'yes' | 'no' = 'ask'): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-remove-step', stepId, answer }), 'builder-result')
}

/** One row for each item of the open repeat (the address and the values read), made without an AI request. */
export async function builderAddRow(file: string, address: boolean, to?: 'google_sheet' | 'google_doc'): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-add-row', file, address, ...(to !== undefined ? { to } : {}) }), 'builder-result')
}

/** The "Save data" card: open it, change it, close it or confirm it. No AI request. */
export async function builderSaving(action: { do: 'open' | 'close' | 'confirm' } | { do: 'set'; patch: BuilderSavingPatch }): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-saving', ...action }), 'builder-result')
}

/** Tries a repeat (the named one, else the open one) on other items: no downloads, no rows, no AI request. */
export async function builderTryRepeat(repeatId?: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-try-repeat', ...(repeatId !== undefined ? { repeatId } : {}) }), 'builder-result')
}

/** Sets or clears the pause of a repeat between items or result pages. */
export async function builderRepeatPause(repeatId: string, which: 'items' | 'pages', pause: { unit: string; min: number; max?: number } | null): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-repeat-pause', repeatId, which, pause }), 'builder-result')
}

/** "Done with this item": back to the list, no AI request. */
export async function builderEndRepeat(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-end-repeat' }), 'builder-result')
}

/** The effect question's answer after a step made the page send data. */
export async function builderAnswerEffect(answer: 'changes' | 'show-only'): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-answer-effect', answer }), 'builder-result')
}

/** The answers to the model's ≤3 questions (ids from the status). */
export async function builderAnswerQuestions(answers: BuilderQuestionAnswer[]): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-answer-questions', answers }), 'builder-result')
}

/** Points at the next element in the tab in front, or back in the session's own tab; drops what waited on the card. */
export async function builderPickStart(inSessionTab = false, whenMoved?: 'go-back' | 'continue'): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(
    await send({ type: 'builder-pick-start', ...(inSessionTab ? { inSessionTab: true } : {}), ...(whenMoved !== undefined ? { whenMoved } : {}) }),
    'builder-result',
  )
}

/** Continue the session in the tab in front, on the site the user just allowed. */
export async function builderUseTab(site: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-use-tab', site }), 'builder-result')
}

/** Pauses pointing: clicks reach the page until pointing starts again. */
export async function builderPickStop(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-pick-stop' }), 'builder-result')
}

/** Means the element around the picked one, or the smaller one again. */
export async function builderPickResize(direction: 'larger' | 'smaller'): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-pick-resize', direction }), 'builder-result')
}

/** "Only this one" or "All N similar". */
export async function builderPickGroup(mode: 'only' | 'all'): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-pick-group', mode }), 'builder-result')
}

export async function builderPickCaption(caption: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-pick-caption', caption }), 'builder-result')
}

/** What to do with the picked element, in the user's own words: one step. */
export async function builderPickChoice(instruction: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-pick-choice', instruction }), 'builder-result')
}

/** The value the user typed for a proposed step's input name. */
export async function builderSetValue(value: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-set-value', value }), 'builder-result')
}

/** The user's own text for the condition on the card. */
export async function builderEditCondition(change: { text?: string; is?: BuilderConditionIs; as?: 'number' | 'text'; decimal?: '.' | ',' }): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-edit-condition', ...change }), 'builder-result')
}

/** After a condition is confirmed: all or any of its comparisons, and what happens when it is not met. */
export async function builderConditionChoice(choice: { join?: 'all' | 'any'; otherwise?: 'skip' | 'path' }): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-condition-choice', ...choice }), 'builder-result')
}

/** Opens a named tab from an address, or from the tab the user is looking at. */
export async function builderOpenTab(input: { name: string; url?: string; site?: string }): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-open-tab', ...input }), 'builder-result')
}

/**
 * Follows which site the tab in front is on, for "From the tab I am looking at". Chrome gives a tab's address only
 * for a site the user has allowed; null for every other one. Answers at once and on every change; returns the stop.
 */
export function watchFrontTabSite(onSite: (host: string | null) => void): () => void {
  let stopped = false
  let latest = 0
  const read = (): void => {
    const asked = ++latest
    void browser.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => (tab?.url === undefined ? null : siteFromInput(tab.url)), () => null)
      .then((host) => {
        if (!stopped && asked === latest) onSite(host)
      })
  }
  browser.tabs.onActivated.addListener(read)
  browser.tabs.onUpdated.addListener(read)
  read()
  return () => {
    stopped = true
    browser.tabs.onActivated.removeListener(read)
    browser.tabs.onUpdated.removeListener(read)
  }
}

/** Goes to a tab opened before. */
export async function builderGoToTab(name: string): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-go-to-tab', name }), 'builder-result')
}

/** "Find one that goes this way": looks through the list for an item that leads to the open path. */
export async function builderFindPathItem(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-find-path-item' }), 'builder-result')
}

/** Ends the open path. */
export async function builderEndPath(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-end-path' }), 'builder-result')
}

/** The screenshot request's answer (the user consents first). */
export async function builderGrantScreenshot(granted: boolean): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-grant-screenshot', granted }), 'builder-result')
}

/** After a failed AI request: send it again. */
export async function builderRetryTurn(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-retry-turn' }), 'builder-result')
}

/** After a failed test run: the same draft once more. */
export async function builderRetryReplay(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-retry-replay' }), 'builder-result')
}

/** After a failed test run: back to just before the failing step, to point at it again (no AI request). */
export async function builderFixReplay(): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-fix-replay' }), 'builder-result')
}

/** The two standing answers, confirmed or changed after the done claim. */
export async function builderStandingAnswers(nothingFound?: StandingAnswers['nothingFound'], several?: StandingAnswers['several']): Promise<BuilderResultReply | null> {
  return replyOf<BuilderResultReply>(await send({ type: 'builder-standing-answers', ...(nothingFound !== undefined ? { nothingFound } : {}), ...(several !== undefined ? { several } : {}) }), 'builder-result')
}

/**
 * Subscribe to the background's `builder-event` pushes (add-guided-builder):
 * one event after EVERY session state change — the loop's own steps, the
 * frame's pick report, the cold replay's verdict — so the view re-renders
 * without polling. Returns the unsubscribe function. No-op listener in a
 * non-extension runtime (tests).
 */
export function onBuilderEvent(handler: (session: BuilderSessionStatus) => void): () => void {
  const listener = (message: unknown): void => {
    if (isBackgroundToPanel(message) && message.type === 'builder-event') handler(message.session)
  }
  try {
    void browser.runtime.onMessage.addListener(listener)
  } catch {
    // Non-extension runtime (tests) — nothing to subscribe.
  }
  return () => {
    try {
      void browser.runtime.onMessage.removeListener(listener)
    } catch {
      // Same runtime caveat as above.
    }
  }
}

/**
 * The session's debug AI-usage totals (task 6.1's panel piece): the device
 * usage store's rows + totals, `sessionId`-filtered when given. TYPED —
 * the `builder-get-usage` member has landed.
 */
export async function builderGetUsage(sessionId?: string): Promise<BuilderUsageReply | null> {
  const reply = await send({ type: 'builder-get-usage', ...(sessionId !== undefined ? { sessionId } : {}) })
  return replyOf<BuilderUsageReply>(reply, 'builder-usage')
}

/**
 * Rename one workflow (the `workflow-rename` direct settings control —
 * TYPED: the message and its `operation-result` reply are in the protocol).
 * `null` = no (usable) answer; `ok: false` carries the honest error.
 */
export async function workflowRename(workflowId: string, name: string): Promise<OperationResult | null> {
  const result = replyOf<OperationResult>(await send({ type: 'workflow-rename', workflowId, name }), 'operation-result')
  return result !== null && result.request === 'workflow-rename' ? result : null
}

/**
 * Test one provider key against the provider's API (task 4.4's test
 * button — TYPED): the background uses the STORED key for `provider` and
 * answers with the echoed model on success or the honest error (e.g. no
 * key stored) on failure.
 */
export async function draftingTestKey(provider: DraftingProviderId, model: string): Promise<DraftingTestKeyReply | null> {
  return replyOf<DraftingTestKeyReply>(await send({ type: 'drafting-test-key', provider, model }), 'drafting-test-key-result')
}

/* ------------------------------------------------------------------ */
/* Settings dispatch (add-guided-builder task 4.3)                     */
/* ------------------------------------------------------------------ */

/**
 * The settings messages' union — exactly what `settingsMessageFor`
 * produces, `workflow-rename` included (the name is a settings control
 * like the rest; its send goes through `workflowRename`'s pending-seam
 * guard below).
 */
export type SettingsDispatchMessage = ReturnType<typeof import('./settings-logic').settingsMessageFor>

/**
 * Dispatch ONE direct-settings message (add-guided-builder task 4.3 + the
 * rename control): the settings save path goes straight to the
 * schedule/notice/name stores through the background — never through a
 * drafting/builder session. The pure mapping lives in settings-logic.ts
 * (`settingsMessageFor`); its test pins that no AI request can be
 * produced.
 */
export async function dispatchSettingsMessage(message: SettingsDispatchMessage): Promise<OperationResult | { ok: boolean; error?: string } | null> {
  switch (message.type) {
    case 'schedule-version':
      return scheduleVersion(message.workflowId, message.version)
    case 'unschedule-version':
      return unscheduleVersion(message.workflowId, message.version)
    case 'resume-schedule':
      return resumeSchedule(message.workflowId)
    case 'set-schedule':
      return setSchedule(message.workflowId, message.cron)
    case 'set-success-notices':
      return setSuccessNotices(message.workflowId, message.enabled)
    case 'workflow-rename':
      return workflowRename(message.workflowId, message.name)
  }
}

/* ------------------------------------------------------------------ */
/* Connecting an account (add-ai-led-building 2.4)                     */
/* ------------------------------------------------------------------ */

/** Must be the first thing a click awaits: Chrome's permission prompt needs the click. */
export function requestBackendAccess(webOrigin: string): Promise<boolean> {
  if (typeof browser.permissions?.request !== 'function') return Promise.resolve(true)
  return autoGrantOrRequest({ origins: [`${webOrigin}/*`], permissions: [] }, (request) =>
    browser.permissions.request(request as Parameters<typeof browser.permissions.request>[0]),
  )
}

/** Starts a connection request and opens our web app's `/connect` page for it. */
export async function openConnectPage(webOrigin: string): Promise<void> {
  const { url } = await startConnect({ now: Date.now(), webOrigin, extensionId: browser.runtime.id })
  await browser.tabs.create({ url })
}

/** `host` is null while Chrome hides the tab's address: the site is not allowed and the icon was not clicked on this tab. */
export interface StartPage {
  tabId: number
  host: string | null
}

function startPageOf(tab: { id?: number; url?: string } | undefined): StartPage | null {
  if (tab?.id === undefined) return null
  if (tab.url === undefined || tab.url === '') return { tabId: tab.id, host: null }
  return /^https?:/i.test(tab.url) ? { tabId: tab.id, host: new URL(tab.url).hostname.toLowerCase() } : null
}

/** Closes the panel on a further click on the toolbar icon, unless the click gave access to the page in front (decision 058). */
export function watchIconClicks(): () => void {
  let known: { tabId: number; readable: boolean } | null = null
  const stateOf = (tab: { id?: number; url?: string } | undefined) => (tab?.id === undefined ? null : { tabId: tab.id, readable: (tab.url ?? '') !== '' })
  const front = async () => stateOf((await browser.tabs.query({ active: true, currentWindow: true }))[0])
  const read = (): void => {
    void front().then((state) => {
      known = state
    }, () => undefined)
  }
  const onMessage = (raw: unknown): undefined => {
    if (!isIconClicked(raw) || performance.timeOrigin > raw.at) return undefined
    void (async () => {
      if ((await browser.windows.getCurrent()).id !== raw.windowId) return
      const now = stateOf(await browser.tabs.get(raw.tabId))
      if (now === null || !staysOpenAfterClick(known, now)) window.close()
      else known = now
    })().catch(() => undefined)
    return undefined
  }
  browser.runtime.onMessage.addListener(onMessage)
  browser.tabs.onActivated.addListener(read)
  browser.tabs.onUpdated.addListener(read)
  read()
  return () => {
    browser.runtime.onMessage.removeListener(onMessage)
    browser.tabs.onActivated.removeListener(read)
    browser.tabs.onUpdated.removeListener(read)
  }
}

/** The front tab, as the start screen needs it, or null on a page a workflow cannot use. */
export function watchStartPage(onPage: (page: StartPage | null) => void): () => void {
  let stopped = false
  let latest = 0
  const read = (): void => {
    const asked = ++latest
    void browser.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => startPageOf(tab))
      .catch(() => null)
      .then((page) => {
        if (!stopped && asked === latest) onPage(page)
      })
  }
  const onMessage = (raw: unknown): undefined => {
    if (isIconClicked(raw)) read()
    return undefined
  }
  browser.tabs.onActivated.addListener(read)
  browser.tabs.onUpdated.addListener(read)
  browser.permissions.onAdded.addListener(read)
  browser.runtime.onMessage.addListener(onMessage)
  read()
  return () => {
    stopped = true
    browser.tabs.onActivated.removeListener(read)
    browser.tabs.onUpdated.removeListener(read)
    browser.permissions.onAdded.removeListener(read)
    browser.runtime.onMessage.removeListener(onMessage)
  }
}
