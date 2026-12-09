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

import { browser } from '#imports'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { isBackgroundToPanel } from '../../lib/protocol'
import type {
  ApprovalResultReply,
  BackgroundToPanel,
  DeliveryStatus,
  DeliveryStatusReply,
  ExportWorkflowReply,
  ImportResultReply,
  OperationResult,
  PanelToBackground,
  RecorderDetailReply,
  RecorderDraftResultReply,
  RecorderListReply,
  RecorderReplayResultReply,
  RecorderStartResultReply,
  RecorderStepUpdate,
  RecorderStopResultReply,
  RestoreResultReply,
  RunAcceptedReply,
  RunLogReply,
  ScheduleOwnerReply,
  StatusReply,
  StatusSnapshot,
} from '../../lib/protocol'
import { loadDevFlags, type DevFlags } from '../../lib/stores'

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
