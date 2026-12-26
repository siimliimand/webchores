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
import type { MappingEntries, RecordingReader } from './replay'

/** The `chrome.alarms` slice the watchdog uses (injected for tests). */
export interface AlarmsDep {
  /**
   * `when` arms a one-shot alarm (everything but the heartbeat);
   * `periodInMinutes` arms a periodic one (the device heartbeat, design
   * decision 1 of add-offline-aware-scheduling). Same-named alarms are
   * replaced — re-arming is idempotent.
   */
  create(name: string, info: { when?: number; periodInMinutes?: number }): unknown
  clear(name: string): Promise<boolean> | boolean
  /**
   * Look up a PENDING alarm by name. Two consumers:
   *
   * - the arm-if-absent debounce (task 8.3 — re-creating a pending alarm
   *   would reset its fire time and a burst of enqueues could postpone a
   *   flush forever);
   * - the device heartbeat's contact payload (fix-offline-and-recorder-review
   *   design decision 1): `get(workflowAlarmName(id))` tells whether Chrome
   *   ACTUALLY holds the schedule's alarm — a stored schedule is not proof
   *   of one — and its `scheduledTime` is the reported next due instant.
   *
   * REQUIRED since the heartbeat reads it: the contact is only honest when
   * every implementation answers the lookup. `scheduledTime` mirrors
   * chrome.alarms' pending-alarm shape (every pending alarm carries its next
   * fire instant — `when` for one-shots, creation + period for periodics).
   */
  get(name: string): Promise<{ name: string; scheduledTime: number } | undefined>
}

/** The `chrome.permissions` slice the pre-run gate uses (decision 8). */
export interface PermissionsDep {
  contains(request: { origins?: string[]; permissions?: string[] }): Promise<boolean>
}

export interface WindowBounds {
  left: number
  top: number
  width: number
  height: number
}

/** The `chrome.windows` slice the automation window manager uses (task 4.5). */
export interface WindowsDep {
  /** `tabId` is the tab the window opened with, when Chrome names it. */
  create(createData: { focused?: boolean; type?: 'normal' | 'popup'; url?: string } & Partial<WindowBounds>): Promise<{ id: number; tabId?: number }>
  /** Where the window the user last used is, and how large. */
  getLastFocused?(): Promise<Partial<WindowBounds>>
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
  /**
   * Close a tab — used ONLY by the sign-in flow to close a waiting run's
   * tab when its late window expires (task 6.4). Optional so existing test
   * fakes keep compiling; absent → the registry entry is forgotten but the
   * tab itself stays open (reported in the run's expiry record).
   */
  remove?(tabId: number): Promise<void>
  /** Makes a tab the active one of its window (task 4.3 of add-condition-paths-tabs-and-google-files). Optional like `remove`. */
  update?(tabId: number, updateInfo: { active?: boolean }): Promise<unknown>
}

/**
 * One early-check page probe result (task 6.5): what the throwaway probe
 * tab landed on, whether it shows a sign-in signal, and (when the workflow's
 * first navigate declares an expected text) whether that text is visible.
 */
export interface SignInProbeResult {
  tabId: number
  /** The probe page's final URL (top frame). */
  url: string
  /** The page's sign-in signal (a form in ANY frame counts). */
  signal: { present: boolean; detail?: string }
  /** Expected text visible right now; null when the step declares none. */
  expectedTextVisible: boolean | null
}

/**
 * The early check's page probe (task 6.5) — implemented by the chrome
 * adapter (`probeSignIn`/`closeProbe`); fakes in tests. Probe tabs are NOT
 * run tabs: the dep owns their whole lifecycle.
 */
export interface SignInProbeDep {
  probe(url: string, expectedTextVisible?: string): Promise<SignInProbeResult>
  close(tabId: number): Promise<void>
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
  /**
   * The recording store reader (task 4.1 of add-recorder): lets the queue
   * rebuild a replay entry's transient document from the recording at start
   * time (`host/replay.ts`). Absent → a queued replay entry is rejected with
   * an honest failure naming the gap; every other entry is unaffected.
   */
  recordings?: RecordingReader
  /**
   * The device-only placeholder→value mapping store's per-workflow record
   * (add-recorder design decision 6): lets the replay document rebuild
   * declare its synthetic inputs for unmarked masked placeholders at start
   * time. Absent → replays whose placeholders are not all declared inputs
   * fail the validator honestly at start; recordings whose placeholders are
   * all declared inputs are unaffected.
   */
  mappingEntries?(workflowId: string): Promise<MappingEntries>
  /**
   * The schedule-registration sync's mutation hook: called when a run
   * finalization PAUSES its workflow's schedule (`pauseSchedule: true`,
   * harden-run-correctness tasks 3.3 — the paused entry changes the
   * backend payload). Fire-and-forget by contract. Absent → no sync.
   */
  onSchedulesChanged?: () => void
  /**
   * Adopt the run's pending first-navigate tab (fix regression): a run's
   * FIRST navigate opens its tab before the run is persisted, and the
   * chrome adapter parks it until an alarm arm (`step:` watchdog or
   * `signin-expire`) settles it into the run-tab registry. A run that
   * pauses `sign-in-requested` at its first step arms NEITHER — a waiting
   * settle arms no watchdog, and an occurrence-less (on-demand) wait arms
   * no expiry — so the host settles it here, when it finalizes the wait.
   * Implemented by the chrome adapter (`settleRunTab`); absent in fakes and
   * tests that register tabs explicitly.
   */
  settleRunTab?(runId: string): Promise<void>
  /**
   * Saves collected rows as a CSV file in Downloads (add-workflow-memory
   * task 4.3): the offscreen blob bridge + `chrome.downloads`, with the
   * `downloads` permission checked at save time. Absent in fakes that never
   * collect; a run that must save a file without it fails naming the file.
   */
  saveFile?: import('./memoryRun').SaveFile
  /**
   * Adds the rows a succeeded run committed to its Google file (task 7.4 of
   * add-condition-paths-tabs-and-google-files). Absent in a build without the
   * Google client id; the rows then simply wait. Never called for trials, replays or self-tests.
   */
  googleSend?: (workflowId: string, stepId: string) => Promise<unknown>
}

/** Why `maybeStartNext` was invoked (the reason rides along for logs). */
export type MaybeStartReason = 'enqueued' | 'slot-freed' | 'startup' | 'wait-resolved'

export type OnDemandResult = { ok: true; runId: string } | { ok: false; error: string }

/** `restartRepair`'s reply (add-repair-flow task 3.2). */
export type RepairRestartResult = { ok: true; runId: string } | { ok: false; error: string }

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
  /** Enqueue an on-demand run of the workflow's active version (`version` pins another; `trial: true` marks a readiness trial — add-readiness-check task 3.3). */
  runOnDemand(workflowId: string, opts?: { inputs?: Record<string, string>; rerun?: boolean; version?: number; trial?: boolean }): Promise<OnDemandResult>
  /** Deliver one machine event to the active run (deadline, stop, resume, …). */
  advanceActive(event: import('@bwa/interpreter').MachineEvent): Promise<void>
  /** Resume a waiting run — only when no other run is active and no hold. */
  resumeWaiting(runId: string): Promise<boolean>
  /**
   * add-waiting-run-stop (task 1.1): stop one WAITING, QUEUED or HELD run by
   * id — the terminal `stopped-by-user` with a closing step-log entry,
   * reported like any terminal state (history + outbox), its expiry alarm
   * cleared, its tab closed and its queue entry removed. A stopped run's
   * sign-in request membership is recomputed (stays open for joined runs,
   * closes with its badge when none remains). Returns false when the run is
   * neither waiting nor queued anymore — already terminal, or it resumed
   * between the panel's render and the click: a stale stop is a no-op, and a
   * resume that races a lost stop proceeds (the stop only wins when it is
   * written first).
   */
  stopRun(runId: string): Promise<boolean>
  /**
   * add-repair-flow (task 3.2, design decision 2 — "restart, not resume"):
   * an ACCEPTED repair (self-applied, or approved as a draft) starts the
   * SAME occurrence again from its first step with the NEW active version
   * and the SAME inputs/occurrence/trigger — a fresh runId, the queue seam
   * the ordinary entries use. The waiting run leaves the waiting set
   * WITHOUT a terminal record (its occurrence completes through the
   * restarted run), the late-window alarm is disarmed, the repair context +
   * snapshot are consumed and the run's tab is closed (the restart opens
   * its own). A schedule paused by a page-changed (list-missing) wait
   * resumes (`enabledAt` re-set, alarm re-armed); a
   * `pausedReason: 'repair-exhausted'` pause NEVER auto-resumes (task 3.4 —
   * the user must record the job again). Refused (nothing changed) when the
   * run is not waiting anymore, the device is held, another run is active,
   * or the workflow has no active version.
   */
  restartRepair(runId: string): Promise<RepairRestartResult>
  /** Kill switch (task 4.11): stop the active run, hold queued and waiting runs. */
  engageKillSwitch(): Promise<void>
  /** Release the hold; queued runs may start again. */
  releaseKillSwitch(): Promise<void>
  /** Service-worker/browser restart recovery (task 4.8). Returns resumed count. The interruption reason hint feeds the failure report (task 9.13/B2). */
  recoverRuns(opts?: { interruptionReason?: 'tab-gone' | 'chrome-restart' }): Promise<number>
  /** "Go on now": ends the active run's planned pause at once. False when no pause is running. */
  goOnNow(): Promise<boolean>
  /** `chrome.alarms.onAlarm` handler: watchdog deadline for the active run, and the end of a planned pause. */
  handleAlarm(name: string): Promise<void>
  /**
   * `signin-expire:<runId>` alarm handler (task 6.4): a sign-in wait whose
   * late-run window ended ends `expired-missed` — recorded, tab closed,
   * request detached, badge recomputed. Stale alarms are no-ops.
   */
  handleSignInExpiry(runId: string): Promise<void>
  /**
   * Content-script `page-ready-notify` observer (task 6.4): when a WAITING
   * sign-in run's tab reports a page INSIDE the workflow's sites, the
   * sign-in is observed for that site — the request resolves and the
   * joined waiting runs resume, oldest first.
   */
  handlePageReady(tabId: number, url: string): Promise<void>
  /** `chrome.tabs.onRemoved` handler: interrupt the active run when its tab closed. */
  handleTabRemoved(tabId: number): Promise<void>
  /** Bring-forward action (decision 10); exposed, never called from the run flow. */
  raiseWindow(): Promise<boolean>
  /** Everything the side panel renders (`get-status`, task 4.1 protocol). */
  buildStatusSnapshot(): Promise<import('../lib/protocol').StatusSnapshot>
  /** Derive + apply the toolbar badge from the current stores. */
  recomputeBadge(): Promise<void>
}
