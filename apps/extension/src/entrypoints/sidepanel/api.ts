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
  ImportResultReply,
  OperationResult,
  PanelToBackground,
  RestoreResultReply,
  RunAcceptedReply,
  RunLogReply,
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

export async function scheduleVersion(workflowId: string, version: number): Promise<OperationResult | null> {
  const reply = await send({ type: 'schedule-version', workflowId, version })
  return replyOf<OperationResult>(reply, 'operation-result')
}

export async function unscheduleVersion(workflowId: string, version: number): Promise<OperationResult | null> {
  const reply = await send({ type: 'unschedule-version', workflowId, version })
  return replyOf<OperationResult>(reply, 'operation-result')
}

export async function runOnDemand(workflowId: string): Promise<RunAcceptedReply | null> {
  const reply = await send({ type: 'run-on-demand', workflowId })
  return replyOf<RunAcceptedReply>(reply, 'run-accepted')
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
 * runtime) — callers treat that as "flags off", so the import control stays
 * disabled. Re-read on every status tick so toggling the flag takes effect
 * without reloading the panel.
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
