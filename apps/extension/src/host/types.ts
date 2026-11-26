/**
 * The runner host's dependency-injection seams (tasks 4.5–4.11).
 *
 * `createHost` (runner.ts) receives every browser capability it needs as a
 * narrow interface: the PageAdapter port (task 4.7 swaps the real one in),
 * chrome.alarms (the watchdog, decision 6), chrome.permissions.contains (the
 * pre-run permission gate, decision 8), the windows/tabs slices the
 * automation window manager acts through (task 4.5) and the badge applier
 * (task 4.12). Unit tests build a Host over FakePageAdapter + MemoryDriver +
 * hand-rolled fakes of these same interfaces — the host module itself never
 * touches `chrome.*`.
 */

import type { PageAdapter } from '@bwa/interpreter'
import type { BadgeApplier } from '../lib/badge'
import type { PowerDep } from './keepAwake'

/** The `chrome.alarms` slice the watchdog uses (injected for tests). */
export interface AlarmsDep {
  create(name: string, info: { when: number }): unknown
  clear(name: string): Promise<boolean> | boolean
}

/** The `chrome.permissions` slice the pre-run gate uses (decision 8). */
export interface PermissionsDep {
  contains(request: { origins?: string[]; permissions?: string[] }): Promise<boolean>
}

/** The `chrome.windows` slice the automation window manager uses (task 4.5). */
export interface WindowsDep {
  create(createData: { focused?: boolean; type?: 'normal' | 'popup'; url?: string }): Promise<{ id: number }>
  /** Rejects when the window no longer exists (tab/window liveness probes). */
  get(windowId: number): Promise<{ id: number }>
  update(windowId: number, updateInfo: { focused?: boolean; state?: 'normal' | 'minimized' | 'maximized' | 'fullscreen' }): Promise<unknown>
}

/** The `chrome.tabs` slice the automation window manager uses (task 4.5). */
export interface TabsDep {
  create(createData: { windowId?: number; url?: string; active?: boolean }): Promise<{ id: number }>
  /**
   * Resolves the tab's identity (id + window). With no `tabs` permission the
   * result carries no URL/title — liveness is all we ask of it; page URLs
   * come from the adapter's content-script messages.
   */
  get(tabId: number): Promise<{ id: number; windowId: number }>
}

export interface HostDeps {
  /** The PageAdapter port. The background wires `createNullAdapter()` until task 4.7 swaps the real one — ONE line. */
  adapter: PageAdapter
  /** Injected clock — the engine and every timestamp come from here. */
  now(): Date
  alarms: AlarmsDep
  permissions: PermissionsDep
  windows: WindowsDep
  tabs: TabsDep
  /** `chrome.action` in the background; recording fake in tests. Absent → badge derivation still happens for the snapshot, nothing is applied. */
  badge?: BadgeApplier
  /** `chrome.power` (task 5.3, `system` level) in the background; fake in tests. Absent → keep-awake calls are no-ops. */
  power?: PowerDep
}

/** Why `maybeStartNext` was invoked (the reason rides along for logs). */
export type MaybeStartReason = 'enqueued' | 'slot-freed' | 'startup' | 'wait-resolved'

export type OnDemandResult = { ok: true; runId: string } | { ok: false; error: string }

/** The public surface the service worker entrypoint wires (runner.ts). */
export interface Host {
  /**
   * Start the first queued run when the slot is free and the device is not
   * on hold. Rejections (missing permission, precheck refusal, duplicate)
   * are recorded and dequeued, then the next entry is tried.
   */
  maybeStartNext(reason: MaybeStartReason): Promise<void>
  /** Persist a new queue entry (arrival order) and try to start it. */
  enqueue(entry: import('../lib/stores').QueueEntry): Promise<void>
  /** Enqueue an on-demand run of the workflow's active version. */
  runOnDemand(workflowId: string): Promise<OnDemandResult>
  /** Deliver one machine event to the active run (deadline, stop, resume, …). */
  advanceActive(event: import('@bwa/interpreter').MachineEvent): Promise<void>
  /** Resume a waiting run — only when no other run is active and no hold. */
  resumeWaiting(runId: string): Promise<boolean>
  /** Kill switch (task 4.11): stop the active run, hold queued and waiting runs. */
  engageKillSwitch(): Promise<void>
  /** Release the hold; queued runs may start again. */
  releaseKillSwitch(): Promise<void>
  /** Service-worker/browser restart recovery (task 4.8). Returns resumed count. */
  recoverRuns(): Promise<number>
  /** `chrome.alarms.onAlarm` handler: watchdog deadline for the active run. */
  handleAlarm(name: string): Promise<void>
  /** `chrome.tabs.onRemoved` handler: interrupt the active run when its tab closed. */
  handleTabRemoved(tabId: number): Promise<void>
  /** Bring-forward action (decision 10); exposed, never called from the run flow. */
  raiseWindow(): Promise<boolean>
  /** Everything the side panel renders (`get-status`, task 4.1 protocol). */
  buildStatusSnapshot(): Promise<import('../lib/protocol').StatusSnapshot>
  /** Derive + apply the toolbar badge from the current stores. */
  recomputeBadge(): Promise<void>
}
