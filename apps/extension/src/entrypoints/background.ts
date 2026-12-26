/**
 * MV3 service worker entrypoint (tasks 4.1, 4.5–4.11, design.md decision 5).
 *
 * Wiring only: constructs the runner Host over chrome-backed dependency
 * implementations and connects the runtime message router, the watchdog
 * alarm handler, the automation-tab removal handler and the lifecycle hooks
 * (schedule rebuild + run recovery on every worker start path).
 *
 * ADAPTER SWAP POINT (task 4.7, done): the chrome-backed PageAdapter
 * (`createChromePageAdapter`) replaced `createNullAdapter()` — the null
 * adapter stays only as the tests' alternative. The adapter's step pump is
 * driven by watchdog ARMS (see chromeAdapter.ts): the background therefore
 * wraps `alarms.create` with `createObservedAlarms` and hands the wrapped
 * dep to `createHost`.
 *
 * Task 4.10 wiring: under the OFFSCREEN_HOST build flag the background
 * starts the bridge worker (the offscreen host's executor) and ensures the
 * offscreen document exists; the default build dead-code-eliminates both.
 *
 * Recorder wiring (tasks 2.1/2.2/2.7–2.10 + 4.x of add-recorder): one
 * `createRecorderSession` over the chrome-backed deps sits next to the host.
 * The runtime.onMessage router claims the three recorder frame types
 * (capture / suspend / resume) after the panel traffic; the adapter's own
 * listener filters by type and is untouched. The replay + draft panel
 * requests route through `startReplayRun` / `createDraftFromRecording` over
 * the recording store and the device-only mapping store. A persisted
 * session is re-attached on every worker start path (`recorder.reattach()`).
 * STORE_THIN builds (add-store-thin-build) compile the recorder out: the
 * session is not constructed, the capture pair is never claimed, and every
 * recorder-* request gets the typed RECORDER_UNAVAILABLE_ERROR reply.
 */

import { browser, defineBackground } from '#imports'
import { createTabRegistry } from '../builder/openedTabs'
import { waitForLoadedPage } from '../builder/pageLoad'
import {
  buildStatusSnapshot,
  createHost,
  createScheduler,
  earlyCheckAlarmName,
  parseEarlyCheckAlarmName,
  parseSignInExpireAlarmName,
  parseStepAlarmName,
  parseWorkflowAlarmName,
  startReplayRun,
  startSelfTestRun,
  setTrialConfirmation,
  workflowAlarmName,
  GROUPED_EMAIL_ALARM,
  type AlarmsDep,
  type Host,
  type PermissionsDep,
  type TabsDep,
  type WindowsDep,
} from '../host'
import { createChromePageAdapter, createObservedAlarms } from '../adapter/chromeAdapter'
import type { TabsMessagingDep } from '../adapter/chromeAdapter'
import { addApprovedInpageOrigins, reensureInpageRegistration, type ScriptingRegistrator } from '../adapter/registerInpage'
import { createChromeDownloadHooks, type DownloadsApiSlice } from '../adapter/downloadsHooks'
import { saveCapturedFile, type DownloadsSaverDeps } from '../adapter/downloadsSaver'
import type { SaveFile } from '../host/memoryRun'
import { createGoogleSender, parseGoogleSendAlarm } from '../google/sender'
import { chromeGoogleAuth, type IdentityDep } from '../google/auth'
import { acceptPick } from '../google/pick'
import { acceptConnect } from '../account/connect'
import { loadBuilderSession } from '../builder/store'
import { isDisconnected } from '../google/panel'
import type { GoogleDeps } from '../google/client'
import { readActiveRunSnapshot, readRunCorrelation } from '../adapter/runReaders'
import { ensureOffscreenDocument } from '../offscreen/ensure'
import { handleIconClick } from '../lib/iconClick'
import { loadWorkflowRecord, importWorkflow, recordApproval, recordDecline, recordScheduleChange, resolveExportVersion, restoreVersion, setActiveVersion, setWorkflowTrigger, workflowOrigin, newestVersionOf, captureTestCasesFromRun, loadAutonomyStates, loadRatingForRun, loadRatings, loadRunFlags, retireTestCase, saveAutonomyState, saveRating, saveTestCase, setRunFlag, setVersionProvenance, loadLatestApprovedWorkflowDoc, renameWorkflow, STORAGE_KEYS, RATINGS_LIMIT, type RunRecord } from '../lib/stores'
import { StoreError } from '../lib/errors'
// Drafting self-test loop (task 4.1): the stored report the runner's terminal
// hook writes, plus the queue-entry shape the replay rides (kept as a
// separate import so the parallel edit churn above stays untouched).
import { getSelfTestResult, type QueueEntry } from '../lib/stores'
import { getStorageDriver } from '../lib/storage'
import { computeApprovalRequest } from '../lib/approval'
import { containsWithRecordedApprovals } from '../lib/e2eGrant'
import { isExternalToBackground, isPanelToBackground, computeRatingRequest, type BackgroundToExternal, type BackgroundToPanel, type DeliveryStatusReply, type DraftingFlowReply, type OperationResult, type PanelToBackground, type RestoreResultReply, type StatusSnapshot } from '../lib/protocol'
import type { Scheduler } from '../host/scheduler'
import { nextOccurrence, validateWorkflow } from '@bwa/workflow-schema'
import type { RepairFlowReply, RepairHandoverReply } from '../lib/protocol'
import { createDelivery, OUTBOX_FLUSH_ALARM, OUTBOX_FLUSH_DEBOUNCE_ALARM, type Delivery, type FlushOutcome } from '../host/delivery'
import {
  createScheduleSync,
  SCHEDULES_SYNC_ALARM,
  SCHEDULES_SYNC_SOON_ALARM,
} from '../host/schedule-sync'
import { createBackupSync, BACKUP_SYNC_ALARM, BACKUP_SYNC_SOON_ALARM } from '../host/backup-sync'
import { createHeartbeat, HEARTBEAT_ALARM, HEARTBEAT_INTERVAL_MINUTES } from '../host/heartbeat'
import { assertVersionGatePassed, readVersionGate, startVersionGate } from '../host/versionGate'
import { runWorkerRecovery } from '../host/recovery'
import { ACCOUNT_DELETED_NOTICE, createBackendClient, backendErrorText, resolveScheduleOwner, type BackupRestorePayload } from '../lib/backend'
import { mergeRestoredRatings, planRestore, restoredAutonomyState, restoredRatingRecords, restoreSummary } from '../lib/restore'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { computeUninstallUrl } from '../lib/uninstall'
import type { InputType, Pause, ScheduleTrigger } from '@bwa/workflow-schema'
import { readinessForVersion, scheduleGate } from './sidepanel/readiness-logic'
import { createDraftFromRecording } from '../recorder/draft'
import { createRecorderSession, isRecorderFrameMessage, type RecorderSession } from '../recorder/session'
import {
  isTestedModel,
  startSession,
} from '@bwa/drafting'
import { loadDraftingKeys, removeDraftingKey, saveDraftingKey } from '../drafting/keys'
import { releaseProviderOrigin, requestProviderOrigin, containsProviderOrigin } from '../drafting/permissions'
import { createDraftingService, type DraftingFlowResult, type DraftingOutcome, type DraftingSelfTestRun } from '../drafting/service'
import {
  loadMappingEntries,
  loadRecording,
  clearRecorderSession,
  deleteMapping,
  deleteRecording,
  loadRecordings,
  loadRecorderSession,
  mutateRecording,
  mutateRecorderSession,
  saveMappingEntry,
  saveRecorderSession,
  saveRecording,
} from '../recorder/store'
import {
  isPairedSettings,
  clearDeviceNotices,
  forgetConnectorRecording,
  rememberConnectorRecording,
  loadActiveRun,
  loadResultOutbox,
  loadRunHistory,
  loadSchedules,
  loadSettings,
  loadWaitingRuns,
  markAwaySummarySeen,
  saveNoticePref,
  setEffectConfirmations,
  setNoOtherItems,
  setOutboxEnqueuedListener,
  setSchedulePaused,
  updateSettings,
} from '../lib/stores'
// Autonomy-history reads for the version-history view (task 6.1 of
// add-ratings-and-autonomy) — kept as a separate import so the churn in
// the blocks above stays untouched (the drafting-imports precedent).
import { loadAutonomyEvents, loadRatingsFor, loadTestCasesFor, loadCaseReplayResults } from '../lib/stores'
// Repair service (add-repair-flow tasks 3.1–3.4): the session flow, the
// version-gate replay seam and the chronic pause — the STORE_THIN fold
// mirrors the recorder's (repair depends on the drafting routes).
import { createRepairService, type RepairFlowResult, type RepairOutcome, type RepairHandoverOutcome, type RepairApplyResult, type RepairService } from '../repair/session'
import { pauseForRepairExhausted } from '../host/scheduler'
// Guided builder session (add-guided-builder tasks 3.1–3.6): the service,
// its run/attempt/mapping/cold-replay seams and the frame-message guard.
import {
  createBuilderSession,
  type BuilderRunOutcome,
  type BuilderRunRequest,
  type BuilderSession,
  type BuilderTabTarget,
} from '../builder/session'
import { attemptsRemaining } from '../drafting/attempts'
import { createAnthropicProvider } from '../drafting/anthropic'
import { createGoogleProvider } from '../drafting/google'
import { defaultHostedProvider } from '../drafting/hosted'
import { getDraftingKey } from '../drafting/keys'
import { DraftingApiError } from '../drafting/errors'
import { testDraftingKey } from '../drafting/testKey'
// Task 6.1: the device usage store the builder session writes and the
// panel's debug totals read (read-only here).
import { builderUsageTotals, loadBuilderUsage } from '../builder/usage'
import { isBuilderContentMessage, type BuilderSessionStatus, type BuilderResultReply } from '../lib/protocol'

declare const OFFSCREEN_HOST: boolean
declare const E2E_AUTO_GRANT: boolean
/**
 * Store-thin build flag (add-store-thin-build task 1.5; see wxt.config.ts).
 * The DEFAULT build compiles it to `false` — every `typeof STORE_THIN !==
 * 'undefined' && STORE_THIN` gate below folds away and the recorder wiring
 * stays byte-for-byte. The STORE_THIN=1 build compiles it to `true`: the
 * recorder session below folds to `null`, the recorder-* panel routes fold
 * to their typed unavailable replies, and the bundler dead-code-eliminates
 * the recorder-only module graph (recorder/session, recorder/draft, …).
 */
declare const STORE_THIN: boolean
declare const GOOGLE_ENABLED: boolean

/* ------------------------------------------------------------------ */
/* Chrome-backed dependency implementations                            */
/* ------------------------------------------------------------------ */

const alarms: AlarmsDep = {
  create: (name, info) =>
    // `when` arms one-shots (every cadence but the heartbeat); the heartbeat
    // (design decision 1) arms a true periodic alarm via `periodInMinutes`.
    // The chrome API's AlarmCreateInfo is a XOR union, so the two arm shapes
    // take distinct call paths.
    info.when !== undefined
      ? browser.alarms.create(name, { when: info.when })
      : browser.alarms.create(name, { periodInMinutes: info.periodInMinutes ?? HEARTBEAT_INTERVAL_MINUTES }),
  clear: (name) => browser.alarms.clear(name),
  // The arm-if-absent debounce (task 8.3) and the heartbeat's alarm read
  // (fix-offline-and-recorder-review design decision 1): the pending alarm's
  // name plus its next fire instant (`scheduledTime` — chrome computes it
  // for periodic alarms too).
  get: async (name) => {
    const found = await browser.alarms.get(name)
    return found ? { name: found.name, scheduledTime: found.scheduledTime } : undefined
  },
}

/** chrome.power at the `system` level: prevents sleep on user inactivity, never wakes a sleeping computer (task 5.3). */
const power = {
  requestKeepAwake: () => browser.power.requestKeepAwake('system'),
  releaseKeepAwake: () => browser.power.releaseKeepAwake(),
}

const permissions: PermissionsDep = {
  contains: (request) =>
    // E2E auto-grant seam (lib/e2eGrant.ts): under the E2E_AUTO_GRANT build
    // the recorded approval records answer first; otherwise this is a thin
    // call straight through to browser.permissions.contains.
    containsWithRecordedApprovals(request, (checked) =>
      browser.permissions.contains(checked as Parameters<typeof browser.permissions.contains>[0]),
    ),
}

const windows: WindowsDep = {
  create: async (createData) => {
    const created = await browser.windows.create(createData)
    const id = created?.id
    if (id === undefined) throw new Error('chrome.windows.create returned no id')
    const tabId = created?.tabs?.[0]?.id
    return { id, ...(tabId !== undefined ? { tabId } : {}) }
  },
  getLastFocused: async () => {
    const { left, top, width, height } = await browser.windows.getLastFocused()
    return { ...(left !== undefined ? { left } : {}), ...(top !== undefined ? { top } : {}), ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) }
  },
  get: async (windowId) => {
    const found = await browser.windows.get(windowId)
    const id = found?.id
    if (id === undefined) throw new Error(`window ${windowId} has no id`)
    return { id }
  },
  update: (windowId, updateInfo) => browser.windows.update(windowId, updateInfo),
}

const tabs: TabsDep = {
  create: async (createData) => {
    const created = await browser.tabs.create(createData)
    if (created.id === undefined) throw new Error('chrome.tabs.create returned no id')
    return { id: created.id }
  },
  get: async (tabId) => {
    const found = await browser.tabs.get(tabId)
    return { id: found.id ?? tabId, windowId: found.windowId }
  },
  // The sign-in flow closes a waiting run's tab when its late window expires
  // (task 6.4); the automation-tab registry entry is forgotten BEFORE the
  // close, so tabs.onRemoved never reads it as a tab-gone interruption.
  remove: (tabId) => browser.tabs.remove(tabId),
}

/** The wider tabs slice the chrome PageAdapter acts through. */
const tabsMessaging: TabsMessagingDep = {
  create: tabs.create,
  get: async (tabId) => {
    const found = await browser.tabs.get(tabId)
    return { id: found.id ?? tabId, ...(found.url !== undefined ? { url: found.url } : {}), ...(found.status !== undefined ? { status: found.status } : {}) }
  },
  remove: (tabId) => browser.tabs.remove(tabId),
  update: (tabId, update) => browser.tabs.update(tabId, update),
  sendMessage: (tabId, message, options) => browser.tabs.sendMessage(tabId, message, options),
}

/**
 * The recorder session's tabs slice (tasks 2.1/2.9 of add-recorder): it
 * needs URL/title/window visibility, which the granted host permission
 * provides for the recorded origin WITHOUT the `tabs` permission (the
 * session documents this). Read-only — the recorder never opens tabs.
 */
const recorderTabs = {
  query: async (queryInfo: { active: true; lastFocusedWindow: true }) => {
    const found = await browser.tabs.query(queryInfo as Parameters<typeof browser.tabs.query>[0])
    return found.map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, windowId: tab.windowId }))
  },
  get: async (tabId: number) => {
    const found = await browser.tabs.get(tabId)
    return { id: found.id, url: found.url, title: found.title, windowId: found.windowId }
  },
}

/**
 * The delivery flush loop (task 8.3): module-level like the other chrome
 * deps — every worker revival re-runs this module, which is exactly the
 * catch-up arming the loop needs. The outbox enqueue hook arms its 30 s
 * debounce; it is fire-and-forget and NEVER touches the run flow.
 *
 * add-email-file-attachments (task 3.2): the attachment uploads read and
 * delete their bytes through the offscreen store; the wiring ENSURES the
 * offscreen document first — MV3 may have closed it since the capture, and
 * the IndexedDB copy only lives behind that page.
 */
const outboxDelivery: Delivery = createDelivery({
  now: () => new Date(),
  alarms,
  sendMessage: async (message) => {
    await ensureOffscreenDocument({
      chrome: {
        runtime: {
          getURL: (path) => browser.runtime.getURL(path as Parameters<typeof browser.runtime.getURL>[0]),
          getContexts: (filter) => browser.runtime.getContexts(filter as Parameters<typeof browser.runtime.getContexts>[0]),
        },
        offscreen: {
          createDocument: (parameters) => browser.offscreen.createDocument(parameters as Parameters<typeof browser.offscreen.createDocument>[0]),
        },
      },
    })
    return browser.runtime.sendMessage(message)
  },
})

/**
 * The schedule-registration + backup sync loops (task 9.13): module-level
 * like the delivery loop — every worker revival re-runs this module, which
 * re-arms their cadences and retries whatever the dirty flags hold. The
 * scheduler's mutation hook and the workflow-mutation handlers mark the
 * persisted dirty flags; the alarms below drive the retries.
 */
const schedulesSync = createScheduleSync({ now: () => new Date(), alarms })
const backupSync = createBackupSync({ now: () => new Date(), alarms })

/* ------------------------------------------------------------------ */
/* The drafting self-test loop (task 4.1)                              */
/* ------------------------------------------------------------------ */

/**
 * How long the background waits for the runner's terminal hook to store the
 * self-test report (the replay is an ordinary queued run: it can open tabs
 * and walk pages). Past the deadline the service receives an honest
 * `{ ok: false }` refusal, which keeps the draft and surfaces a
 * document-level failure report instead of hanging in `self_testing`.
 */
const SELF_TEST_WAIT_MS = 240_000
/** The poll cadence for the stored report (the runner writes it once). */
const SELF_TEST_POLL_MS = 1_000

/**
 * Set inside defineBackground once the runner host exists: the self-test
 * replay rides the REAL queue through `host.enqueue` (the same entry path as
 * the panel's run-self-test route). Module-level `draftingService` is built
 * before the host, so the dependency is captured through this slot.
 */
let draftingEnqueue: ((entry: QueueEntry) => Promise<void>) | null = null

/**
 * The real `runSelfTest` dep (task 4.1): register the version's in-page
 * script pair FIRST (the version's domains may never have been approved —
 * the same reason the panel's run-self-test route does it), start the
 * replay through the real queue, then poll for the runner's terminal report.
 * A brand-new AI version has no stored report yet, so ANY report that
 * appears for (workflowId, version) is this run's.
 */
async function runDraftingSelfTest(workflowId: string, version: number): Promise<DraftingSelfTestRun> {
  if (draftingEnqueue === null) return { ok: false, error: 'The runner host is not ready — the self-test replay cannot start.' }
  const record = await loadWorkflowRecord(workflowId)
  const domains = record?.versions[version]?.doc.permissions.domains
  if (domains !== undefined) {
    try {
      await addApprovedInpageOrigins(
        domains.flatMap((domain) => [`http://*.${domain}/*`, `https://*.${domain}/*`]),
        { scripting: scriptingRegistrator },
      )
    } catch (error) {
      console.error('[bwa] in-page script registration failed', error)
    }
  }
  // The same version may be tested again: an earlier report is not this run's.
  const before = (await getSelfTestResult(workflowId, version))?.ranAt
  const started = await startSelfTestRun(workflowId, version, {
    recordings: { load: (workflowId) => loadRecording(workflowId) },
    mappingEntries: (workflowId) => loadMappingEntries(workflowId),
    enqueue: (entry) => draftingEnqueue?.(entry) ?? Promise.reject(new Error('no host')),
    now: () => new Date(),
  })
  if (!started.ok) return { ok: false, error: started.error }
  const deadline = Date.now() + SELF_TEST_WAIT_MS
  while (Date.now() < deadline) {
    const report = await getSelfTestResult(workflowId, version)
    if (report !== undefined && report.ranAt !== before) return { ok: true, report }
    await new Promise((resolve) => setTimeout(resolve, SELF_TEST_POLL_MS))
  }
  return { ok: false, error: `The self-test replay of version ${version} did not finish in ${Math.round(SELF_TEST_WAIT_MS / 1000)}s.` }
}

/**
 * The drafting service (add-own-ai-drafting tasks 2.1–2.3 + the background
 * halves of 3.2/4.2): one module-level service over the drafting stores
 * (StorageDriver seam). The draft entry mirrors the recorder-create-draft
 * path — validate (the core already did; the doc arrives untrusted over the
 * message channel, so the one validator runs again), `importWorkflow`,
 * then the workflow-store-changed backup push (task 9.13). The record's
 * origin is 'ai' (decision 6 of add-readiness-check: fixed by the route
 * that created the FIRST version — `WorkflowOrigin` already carries the
 * member). add-launch-metrics task 1.1 (design decision 1): the version's
 * provenance rides along — source 'ai' with the session's route
 * (`own-key` on route B, `paste` on route D, `hosted` on route A —
 * add-hosted-ai-drafting task 3.3), which the service derives
 * from the session itself. Task 4.1: the self-test seam replays every
 * stored draft against the recording before the session may complete.
 */
const draftingService = createDraftingService({
  now: () => Date.now(),
  onDraftValid: async (workflowId, doc, provenance) => {
    const validation = validateWorkflow(doc)
    if (!validation.ok) {
      // Unreachable through the service (processAnswer validated) — a
      // corrupted session's honest refusal, never a doomed version.
      throw new Error(`Draft for "${workflowId}" no longer validates: ${validation.errors[0]?.message ?? 'unknown error'}`)
    }
    await importWorkflow(validation.doc, provenance)
    backupSync.onWorkflowsChanged()
    return { version: validation.doc.version, doc: validation.doc }
  },
  runSelfTest: runDraftingSelfTest,
})

/**
 * The device heartbeat (task 2.2, design decision 1): module-level like the
 * other sync loops — every worker revival re-arms its 15-minute periodic
 * alarm and posts one contact immediately. Task 5.2: a contact response
 * that withdraws schedules from this device (ownership moved) disables them
 * locally; the hook marks the registration sync dirty, which is the ack.
 * add-ratings-and-autonomy task 5.4: an APPLIED server flag demoted the
 * workflow — the level is backed-up state (design decision 1), so the
 * account backup push must follow.
 */
const heartbeat = createHeartbeat({
  now: () => new Date(),
  alarms,
  onSchedulesChanged: () => schedulesSync.onSchedulesChanged(),
  onBackupChanged: () => backupSync.onWorkflowsChanged(),
})

/* ------------------------------------------------------------------ */
/* Uninstall deregistration (task 9.12)                                 */
/* ------------------------------------------------------------------ */

/**
 * Re-asserts `chrome.runtime.setUninstallURL` from the STORED pairing state
 * (task 9.12). Called on every worker start path and wherever the pairing
 * state changes:
 *
 * - paired → the capability URL `${backend}/api/v1/devices/uninstall?token=…`
 *   so Chrome opens a deregistering page after the extension is removed
 *   (the service worker is gone at that point — the token in the URL is the
 *   only remaining credential; see lib/uninstall.ts for the constraints);
 * - unpaired / token cleared (401 revocation) → `''` clears the URL;
 * - nothing sensible to set (malformed origin) → left untouched (null).
 *
 * Failure is logged and swallowed: an uninstall URL is best-effort, the
 * backend's Remove-device route remains the reliable path.
 */
async function refreshUninstallUrl(): Promise<void> {
  const settings = await loadSettings()
  const url = computeUninstallUrl(settings)
  if (url === null) return
  try {
    await browser.runtime.setUninstallURL(url)
  } catch (error) {
    console.error('[bwa] setUninstallURL failed', error)
  }
}

/**
 * Delivery wrapper that observes flush outcomes: a 401 revocation clears the
 * stored token (host/delivery.ts) — that pairing-state change must clear the
 * uninstall URL too, immediately, not at the next worker restart. The
 * account-deleted 410 (add-account-data-rights) clears the pairing the same
 * way, so it refreshes the URL identically.
 */
function noteDeliveryOutcome(outcome: FlushOutcome | null): void {
  if (outcome?.outcome === 'unauthorized' || outcome?.outcome === 'account-deleted') {
    void refreshUninstallUrl().catch((error: unknown) => logHookFailure('uninstallUrl')(error))
  }
}

const delivery: Delivery = {
  flushNow: async () => {
    const outcome = await outboxDelivery.flushNow()
    noteDeliveryOutcome(outcome)
    return outcome
  },
  handleFlushAlarm: async (name) => {
    const outcome = await outboxDelivery.handleFlushAlarm(name)
    noteDeliveryOutcome(outcome)
    return outcome
  },
  onWorkerStart: async () => {
    const outcome = await outboxDelivery.onWorkerStart()
    noteDeliveryOutcome(outcome)
    return outcome
  },
  onEnqueued: () => outboxDelivery.onEnqueued(),
}
setOutboxEnqueuedListener(() => delivery.onEnqueued())

/**
 * Late registration for the first-navigate gap (see chromeAdapter.ts): the
 * run tab is opened BEFORE the run is persisted, so the adapter registers it
 * into the window manager's registry as soon as the runId appears. Same
 * shape and key as windowManager.ts's persisted registry.
 */
async function registerRunTab(runId: string, tabId: number): Promise<void> {
  const driver = getStorageDriver()
  const registry = (await driver.get<Array<{ runId: string; tabId: number }>>('automationTabs')) ?? []
  if (registry.some((entry) => entry.tabId === tabId)) return
  registry.push({ runId, tabId })
  await driver.set('automationTabs', registry)
}

/** Re-assert the dynamically registered in-page scripts (startup path). */
const scriptingRegistrator: ScriptingRegistrator = {
  register: (scripts) => browser.scripting.registerContentScripts(scripts as Parameters<typeof browser.scripting.registerContentScripts>[0]),
  update: (scripts) => browser.scripting.updateContentScripts(scripts as Parameters<typeof browser.scripting.updateContentScripts>[0]),
  unregister: (filter) => browser.scripting.unregisterContentScripts(filter),
  getRegistered: () => browser.scripting.getRegisteredContentScripts(),
}

/** The `chrome.downloads` slice for the download hooks; null without the optional permission (task 7). */
const downloadsApi = (): DownloadsApiSlice | null => (browser as unknown as { downloads?: DownloadsApiSlice }).downloads ?? null

async function ensureStartupInpageRegistration(): Promise<void> {
  await reensureInpageRegistration({ scripting: scriptingRegistrator })
}

/* ------------------------------------------------------------------ */
/* Panel request handlers                                              */
/* ------------------------------------------------------------------ */

/**
 * The autonomy fields per workflow row (add-ratings-and-autonomy, tasks
 * 3.1/5.3/6.1 — ADDITIVE over the snapshot builder): the raw LEVEL and the
 * open RATING REQUEST for the workflow's LATEST terminal run — set when the
 * run has no rating yet and either a flag exists for it (`flagged`, the
 * web app's flag asking for the user's verdict) or it succeeded at level 0
 * (`trial-run`). The pure decision is `computeRatingRequest`
 * (lib/protocol.ts); this is the honest, cheap store assembly: one read
 * per store plus one rating lookup per workflow that HAS a terminal run.
 * Both fields are optional on the type, so the enrichment can never break
 * an older snapshot consumer.
 */
async function attachAutonomyStatus(snapshot: StatusSnapshot): Promise<StatusSnapshot> {
  const [states, history, flags] = await Promise.all([loadAutonomyStates(), loadRunHistory(), loadRunFlags()])
  // Latest TERMINAL run per workflow — history is oldest-first, so the last
  // match per workflow wins (waits and internal states never ask for a
  // rating).
  const latestTerminal = new Map<string, RunRecord>()
  for (const record of history) {
    if (record.state.status === 'queued' || record.state.status === 'running' || record.state.status === 'sign-in-requested' || record.state.status === 'ask-human') continue
    latestTerminal.set(record.workflowId, record)
  }
  const workflows = await Promise.all(
    snapshot.workflows.map(async (entry) => {
      // A missing store entry IS the task-1.1 default: level 2.
      const level = states[entry.id]?.level ?? 2
      const run = latestTerminal.get(entry.id)
      let ratingRequest: { runId: string; reason: 'trial-run' | 'flagged' } | undefined
      if (run !== undefined) {
        const rating = await loadRatingForRun(entry.id, run.runId)
        ratingRequest = computeRatingRequest({
          level,
          run: { runId: run.runId, status: run.state.status },
          hasRating: rating !== undefined,
          flagged: flags[run.runId] !== undefined,
        })
      }
      return {
        ...entry,
        level,
        ...(ratingRequest !== undefined ? { ratingRequest } : {}),
      }
    }),
  )
  return { ...snapshot, workflows }
}

async function approveVersion(
  raw: Extract<PanelToBackground, { type: 'approve-version' }>,
  host: Host,
  repair: RepairService | null,
): Promise<BackgroundToPanel> {
  // The PERMISSION REQUEST ITSELF happened in the side panel's approve click
  // (browser.permissions.request needs the user gesture, decision 8) — the
  // panel sends this message only after the request resolved. Here the grant
  // is recorded and the version activated; the ALARM itself lands with the
  // scheduler when the panel follows up with `schedule-version`.
  const record = await loadWorkflowRecord(raw.workflowId)
  const doc = record?.versions[raw.version]?.doc
  if (doc === undefined) {
    return { type: 'approval-result', workflowId: raw.workflowId, version: raw.version, outcome: 'approved', ok: false, error: 'version not found' }
  }
  // THE VERSION GATE (add-ratings-and-autonomy task 4.1, design decision 6):
  // approval is blocked while any ACTIVE test case of this version has not
  // passed its replay — the thrown StoreError (`version-gate-blocking`)
  // flows to the panel as the typed error reply the approval screen renders.
  try {
    await assertVersionGatePassed(raw.workflowId, raw.version)
  } catch (error) {
    if (error instanceof StoreError && error.code === 'version-gate-blocking') {
      return { type: 'approval-result', workflowId: raw.workflowId, version: raw.version, outcome: 'approved', ok: false, error: error.message }
    }
    throw error
  }
  const request = computeApprovalRequest(doc)
  await recordApproval(raw.workflowId, raw.version, {
    requestedOrigins: request.origins,
    requestedOptionalPermissions: request.optionalPermissions,
  })
  await setActiveVersion(raw.workflowId, raw.version)
  await recordScheduleChange(raw.workflowId, raw.version, true, 'approval recorded; the schedule lands via schedule-version')
  // Task 9.13: approval state is backed-up state — the account backup push
  // must follow (fire-and-forget; the sync owns its retries).
  backupSync.onWorkflowsChanged()
  // Task 4.7: approve = the user granted site access → the in-page script
  // may inject into exactly these origins (decision 9). The set accumulates
  // across approvals; a failure here must not fail the approval itself —
  // runs fail loudly at their first page contact instead.
  try {
    await addApprovedInpageOrigins(request.origins, { scripting: scriptingRegistrator })
  } catch (error) {
    console.error('[bwa] in-page script registration failed', error)
  }
  // add-repair-flow (task 3.2): an APPROVED repair draft restarts the
  // waiting occurrence (design decision 2 — "restart, not resume"). The
  // service checks the version's provenance (`repair`) and that a
  // page-changed run of this workflow still waits; anything else is a
  // no-op. Guarded: a restart failure must not fail the approval itself —
  // the approval is recorded, the occurrence can be restarted or the run
  // stopped from the panel.
  if (!STORE_THIN && repair !== null) {
    try {
      const restarted = await repair.notifyVersionApproved(raw.workflowId, raw.version)
      if (restarted) await host.recomputeBadge()
    } catch (error) {
      console.error('[bwa] the repair approval restart failed', error)
    }
  }
  return { type: 'approval-result', workflowId: raw.workflowId, version: raw.version, outcome: 'approved', ok: true }
}

/**
 * When a workflow runs by itself (decision 034): a direct setting on the
 * ACTIVE version. Taught workflows must have passed the readiness checks,
 * like everywhere a schedule is offered; turning it off is always allowed.
 */
async function setSchedule(raw: Extract<PanelToBackground, { type: 'set-schedule' }>, scheduler: Scheduler): Promise<OperationResult> {
  const refuse = (error: string): OperationResult => ({ type: 'operation-result', request: raw.type, ok: false, error })
  const record = await loadWorkflowRecord(raw.workflowId)
  const version = record?.activeVersion
  const doc = version !== undefined ? record?.versions[version]?.doc : undefined
  if (record === undefined || version === undefined || doc === undefined) return refuse('Approve a version first — then it can run by itself.')
  if (raw.cron === null) {
    await scheduler.unscheduleWorkflow(raw.workflowId, version)
    await setWorkflowTrigger(raw.workflowId, undefined)
  } else {
    const report = readinessForVersion(record, version)
    if (scheduleGate(workflowOrigin(record), report).blocked) {
      const open = (report?.items ?? []).filter((item) => item.status !== 'pass').map((item) => `“${item.label}”`)
      return refuse(`Not every check passed yet: ${open.join(', ')}. Press “Readiness” on this workflow to finish them.`)
    }
    const trigger: ScheduleTrigger = { ...doc.trigger, type: 'schedule', cron: raw.cron, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    // The message channel is untrusted: the one validator decides.
    const validation = validateWorkflow({ ...doc, trigger })
    if (!validation.ok) return refuse(validation.errors.map((issue) => issue.message).join(' '))
    // Before anything is stored: a cron that cannot be read must not stay.
    try {
      if (nextOccurrence(trigger, raw.workflowId, new Date()) === null) return refuse('That schedule would never run.')
    } catch {
      return refuse('That time could not be read.')
    }
    await setWorkflowTrigger(raw.workflowId, trigger)
    await scheduler.scheduleWorkflow(raw.workflowId, version)
  }
  backupSync.onWorkflowsChanged()
  return { type: 'operation-result', request: raw.type, ok: true }
}

/**
 * Restore an earlier version as the active one (task 2.3 of
 * add-version-history-and-diff): the store's `restoreVersion` makes the
 * version current and appends the `restored` change-log entry. A version
 * without an approval record on this device is refused with
 * `restore-without-approval`; its honest message rides the reply so the
 * panel can route to the approval screen instead.
 *
 * The schedule follows the ACTIVE version: when the workflow is scheduled,
 * the restore re-schedules through the scheduler — the occurrence +
 * early-check alarms re-arm against the RESTORED version's trigger, the
 * watermark re-seeds at the restore moment (nothing before it is owed) and
 * the backend registration is re-pushed. Leaving the schedule pinned to the
 * newer version would run the restored steps on the newer version's timing
 * — a rollback must not change WHEN a workflow fires.
 */
async function restoreWorkflowVersion(
  scheduler: Scheduler,
  raw: Extract<PanelToBackground, { type: 'restore-version' }>,
): Promise<OperationResult> {
  // THE VERSION GATE (add-ratings-and-autonomy tasks 4.1/4.2, design
  // decision 6): restoring an older version goes through the SAME gate as
  // approving — a version whose active cases have not passed cannot become
  // current. The thrown StoreError rides the reply like
  // `restore-without-approval` does, so the panel can route to the gate.
  try {
    await assertVersionGatePassed(raw.workflowId, raw.version)
  } catch (error) {
    if (error instanceof StoreError && error.code === 'version-gate-blocking') {
      return { type: 'operation-result', request: raw.type, ok: false, error: error.message }
    }
    throw error
  }
  try {
    await restoreVersion(raw.workflowId, raw.version)
  } catch (error) {
    if (error instanceof StoreError && error.code === 'restore-without-approval') {
      return { type: 'operation-result', request: raw.type, ok: false, error: error.message }
    }
    throw error
  }
  const scheduled = (await loadSchedules())[raw.workflowId]
  if (scheduled !== undefined) {
    try {
      await scheduler.scheduleWorkflow(raw.workflowId, raw.version)
      // A schedule the system PAUSED (`pause_and_notify`) stays paused: a
      // restore re-points the schedule at the restored version, but it must
      // not silently resume a schedule the user has not resumed (the panel's
      // Resume action re-arms from its `enabledAt`). scheduleWorkflow armed
      // fresh alarms — a paused schedule holds none, so clear them again.
      if (scheduled.paused === true) {
        await setSchedulePaused(raw.workflowId, true)
        await alarms.clear(workflowAlarmName(raw.workflowId))
        await alarms.clear(earlyCheckAlarmName(raw.workflowId))
      }
    } catch (error) {
      // The restore itself stands (the version IS current); a schedule that
      // cannot follow is reported honestly instead of silently keeping the
      // newer version's timing.
      return {
        type: 'operation-result',
        request: raw.type,
        ok: false,
        error: `Version ${raw.version} is current, but re-scheduling it failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
  // Task 9.13: the active version is backed-up state — the account backup
  // push must follow (mirrors approveVersion; fire-and-forget, the sync owns
  // its retries).
  backupSync.onWorkflowsChanged()
  return { type: 'operation-result', request: raw.type, ok: true }
}

/**
 * Pairing (task 8.3): exchange the web app's one-time code for a device
 * token, store it (+ the backend's device id), then flush everything the
 * outbox accumulated while unpaired (the pair-then-flush path). Honest
 * errors for 401 (invalid/expired/used code) and 429 (rate limited) ride
 * the shared operation-result envelope.
 */
async function pairDevice(raw: Extract<PanelToBackground, { type: 'pair-device' }>, delivery: Delivery): Promise<OperationResult> {
  const code = raw.code.trim().toUpperCase()
  if (code === '') {
    return { type: 'operation-result', request: raw.type, ok: false, error: 'Enter the pairing code shown in the web app (format XXXX-XXXX).' }
  }
  const settings = await loadSettings()
  const client = createBackendClient({ backendUrl: settings.backendUrl ?? DEFAULT_BACKEND_URL })
  try {
    const { deviceToken, deviceId } = await client.pair(code)
    // add-account-data-rights: a successful pairing RESETS the deletion
    // flags, so a later deletion can notify the user again.
    await updateSettings({ deviceToken, deviceId, paired: true, lastSyncError: undefined, accountDeleted: undefined, accountDeletedNoticeSeen: undefined })
    // Task 9.12: the pairing state changed — (re)set the uninstall URL so
    // removing the extension deregisters this device (capability route).
    await refreshUninstallUrl()
    // The flush result is visible through `get-delivery-status` (its
    // failure writes `lastSyncError`); the pairing itself succeeded.
    await delivery.flushNow()
    // Task 9.13 initial sync: mark BOTH dirty flags first (a worker death
    // right after pairing still retries from the persisted flags), then
    // force the first full-state pushes — the fresh device's schedule
    // registrations and account backup must reach the backend now.
    schedulesSync.onSchedulesChanged()
    backupSync.onWorkflowsChanged()
    void schedulesSync.pushNow({ force: true }).catch(logHookFailure('schedules-sync'))
    void backupSync.pushNow({ force: true }).catch(logHookFailure('backup-sync'))
    return { type: 'operation-result', request: raw.type, ok: true }
  } catch (error) {
    return { type: 'operation-result', request: raw.type, ok: false, error: backendErrorText(error) }
  }
}

/** The panel's "Sync now": one flush attempt, honestly reported. */
async function syncNow(delivery: Delivery): Promise<OperationResult> {
  const outcome = await delivery.flushNow()
  switch (outcome.outcome) {
    case 'unpaired':
      return { type: 'operation-result', request: 'sync-now', ok: false, error: 'This device is not paired — enter a pairing code first.' }
    case 'unauthorized':
      return { type: 'operation-result', request: 'sync-now', ok: false, error: 'Device access was revoked — pair this device again.' }
    case 'account-deleted':
      return { type: 'operation-result', request: 'sync-now', ok: false, error: ACCOUNT_DELETED_NOTICE }
    case 'failed':
      return { type: 'operation-result', request: 'sync-now', ok: false, error: outcome.message }
    default:
      return { type: 'operation-result', request: 'sync-now', ok: true }
  }
}

/** The Account section's data: pairing state + every sync loop's last attempt. */
async function getDeliveryStatus(): Promise<DeliveryStatusReply> {
  const [settings, outbox] = await Promise.all([loadSettings(), loadResultOutbox()])
  return {
    type: 'delivery-status',
    status: {
      paired: isPairedSettings(settings),
      ...(settings.deviceId !== undefined ? { deviceId: settings.deviceId } : {}),
      lastSyncAt: settings.lastSyncAt ?? null,
      lastSyncError: settings.lastSyncError ?? null,
      pendingCount: outbox.length,
      schedulesSyncError: settings.schedulesSyncError ?? null,
      backupSyncError: settings.backupSyncError ?? null,
      accountDeleted: settings.accountDeleted === true,
      accountDeletedNoticeSeen: settings.accountDeletedNoticeSeen === true,
    },
  }
}

/**
 * Restore from the account backup (task 9.13/A4): fetch the payload, plan
 * it (pure logic, lib/restore.ts), then import every plannable version
 * through the SAME store path the dev-flagged file import uses — unapproved
 * drafts, approval metadata ignored, NO schedules registered. Per-version
 * validation skips ride the reply's `messages`; the panel renders the
 * summary inline.
 */
async function restoreFromBackup(): Promise<RestoreResultReply> {
  const settings = await loadSettings()
  if (!isPairedSettings(settings)) {
    return { type: 'restore-result', ok: false, error: 'This device is not paired — enter a pairing code first.' }
  }
  const client = createBackendClient({
    backendUrl: settings.backendUrl ?? DEFAULT_BACKEND_URL,
    token: async () => settings.deviceToken ?? null,
  })
  let payload: BackupRestorePayload
  try {
    payload = await client.fetchBackup()
  } catch (error) {
    return { type: 'restore-result', ok: false, error: backendErrorText(error) }
  }
  const plan = planRestore(payload)
  const messages = [
    restoreSummary(plan),
    ...plan.invalid.map((entry) => `Skipped ${entry.clientId} version ${entry.version}: ${entry.message}`),
  ]
  try {
    // Per-version provenance (add-launch-metrics task 1.1, design decision
    // 1): a restored version KEEPS the provenance its backup carries; a
    // version with no map entry becomes `restore`. The setter is
    // WRITE-ONCE — a version this device already stores keeps its own
    // provenance, whatever the backup says.
    for (const op of plan.ops) {
      await importWorkflow(op.doc)
      await setVersionProvenance(op.clientId, op.version, op.provenance ?? { source: 'restore' })
    }
    // AUTONOMY DATA (add-ratings-and-autonomy task 5.1, design decision 1):
    // the workflow's cases, ratings and LEVEL come back WITH it. Cases are
    // written through `saveTestCase` (the 10-active-case cap and the id
    // dedupe hold); ratings are MERGED — a run this device already rated
    // keeps its local verdict, the rest append, capped at the store's
    // newest-100 — and NEVER feed the engine here (restoring history must
    // not re-demote the freshly restored state); the level is set EXACTLY
    // as the backup carries it (`saveAutonomyState`, never higher — only a
    // backup a device wrote can carry a level), the store default when the
    // backup carries none. A failed rating merge leaves the docs restored
    // and reports honestly (the cases/level ride on).
    for (const extras of plan.workflows) {
      for (const testCase of extras.testCases) await saveTestCase(testCase)
      await saveAutonomyState(extras.clientId, restoredAutonomyState(extras.autonomy?.level ?? 2, new Date().toISOString()))
      try {
        const driver = getStorageDriver()
        const existing = await loadRatings()
        existing[extras.clientId] = mergeRestoredRatings(
          existing[extras.clientId] ?? [],
          restoredRatingRecords(extras.clientId, extras.ratings),
        ).slice(-RATINGS_LIMIT)
        await driver.set(STORAGE_KEYS.ratings, existing)
      } catch (error) {
        console.error('[bwa] restore: rating merge failed', error)
      }
    }
  } catch (error) {
    return { type: 'restore-result', ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  return { type: 'restore-result', ok: true, restored: plan.workflowIds.length, messages }
}

/**
 * add-store-thin-build: the STORE_THIN build ships NO recorder, so any
 * recorder-* request that still arrives (e.g. from a stale side panel opened
 * before an extension update) gets THIS honest error in the request's own
 * typed reply shape — the existing error-reply conventions, never an
 * unhandled throw. In the DEFAULT build these replies sit behind the
 * `STORE_THIN || recorder === null` guards (never taken) and the bundler
 * folds them away with the rest of the store-only branch.
 */
const RECORDER_UNAVAILABLE_ERROR = 'The recorder is not part of this build — import a workflow file instead.'

/**
 * add-repair-flow: the same convention for the repair routes in a
 * STORE_THIN build (repair depends on the drafting routes, so it folds with
 * them — see the `repair` construction in defineBackground).
 */
const REPAIR_UNAVAILABLE_ERROR = 'Repair is not part of this build.'

/**
 * add-guided-builder: the same convention for the builder routes in a
 * STORE_THIN build (the builder depends on the drafting routes; the frame
 * script pair is excluded from that build's entrypoint list, so the session
 * could never register it).
 */
const BUILDER_UNAVAILABLE_ERROR = 'The guided builder is not part of this build.'

/**
 * The builder session's command channel (the wiring task's main-frame
 * choice): `tabs.sendMessage` with `{frameId: 0}` — the outline, the
 * highlights, the steps and the data-sent windows are main-frame surfaces
 * in this wave (cross-origin frames are outline entries without
 * descending). Null when the frame did not answer (a navigating page).
 */
async function sendBuilderCommand(tab: BuilderTabTarget, message: unknown): Promise<unknown | null> {
  try {
    return await browser.tabs.sendMessage(tab.tabId, message, { frameId: 0 })
  } catch {
    return null
  }
}

type BuilderCheck = { check: string; passed: boolean; expected?: string }

/** Every tab the browser opened lately (registered at startup): a click's late new tab is found here. */
const createdTabs = createTabRegistry()

/**
 * A tab the opener tab opened at or after `sinceIso` that is still open,
 * waiting up to `waitMs` for it to appear and then up to 4 s for its
 * address; null when none did. `url` is EMPTY when the tab is there but its
 * address cannot be learned (a blank tab the page fills in later): the panel
 * then asks the user which site it is on.
 */
async function openedTabSince(opener: BuilderTabTarget, sinceIso: string, waitMs: number): Promise<{ tabId: number; url: string } | null> {
  const sinceMs = Date.parse(sinceIso)
  if (Number.isNaN(sinceMs)) return null
  let windowId: number | undefined
  try {
    windowId = (await browser.tabs.get(opener.tabId)).windowId
  } catch {
    windowId = undefined
  }
  const where = { tabId: opener.tabId, ...(windowId !== undefined ? { windowId } : {}) }
  const appearBy = Date.now() + waitMs
  let tabId = createdTabs.find(where, sinceMs)
  while (tabId === null && Date.now() < appearBy) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    tabId = createdTabs.find(where, sinceMs)
  }
  if (tabId === null) return null
  // The tab's own address is readable only on a site the extension may
  // already access: elsewhere (the case that needs following most — an
  // invoice on the payment provider's site) the page that opened it tells
  // the address it opened.
  const startedAt = Date.now()
  const addressBy = startedAt + 4_000
  let pending = ''
  while (Date.now() < addressBy) {
    try {
      const current = await browser.tabs.get(tabId)
      if (current.url !== undefined && /^https?:/i.test(current.url)) return { tabId, url: current.url }
      // Still loading: this address may yet redirect to another site, so it
      // counts only when nothing better arrives in time.
      pending = current.pendingUrl !== undefined && /^https?:/i.test(current.pendingUrl) ? current.pendingUrl : ''
    } catch {
      return null // the tab closed again
    }
    if (Date.now() - startedAt >= 1_000) {
      const reply = await sendBuilderCommand(opener, { type: 'builder-opened-urls-since', sessionId: opener.sessionId, sinceIso })
      const urls = typeof reply === 'object' && reply !== null && Array.isArray((reply as { urls?: unknown }).urls) ? (reply as { urls: unknown[] }).urls : []
      const last = urls.filter((url): url is string => typeof url === 'string' && /^https?:/i.test(url)).at(-1)
      // An address on a site the extension CAN read, while the tab itself is
      // unreadable, means the tab was redirected elsewhere: not its address.
      if (last !== undefined && !(await canReadSite(last))) return { tabId, url: last }
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return { tabId, url: pending }
}

async function canReadSite(url: string): Promise<boolean> {
  try {
    return await browser.permissions.contains({ origins: [`${new URL(url).protocol}//${new URL(url).hostname}/*`] })
  } catch {
    return false
  }
}

/**
 * Whether a download started after `sinceIso` (the guided builder's evidence
 * that a download step downloads): Chrome lists every download the page
 * starts — a link, an attachment, a blob — so one search covers them all.
 */
async function builderDownloadStartedSince(sinceIso: string, waitMs: number): Promise<'started' | 'none' | 'no-permission'> {
  const api = (browser as unknown as { downloads?: { search(query: { startedAfter: string; limit: number }): Promise<unknown[]> } }).downloads
  if (api === undefined || api === null) return 'no-permission'
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      if ((await api.search({ startedAfter: sinceIso, limit: 1 })).length > 0) return 'started'
    } catch {
      return 'none'
    }
    if (Date.now() >= deadline) return 'none'
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/** Polls the session tab until a builder frame answers with a ready page; its URL, or null at the deadline. */
async function waitForBuilderPage(tab: BuilderTabTarget): Promise<string | null> {
  const deadline = Date.now() + BUILDER_NAVIGATE_SETTLE_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, BUILDER_NAVIGATE_POLL_MS))
    const reply = await sendBuilderCommand(tab, { type: 'builder-page-status', sessionId: tab.sessionId })
    if (typeof reply === 'object' && reply !== null && (reply as { type?: unknown }).type === 'builder-page-status-result') {
      const status = reply as { ready?: boolean; url?: string }
      if (status.ready === true && typeof status.url === 'string') return status.url
    }
  }
  return null
}

/** The urlIncludes check: polls the page's address for a few seconds (a click's navigation may still be starting). */
async function waitForUrlIncludes(tab: BuilderTabTarget, needle: string, knownUrl: string | undefined): Promise<{ check: BuilderCheck; url?: string }> {
  const deadline = Date.now() + 8_000
  let url = knownUrl
  for (;;) {
    if (url !== undefined && url.includes(needle)) return { check: { check: 'urlIncludes', passed: true, expected: needle }, url }
    if (Date.now() >= deadline) return { check: { check: 'urlIncludes', passed: false, expected: needle }, ...(url !== undefined ? { url } : {}) }
    await new Promise((resolve) => setTimeout(resolve, BUILDER_NAVIGATE_POLL_MS))
    try {
      const current = await browser.tabs.get(tab.tabId)
      if (typeof current.url === 'string') url = current.url
    } catch {
      // The tab is gone: the check fails at the deadline.
    }
  }
}

/** The step's expected result checked on the page the step landed on (page checks in the frame, the address here). */
async function checkExpectInTab(tab: BuilderTabTarget, request: BuilderRunRequest, landedUrl: string): Promise<{ url: string; checks: BuilderCheck[] }> {
  const { urlIncludes, ...pageExpect } = request.expect ?? {}
  const checks: BuilderCheck[] = []
  if (Object.keys(pageExpect).some((key) => key !== 'timeoutMs')) {
    const expectReply = await sendBuilderCommand(tab, {
      type: 'builder-check-expect',
      sessionId: tab.sessionId,
      step: request.step,
      expect: pageExpect,
    })
    if (typeof expectReply === 'object' && expectReply !== null && Array.isArray((expectReply as { checks?: unknown }).checks)) {
      checks.push(...(expectReply as { checks: BuilderCheck[] }).checks)
    }
  }
  let url = landedUrl
  if (urlIncludes !== undefined && urlIncludes !== '') {
    const urlCheck = await waitForUrlIncludes(tab, urlIncludes, landedUrl)
    checks.push(urlCheck.check)
    if (urlCheck.url !== undefined) url = urlCheck.url
  }
  return { url, checks }
}

/** How long a navigate step may take to settle before the run reports failure. */
const BUILDER_NAVIGATE_SETTLE_MS = 20_000
const BUILDER_NAVIGATE_POLL_MS = 500

/**
 * Executes ONE step in the session tab (decision 1: the extension acts as a
 * one-step run). navigate runs BACKGROUND-side (`tabs.update` + a bounded
 * page-status wait + the frame's expect check — a full navigation destroys
 * the frame that would otherwise answer); every other kind is the frame's
 * `builder-run-step` command (the run adapter's DOM semantics).
 */
async function runBuilderStepInTab(tab: BuilderTabTarget, request: BuilderRunRequest): Promise<BuilderRunOutcome> {
  if (request.kind === 'navigate') {
    if (request.url === undefined) return { ok: false, error: 'the navigate step carries no address' }
    try {
      await browser.tabs.update(tab.tabId, { url: request.url })
    } catch (error) {
      return { ok: false, error: `the page could not be opened: ${error instanceof Error ? error.message : String(error)}` }
    }
    const landedUrl = await waitForLoadedPage(
      {
        frameUrl: async () => {
          const reply = await sendBuilderCommand(tab, { type: 'builder-page-status', sessionId: tab.sessionId })
          if (typeof reply !== 'object' || reply === null || (reply as { type?: unknown }).type !== 'builder-page-status-result') return null
          const status = reply as { ready?: boolean; url?: string }
          return status.ready === true && typeof status.url === 'string' ? status.url : null
        },
        loading: async () => (await browser.tabs.get(tab.tabId).catch(() => null))?.status === 'loading',
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
      },
      BUILDER_NAVIGATE_SETTLE_MS,
    )
    if (landedUrl === null) return { ok: false, error: 'the page did not finish loading within 20 seconds' }
    const settled = await checkExpectInTab(tab, request, landedUrl)
    return { ok: true, url: settled.url, checks: settled.checks }
  }
  if (request.kind === 'next-page') {
    const next = request.nextPage
    if (next === undefined) return { ok: false, error: 'the step carries no pager' }
    let before: string | undefined
    try {
      before = (await browser.tabs.get(tab.tabId)).url
    } catch {
      return { ok: false, error: 'the tab is gone' }
    }
    const reply = await sendBuilderCommand(tab, {
      type: 'builder-next-page',
      sessionId: tab.sessionId,
      spec: { by: next.by, target: next.target },
      currentPage: next.currentPage,
      act: 'open',
    })
    if (typeof reply !== 'object' || reply === null || (reply as { type?: unknown }).type !== 'builder-next-page-result') {
      return { ok: false, error: 'the page did not answer' }
    }
    const answer = reply as { pagerSeen: boolean; nextFound: boolean }
    if (!answer.nextFound) {
      return { ok: false, error: answer.pagerSeen ? 'the control for the next page was not found, or it is disabled' : 'the pager was not found on the page' }
    }
    // The click leaves the page (or changes it): wait for the address to change, then for the new page.
    const moveDeadline = Date.now() + 8_000
    while (Date.now() < moveDeadline) {
      await new Promise((resolve) => setTimeout(resolve, BUILDER_NAVIGATE_POLL_MS))
      try {
        if ((await browser.tabs.get(tab.tabId)).url !== before) break
      } catch {
        return { ok: false, error: 'the tab is gone' }
      }
    }
    const landed = await waitForBuilderPage(tab)
    if (landed === null) return { ok: false, error: 'the next page did not finish loading within 20 seconds' }
    return { ok: true, url: landed, checks: [] }
  }
  // A click may make the PAGE open a new tab (window.open, a scripted
  // target=_blank): watch for tabs this tab opens while the step runs, so
  // the session can follow it instead of losing the page.
  const clickedAtIso = new Date().toISOString()
  const reply = await sendBuilderCommand(tab, {
    type: 'builder-run-step',
    sessionId: tab.sessionId,
    step: request.step,
    kind: request.kind as 'click' | 'type' | 'select' | 'check' | 'extract' | 'wait_for' | 'download' | 'save_page',
    locators: request.locators,
    ...(request.within !== undefined ? { within: request.within } : {}),
    ...(request.inRow !== undefined ? { inRow: request.inRow } : {}),
    ...(request.value !== undefined ? { value: request.value } : {}),
    ...(request.extractName !== undefined ? { extractName: request.extractName } : {}),
    ...(request.expect !== undefined ? { expect: request.expect } : {}),
    ...(request.payment !== undefined ? { payment: request.payment } : {}),
  })
  if (
    typeof reply !== 'object' ||
    reply === null ||
    (reply as { type?: unknown }).type !== 'builder-run-step-result'
  ) {
    // The usual reason: the click LOADED A NEW PAGE, which tore down the
    // frame before it answered. Wait for the new page, then check the
    // expected result there — a navigating click is a normal step.
    const openedEarly = await openedTabSince(tab, clickedAtIso, 500)
    if (openedEarly !== null) return { ok: true, ...(openedEarly.url !== '' ? { url: openedEarly.url } : {}), checks: [], openedTab: openedEarly }
    const landed = await waitForBuilderPage(tab)
    if (landed === null) return { ok: false, error: 'the page did not answer and no new page finished loading within 20 seconds' }
    const settled = await checkExpectInTab(tab, request, landed)
    const failed = settled.checks.find((check) => !check.passed)
    return {
      ok: failed === undefined,
      ...(failed !== undefined ? { error: `the expected result was not met (${failed.check})` } : {}),
      url: settled.url,
      checks: settled.checks,
    }
  }
  const result = reply as {
    ok?: boolean
    error?: string
    paymentButton?: string
    paymentLabel?: string
    notPressed?: true
    matchedLocator?: string | null
    matchCount?: number
    url?: string
    checks?: Array<{ check: string; passed: boolean; expected?: string }>
    extracted?: Array<{ name: string; value: string }>
  }
  if (result.paymentButton !== undefined) return { ok: false, notPressed: true, error: result.error ?? 'refused', paymentButton: result.paymentButton, paymentLabel: result.paymentLabel ?? '' }
  // A new tab opened by the step: the session follows it (and checks the
  // expected result there), so this tab's checks do not decide.
  const opened = await openedTabSince(tab, clickedAtIso, request.kind === 'click' ? 2_000 : 0)
  if (opened !== null) {
    return {
      ok: true,
      ...(opened.url !== '' ? { url: opened.url } : {}),
      checks: [],
      openedTab: opened,
      ...(result.matchCount !== undefined ? { matchCount: result.matchCount } : {}),
      ...(result.matchedLocator !== undefined ? { matchedLocator: result.matchedLocator } : {}),
    }
  }
  // The address check is the background's (the frame cannot see a
  // navigation it started): wait briefly for the URL to settle.
  const urlIncludes = request.expect?.urlIncludes
  if (urlIncludes !== undefined && urlIncludes !== '') {
    const urlCheck = await waitForUrlIncludes(tab, urlIncludes, result.url)
    result.checks = [...(result.checks ?? []), urlCheck.check]
    if (urlCheck.url !== undefined) result.url = urlCheck.url
    if (!urlCheck.check.passed && result.ok === true) {
      result.ok = false
      result.error = 'the expected result was not met (urlIncludes)'
    }
  }
  return {
    ok: result.ok === true,
    ...(result.notPressed === true ? { notPressed: true as const } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.matchedLocator !== undefined ? { matchedLocator: result.matchedLocator } : {}),
    ...(result.matchCount !== undefined ? { matchCount: result.matchCount } : {}),
    ...(result.url !== undefined ? { url: result.url } : {}),
    ...(result.checks !== undefined ? { checks: result.checks } : {}),
    ...(result.extracted !== undefined ? { extracted: result.extracted } : {}),
  }
}

/**
 * Maps one repair service result onto the flow reply (`repair-start` /
 * `repair-submit-answer`), the way `draftingFlowReply` does for drafting.
 */
function repairFlowReply(
  type: 'repair-start-result' | 'repair-submit-result',
  runId: string,
  result: RepairFlowResult,
): RepairFlowReply {
  const outcome: RepairOutcome = result.outcome
  const base = { type, runId, status: result.status }
  switch (outcome.kind) {
    case 'needs_answers':
      return { ...base, ok: true, outcome: outcome.kind, questions: outcome.questions, questionsTruncated: outcome.questionsTruncated }
    case 'proposal_stored':
      return {
        ...base,
        ok: true,
        outcome: outcome.kind,
        version: outcome.version,
        doc: outcome.doc,
        status: result.status,
      }
    case 'limit_reached':
    case 'pending_paste':
    case 'session_closed':
      return { ...base, ok: true, outcome: outcome.kind }
    case 'no_run':
    case 'not_repairable':
      return { ...base, ok: false, outcome: outcome.kind, error: outcome.message }
    case 'no_session':
      return { ...base, ok: false, outcome: outcome.kind }
    case 'no_key':
      return { ...base, ok: false, outcome: outcome.kind, provider: outcome.provider, error: `No ${outcome.provider} API key is configured — add one in the drafting settings.` }
    case 'bad_request':
      return { ...base, ok: false, outcome: outcome.kind, error: outcome.message }
    case 'provider_error':
      return {
        ...base,
        ok: false,
        outcome: outcome.kind,
        errorKind: outcome.errorKind,
        error: outcome.message,
        ...(outcome.capScope !== undefined ? { capScope: outcome.capScope } : {}),
        ...(outcome.resetsAt !== undefined ? { resetsAt: outcome.resetsAt } : {}),
      }
  }
}

/** Maps one hand-over outcome onto its reply (task 3.3). */
function repairHandoverReply(runId: string, outcome: RepairHandoverOutcome): RepairHandoverReply {
  switch (outcome.kind) {
    case 'draft_stored':
      return { type: 'repair-handover-result', ok: true, runId, outcome: outcome.kind, version: outcome.version, doc: outcome.doc }
    case 'evidence':
      return { type: 'repair-handover-result', ok: true, runId, outcome: outcome.kind, evidence: outcome.evidence }
    case 'cancelled':
    case 'timeout':
    case 'no_run':
    case 'no_session':
    case 'no_tab':
    case 'sensitive':
    case 'error':
      return {
        type: 'repair-handover-result',
        ok: outcome.kind === 'cancelled' || outcome.kind === 'timeout',
        runId,
        outcome: outcome.kind,
        ...(outcome.kind !== 'cancelled' && outcome.kind !== 'timeout' ? { error: outcome.message } : {}),
      }
  }
}

/**
 * Maps one drafting service result onto the flow reply (`drafting-start` /
 * `drafting-submit-answer`). `draft_valid` carries the stored version + doc
 * so the panel opens the approval screen; `provider_error` carries the
 * mapped kind and the honest message (never key material).
 */
function draftingFlowReply(
  type: 'drafting-start-result' | 'drafting-submit-result',
  workflowId: string,
  result: DraftingFlowResult,
): DraftingFlowReply {
  const outcome: DraftingOutcome = result.outcome
  const base = { type, workflowId, status: result.status }
  switch (outcome.kind) {
    case 'needs_answers':
      return { ...base, ok: true, outcome: outcome.kind, questions: outcome.questions, questionsTruncated: outcome.questionsTruncated }
    case 'draft_valid':
      return { ...base, ok: true, outcome: outcome.kind, version: outcome.version, doc: outcome.doc }
    case 'limit_reached':
    case 'pending_paste':
    case 'session_closed':
      return { ...base, ok: true, outcome: outcome.kind }
    case 'no_session':
      return { ...base, ok: false, outcome: outcome.kind }
    case 'session_busy':
      return { ...base, ok: false, outcome: outcome.kind, error: 'The self-test replay is still running — the next turn cannot start yet.' }
    case 'no_key':
      return { ...base, ok: false, outcome: outcome.kind, provider: outcome.provider, error: `No ${outcome.provider} API key is configured — add one in the drafting settings.` }
    case 'no_recording':
      return { ...base, ok: false, outcome: outcome.kind, error: outcome.message }
    case 'bad_request':
      return { ...base, ok: false, outcome: outcome.kind, error: outcome.message }
    case 'provider_error':
      return {
        ...base,
        ok: false,
        outcome: outcome.kind,
        errorKind: outcome.errorKind,
        error: outcome.message,
        ...(outcome.capScope !== undefined ? { capScope: outcome.capScope } : {}),
        ...(outcome.resetsAt !== undefined ? { resetsAt: outcome.resetsAt } : {}),
      }
  }
}

/**
 * Mirrors the session's `lastError` structured cap facts onto a
 * `builder-result` reply (the session/protocol task's Gap 3): a failed
 * provider send carries its cap scope + reset instant (or plan-required) on
 * the status, and the reply carries the same facts at the top level — the
 * failed action's own reply names WHICH cap was hit and when it lifts.
 * Field names mirror `DraftingFlowReply`'s errorKind/capScope/resetsAt.
 */
function builderCapFieldsOf(session: BuilderSessionStatus | null): Pick<BuilderResultReply, 'errorKind' | 'capScope' | 'resetsAt'> {
  const lastError = session?.lastError
  if (lastError === undefined || lastError === null) return {}
  return {
    errorKind: lastError.kind,
    ...(lastError.scope !== undefined ? { capScope: lastError.scope } : {}),
    ...(lastError.resetsAt !== undefined ? { resetsAt: lastError.resetsAt } : {}),
  }
}

async function routePanelMessage(
  host: Host,
  scheduler: Scheduler,
  delivery: Delivery,
  recorder: RecorderSession | null,
  repair: RepairService | null,
  builder: BuilderSession | null,
  raw: PanelToBackground,
): Promise<BackgroundToPanel> {  switch (raw.type) {
    case 'ping':
      return { type: 'pong', at: new Date().toISOString() }
    case 'get-status':
      // The autonomy fields ride the snapshot (add-ratings-and-autonomy):
      // per-workflow level + the open rating request (task 3.1).
      return { type: 'status', snapshot: await attachAutonomyStatus(await buildStatusSnapshot()) }
    case 'list-workflows':
      return { type: 'workflow-list', workflows: (await attachAutonomyStatus(await buildStatusSnapshot())).workflows }
    case 'run-on-demand': {
      // Task 3.4 (design decision 5): the on-demand form's explicit values
      // and the confirmed "Fetch again" answer ride the request.
      const result = await host.runOnDemand(raw.workflowId, {
        ...(raw.inputs !== undefined ? { inputs: raw.inputs } : {}),
        ...(raw.rerun === true ? { rerun: true } : {}),
      })
      return result.ok
        ? { type: 'run-accepted', ok: true, runId: result.runId }
        : { type: 'run-accepted', ok: false, error: result.error }
    }
    case 'run-self-test': {
      // add-readiness-check (task 3.2): the self-test replays one draft
      // version with the recorded input values; the runner's terminal hook
      // compares it with the recording and stores the report per version.
      // In-page registration FIRST (the recorder-replay case's reason): the
      // version's domains may never have been approved, and the run's tab
      // answers page-ready only through the dynamically registered pair.
      const record = await loadWorkflowRecord(raw.workflowId)
      const domains = record?.versions[raw.version]?.doc.permissions.domains
      if (domains !== undefined) {
        try {
          await addApprovedInpageOrigins(
            domains.flatMap((domain) => [`http://*.${domain}/*`, `https://*.${domain}/*`]),
            { scripting: scriptingRegistrator },
          )
        } catch (error) {
          console.error('[bwa] in-page script registration failed', error)
        }
      }
      const result = await startSelfTestRun(raw.workflowId, raw.version, {
        recordings: { load: (workflowId) => loadRecording(workflowId) },
        mappingEntries: (workflowId) => loadMappingEntries(workflowId),
        enqueue: (entry) => host.enqueue(entry),
        now: () => new Date(),
      })
      return result.ok
        ? { type: 'run-accepted', ok: true, runId: result.runId }
        : { type: 'run-accepted', ok: false, error: result.error }
    }
    case 'start-trial-run': {
      // add-readiness-check (task 3.3): the trial is an on-demand run of ONE
      // (pinned) version with the user's other-item values, flagged so the
      // runner stores its outcome + prompt evidence per version.
      const result = await host.runOnDemand(raw.workflowId, {
        version: raw.version,
        trial: true,
        ...(raw.inputs !== undefined ? { inputs: raw.inputs } : {}),
      })
      return result.ok
        ? { type: 'run-accepted', ok: true, runId: result.runId }
        : { type: 'run-accepted', ok: false, error: result.error }
    }
    case 'confirm-trial-run': {
      // add-readiness-check (task 3.3): the user answered "Is this the right
      // result?" — stored on the trial record; rejected runs stay listed so
      // the readiness report can name them.
      const result = await setTrialConfirmation(raw.workflowId, raw.version, raw.runId, raw.confirmed)
      return { type: 'operation-result', request: raw.type, ok: result.ok, ...(result.ok ? {} : { error: result.error }) }
    }
    case 'set-no-other-items': {
      // add-readiness-check (task 3.3): the trials alternative answer.
      await setNoOtherItems(raw.workflowId, raw.version)
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'set-effect-confirmed': {
      // add-readiness-check (task 3.4): one-tap "only shows results"
      // confirmations for steps without a recorded answer (design decision 7).
      await setEffectConfirmations(raw.workflowId, raw.version, raw.stepIds)
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'resume-schedule': {
      // Task 3.3: the paused schedule's Resume action — clears the pause
      // and sets `enabledAt` (the scheduler owns both); the badge
      // recomputes so a paused-state mark clears immediately.
      const resumed = await scheduler.resumeSchedule(raw.workflowId)
      await host.recomputeBadge()
      return {
        type: 'operation-result',
        request: raw.type,
        ok: resumed,
        ...(resumed ? {} : { error: 'No schedule exists for this workflow — approve and schedule a version first.' }),
      }
    }
    case 'set-schedule':
      return setSchedule(raw, scheduler)
    case 'set-success-notices': {
      // Task 6.1: the per-workflow toggle — on means success notices flow
      // for every success; off restores the first-two limit.
      await saveNoticePref(raw.workflowId, { successNotices: raw.enabled })
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'get-schedule-owner': {
      // Task 5.2 (design decision 8): who owns this workflow's schedule
      // RIGHT NOW, from the backend's backup GET sibling map. Unpaired or
      // unreachable → ownedHere (the screen stays silent); a foreign owner
      // with a name produces the move warning.
      const settings = await loadSettings()
      if (!isPairedSettings(settings)) return { type: 'schedule-owner', workflowId: raw.workflowId, ownedHere: true }
      const client = createBackendClient({
        backendUrl: settings.backendUrl ?? DEFAULT_BACKEND_URL,
        token: async () => settings.deviceToken ?? null,
      })
      try {
        const backup = await client.fetchBackup()
        const owner = resolveScheduleOwner(backup.scheduleOwnerByWorkflow, raw.workflowId, settings.deviceId)
        return { type: 'schedule-owner', workflowId: raw.workflowId, ...owner }
      } catch (error) {
        return { type: 'schedule-owner', workflowId: raw.workflowId, ownedHere: true, error: backendErrorText(error) }
      }
    }
    case 'dismiss-device-notices': {
      // Tasks 3.3/5.2: the user dismissed the notices section — the list
      // clears (pauses stay visible through the workflow rows).
      await clearDeviceNotices()
      await host.recomputeBadge()
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'engage-kill-switch':
      await host.engageKillSwitch()
      return { type: 'operation-result', request: raw.type, ok: true }
    case 'release-kill-switch':
      await host.releaseKillSwitch()
      return { type: 'operation-result', request: raw.type, ok: true }
    case 'stop-run': {
      // add-waiting-run-stop (task 1.3): the panel's per-run Stop on
      // waiting, queued and held rows. `ok: false` = nothing to stop — the
      // run already ended or resumed between the panel's render and the
      // click; the next status poll shows the truth.
      const stopped = await host.stopRun(raw.runId)
      return {
        type: 'operation-result',
        request: raw.type,
        ok: stopped,
        ...(stopped ? {} : { error: 'This run is not waiting or queued anymore — nothing to stop.' }),
      }
    }
    case 'builder-suggest-matching': {
      if (STORE_THIN || builder === null) return { type: 'matching-suggestion', ok: false, error: BUILDER_UNAVAILABLE_ERROR }
      return { type: 'matching-suggestion', ...(await builder.suggestMatching(raw.headers, raw.columns)) }
    }
    case 'go-on-now': {
      const went = await host.goOnNow()
      return {
        type: 'operation-result',
        request: raw.type,
        ok: went,
        ...(went ? {} : { error: 'No pause is running any more.' }),
      }
    }
    case 'bring-window-forward':
      // Bring the automation window forward (decision 10, task 6.3). The
      // `site` refinement is the sign-in flow's business; the whole window
      // is raised for now.
      {
        const ok = await host.raiseWindow()
        return { type: 'operation-result', request: raw.type, ok, ...(ok ? {} : { error: 'No automation window exists yet.' }) }
      }
    case 'approve-version':
      return approveVersion(raw, host, repair)
    case 'decline-version': {
      await recordDecline(raw.workflowId, raw.version)
      return { type: 'approval-result', workflowId: raw.workflowId, version: raw.version, outcome: 'declined', ok: true }
    }
    case 'import-workflow': {
      // Unflagged (add-store-thin-build task 1.3): file import is the
      // user-authoring path in a build without the recorder — always
      // validated, never gated.
      // `doc` arrives untrusted over the message channel: run the one validator.
      const validation = validateWorkflow(raw.doc)
      if (!validation.ok) {
        return { type: 'import-result', ok: false, errors: validation.errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`) }
      }
      // add-launch-metrics task 1.1 (design decision 1): file imports are
      // `import` provenance; the bundled sample's well-known id still wins
      // inside the store, exactly as it always has for the record origin.
      const record = await importWorkflow(raw.doc, { source: 'import' })
      // Task 9.13: the workflow store changed — the account backup push
      // must follow (fire-and-forget; the sync owns its retries).
      backupSync.onWorkflowsChanged()
      return { type: 'import-result', ok: true, workflowId: record.id, version: raw.doc.version }
    }
    case 'export-workflow': {
      // Task 1.3 (add-store-thin-build): the panel writes a workflow file —
      // reply with the stored document VERBATIM (no re-validation, no
      // rewriting): the file must round-trip byte-stable at the JSON-data
      // level (workflow-schema spec: "Workflows are portable files"). The
      // exported version is the requested one, else the active version,
      // else the newest — an unapproved draft stays portable.
      const record = await loadWorkflowRecord(raw.workflowId)
      const version = record === undefined ? undefined : resolveExportVersion(record, raw.version)
      const doc = record !== undefined && version !== undefined ? record.versions[version]?.doc : undefined
      if (record === undefined || version === undefined || doc === undefined) {
        return {
          type: 'export-workflow-result',
          ok: false,
          workflowId: raw.workflowId,
          error:
            raw.version !== undefined
              ? `Workflow ${raw.workflowId} has no version ${raw.version}.`
              : `Workflow ${raw.workflowId} has no versions to export.`,
        }
      }
      return { type: 'export-workflow-result', ok: true, workflowId: raw.workflowId, version, doc }
    }
    case 'schedule-version': {
      // The schedule store + alarm are the scheduler's (task 5.1); only an
      // APPROVED, ACTIVE version may be scheduled.
      const record = await loadWorkflowRecord(raw.workflowId)
      const approved = record?.approvals[raw.version] !== undefined
      const active = record?.activeVersion === raw.version
      if (!approved || !active) {
        return {
          type: 'operation-result',
          request: raw.type,
          ok: false,
          error: 'Only an approved, active version can be scheduled; approve it first.',
        }
      }
      await scheduler.scheduleWorkflow(raw.workflowId, raw.version)
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'unschedule-version': {
      await scheduler.unscheduleWorkflow(raw.workflowId, raw.version)
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'restore-version':
      return restoreWorkflowVersion(scheduler, raw)
    case 'pair-device':
      return pairDevice(raw, delivery)
    case 'sync-now':
      return syncNow(delivery)
    case 'get-delivery-status':
      return getDeliveryStatus()
    case 'restore-from-backup':
      return restoreFromBackup()
    case 'get-run-log': {
      // The away summary's item expansion (task 2.3): the run's step log
      // straight from run history — no backend involved (works unpaired).
      // A run appears once per recorded transition, so the LAST matching
      // record carries the freshest (terminal) log.
      const history = await loadRunHistory()
      const record = history.filter((candidate) => candidate.runId === raw.runId).at(-1)
      return {
        type: 'run-log',
        runId: raw.runId,
        found: record !== undefined,
        log: record?.state.log ?? [],
      }
    }
    case 'mark-away-summary-seen': {
      // Task 2.3: `seen` flips (the record stays for later re-reading) and
      // the badge mark is derived from `seen` — recompute so the toolbar dot
      // clears the moment the summary is opened.
      await markAwaySummarySeen()
      await host.recomputeBadge()
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    /* ---------------------------------------------------------------- */
    /* Recorder (tasks 2.1/2.6–2.10 + 4.x of add-recorder)              */
    /* STORE_THIN (add-store-thin-build): the flag-first guard folds to   */
    /* `if (true)` in the store build — the typed unavailable reply IS    */
    /* the case, and the session code below it is dead-code-eliminated.   */
    /* ---------------------------------------------------------------- */
    case 'recorder-start': {
      if (STORE_THIN || recorder === null) return { type: 'recorder-start-result', ok: false, error: RECORDER_UNAVAILABLE_ERROR }
      const result = await recorder.start({ workflowId: raw.workflowId, name: raw.name, origin: raw.origin })
      return result.ok
        ? { type: 'recorder-start-result', ok: true, recordingId: result.workflowId, workflowId: result.workflowId }
        : { type: 'recorder-start-result', ok: false, error: result.error }
    }
    case 'recorder-stop': {
      if (STORE_THIN || recorder === null) return { type: 'recorder-stop-result', ok: false, error: RECORDER_UNAVAILABLE_ERROR }
      const result = await recorder.stop()
      // An EMPTY recording still saves (valid per schema; the review screen
      // shows zero steps) — the reply carries the lineage id either way.
      return result.ok
        ? { type: 'recorder-stop-result', ok: true, workflowId: result.doc.workflowId }
        : { type: 'recorder-stop-result', ok: false, error: result.error }
    }
    case 'recorder-cancel': {
      if (STORE_THIN || recorder === null) return { type: 'operation-result', request: raw.type, ok: false, error: RECORDER_UNAVAILABLE_ERROR }
      const result = await recorder.cancel()
      return { type: 'operation-result', request: raw.type, ok: result.ok, ...(result.ok ? {} : { error: result.error }) }
    }
    case 'recorder-list':
      // No error field in the typed reply: the clean answer in a build
      // without the recorder is an empty list (nothing listable).
      if (STORE_THIN || recorder === null) return { type: 'recorder-list-result', recordings: [] }
      return { type: 'recorder-list-result', recordings: await recorder.listSummaries() }
    case 'recorder-get': {
      if (STORE_THIN || recorder === null) return { type: 'recorder-detail', found: false, recording: null }
      const recording = await loadRecording(raw.workflowId)
      return { type: 'recorder-detail', found: recording !== undefined, recording: recording ?? null }
    }
    case 'recorder-update-step': {
      if (STORE_THIN || recorder === null) return { type: 'operation-result', request: raw.type, ok: false, error: RECORDER_UNAVAILABLE_ERROR }
      const result = await recorder.updateStep(raw.workflowId, raw.stepId, raw.update)
      return { type: 'operation-result', request: raw.type, ok: result.ok, ...(result.ok ? {} : { error: result.error }) }
    }
    case 'recorder-request-screenshot': {
      // The masking runs in the offscreen document (task 2.9); the session's
      // `sendToOffscreen` dep ensures the document exists before the capture.
      if (STORE_THIN || recorder === null) return { type: 'operation-result', request: raw.type, ok: false, error: RECORDER_UNAVAILABLE_ERROR }
      const result = await recorder.requestScreenshot(raw.workflowId, raw.stepId)
      return { type: 'operation-result', request: raw.type, ok: result.ok, ...(result.ok ? {} : { error: result.error }) }
    }
    case 'recorder-create-draft': {
      // Draft creation (task 4.3): the pure builder turns the stored
      // recording into a validated draft document; importing it rides the
      // SAME store path as every other import, and the workflow store
      // changed → the account backup push must follow (task 9.13).
      // `recording` marks the route that created the record (decision 6 of
      // add-readiness-check: the origin is fixed by the FIRST version and
      // never changes afterwards). add-launch-metrics task 1.1 (design
      // decision 1): the version's provenance records the same route
      // write-once, next to `importedAt`.
      if (STORE_THIN || recorder === null) return { type: 'recorder-draft-result', ok: false, errors: [RECORDER_UNAVAILABLE_ERROR] }
      const recording = await loadRecording(raw.workflowId)
      if (recording === undefined) {
        return { type: 'recorder-draft-result', ok: false, errors: [`No recording exists for workflow "${raw.workflowId}".`] }
      }
      // The device-only mapping store is invisible to the stored recording —
      // the builder resolves captured values through it (its lookup receives
      // the workflow id and returns the whole placeholder record).
      const draft = await createDraftFromRecording(recording, async (workflowId) => {
        const entries = await loadMappingEntries(workflowId)
        const record: Record<string, { value: string; type: InputType }> = {}
        for (const [name, entry] of Object.entries(entries)) {
          if (entry !== undefined) record[name] = entry
        }
        return record
      })
      if (!draft.ok) {
        return { type: 'recorder-draft-result', ok: false, errors: draft.errors }
      }
      const record = await importWorkflow(draft.doc, { source: 'recording' })
      backupSync.onWorkflowsChanged()
      return { type: 'recorder-draft-result', ok: true, workflowId: record.id, version: draft.doc.version }
    }
    case 'recorder-replay': {
      // Replay wiring (task 4.1, design 8): an ordinary on-demand run of run
      // kind `replay` through the REAL queue and interpreter, values fed
      // from the device-only mapping store (design 6).
      //
      // The run's tab answers page-ready only through the dynamically
      // registered in-page pair (adapter/registerInpage.ts), which otherwise
      // registers from approve-version and the startup re-assert ONLY — a
      // recorded-but-never-approved origin would stay dark and the run would
      // die at `page-ready` after 30 s. So the replay registers the pair for
      // the recording's own domains FIRST, with the SAME helper and
      // per-scheme origin-pair convention the approve path uses
      // (`addApprovedInpageOrigins`; the accumulated set only ever grows, so
      // a refused replay leaves a harmless extra pair for a domain the user
      // recorded on anyway). Before the enqueue, not after accept: enqueue
      // may start the run in the same call, so a post-accept registration
      // would race the run tab's first navigation. Failure is logged and
      // non-fatal exactly like the approve path — the run then fails loudly
      // at its first page contact instead.
      if (STORE_THIN || recorder === null) return { type: 'recorder-replay-result', ok: false, error: RECORDER_UNAVAILABLE_ERROR }
      const recording = await loadRecording(raw.workflowId)
      if (recording !== undefined) {
        try {
          await addApprovedInpageOrigins(
            recording.domains.flatMap((domain) => [`http://*.${domain}/*`, `https://*.${domain}/*`]),
            { scripting: scriptingRegistrator },
          )
        } catch (error) {
          console.error('[bwa] in-page script registration failed', error)
        }
      }
      const result = await startReplayRun(raw.workflowId, {
        recordings: { load: (workflowId) => loadRecording(workflowId) },
        mappingEntries: (workflowId) => loadMappingEntries(workflowId),
        mappingLookup: async (name) => (await loadMappingEntries(raw.workflowId))[name]?.value,
        enqueue: (entry) => host.enqueue(entry),
        now: () => new Date(),
      })
      return result.ok
        ? { type: 'recorder-replay-result', ok: true, runId: result.runId }
        : { type: 'recorder-replay-result', ok: false, error: result.error }
    }
    case 'recorder-delete': {
      if (STORE_THIN || recorder === null) return { type: 'operation-result', request: raw.type, ok: false, error: RECORDER_UNAVAILABLE_ERROR }
      const result = await recorder.deleteRecording(raw.workflowId)
      return { type: 'operation-result', request: raw.type, ok: result.ok, ...(result.ok ? {} : { error: result.error }) }
    }
    /* ---------------------------------------------------------------- */
    /* Drafting (add-own-ai-drafting tasks 2.1–2.3 + 3.2/4.2)           */
    /* Module-level `draftingService` over the drafting stores.          */
    /* ---------------------------------------------------------------- */
    case 'drafting-get-state': {
      const keys = await loadDraftingKeys()
      const session = await draftingService.state(raw.workflowId)
      return {
        type: 'drafting-state',
        workflowId: raw.workflowId,
        session,
        keys: {
          anthropic: keys.anthropic === undefined ? null : { provider: 'anthropic', model: keys.anthropic.model, tested: isTestedModel('anthropic', keys.anthropic.model) },
          google: keys.google === undefined ? null : { provider: 'google', model: keys.google.model, tested: isTestedModel('google', keys.google.model) },
        },
        disclosureSeen: await draftingService.disclosureSeen(),
        // The route-A first-use disclosure marker (add-hosted-ai-drafting task 3.2).
        hostedDisclosureSeen: await draftingService.hostedDisclosureSeen(),
        // The day budget survives sessions — computed from the persisted
        // timestamps even without one (design decision 6).
        attemptsRemaining: await attemptsRemaining(raw.workflowId, session?.attemptsUsed ?? 0),
      }
    }
    case 'drafting-configure-key': {
      // The user gesture lives in the PANEL: the key-form click calls
      // browser.permissions.request directly (a background handler reached
      // via runtime.sendMessage cannot rely on the gesture, decision 8).
      // This handler only VERIFIES the grant — already-granted passes
      // without a prompt; a refused/unavailable grant reports honestly.
      try {
        await saveDraftingKey(raw.provider, { apiKey: raw.apiKey, model: raw.model })
      } catch (error) {
        return { type: 'drafting-key-result', ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      const alreadyGranted = await containsProviderOrigin(raw.provider)
      const originGranted = alreadyGranted ? true : await requestProviderOrigin(raw.provider)
      return { type: 'drafting-key-result', ok: true, originGranted, tested: isTestedModel(raw.provider, raw.model) }
    }
    case 'drafting-remove-key': {
      // One action removes the key AND releases the origin (design decision 5).
      try {
        await removeDraftingKey(raw.provider)
        await releaseProviderOrigin(raw.provider)
      } catch (error) {
        return { type: 'operation-result', request: raw.type, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'drafting-ack-disclosure': {
      await draftingService.markDisclosureSeen()
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'drafting-ack-hosted-disclosure': {
      await draftingService.markHostedDisclosureSeen()
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'drafting-start': {
      // The masked recording text (design decision 7): the STORED recording
      // document, serialized as-is — its placeholders stay placeholders and
      // the device-only mapping store is NEVER read here (the recorder draft
      // path reads mappings only to INLINE values, which drafting must not).
      const recording = await loadRecording(raw.workflowId)
      if (recording === undefined) {
        return {
          type: 'drafting-start-result',
          ok: false,
          workflowId: raw.workflowId,
          outcome: 'no_recording',
          status: null,
          error: `No recording exists for workflow "${raw.workflowId}".`,
        }
      }
      const result = await draftingService.start({
        workflowId: raw.workflowId,
        provider: raw.provider,
        request: {
          maskedRecording: JSON.stringify(recording),
          notes: raw.notes,
          markedInputs: raw.markedInputs,
          standingAnswers: raw.standingAnswers,
        },
      })
      return draftingFlowReply('drafting-start-result', raw.workflowId, result)
    }
    case 'drafting-copy-text': {
      // The EXACT pending user-turn text — what leaves the device, with
      // nothing added on paste (decision 7).
      const text = await draftingService.copyText(raw.workflowId)
      return { type: 'drafting-copy-text', ok: true, text }
    }
    case 'drafting-submit-answer': {
      const result = await draftingService.submitAnswer(raw.workflowId, raw.text)
      return draftingFlowReply('drafting-submit-result', raw.workflowId, result)
    }
    case 'drafting-cancel': {
      // The session is dropped; the rolling-day attempt budget stays.
      await draftingService.cancel(raw.workflowId)
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    /* ---------------------------------------------------------------- */
    /* Chat connector (add-chat-connector tasks 4.1 + contract 4).       */
    /* Route C: build the route-D payload, upload the previewed text,    */
    /* and delete the shared recording when the workflow dies.           */
    /* ---------------------------------------------------------------- */
    case 'connector-prepare-share': {
      // THE SAME BUILDER AS ROUTE D (add-chat-connector design decision 4):
      // the STORED recording document serialized as-is, then
      // `startSession` — byte-for-byte what a route-D session's first user
      // turn is (the drafting-start handler above is the reference). The
      // mapping store is never read here for the same reason as route D:
      // placeholders stay placeholders (decision 7 of add-own-ai-drafting).
      // No session is created and no attempt is consumed — the model work
      // happens in the user's chat app, not through the device's budgets.
      const recording = await loadRecording(raw.workflowId)
      if (recording === undefined) {
        return { type: 'connector-share-text', ok: false, error: `No recording exists for workflow "${raw.workflowId}".` }
      }
      const text = startSession({
        maskedRecording: JSON.stringify(recording),
        notes: raw.notes,
        markedInputs: raw.markedInputs,
        standingAnswers: raw.standingAnswers,
      }).content
      return { type: 'connector-share-text', ok: true, text }
    }
    case 'connector-share-recording': {
      // Paired only (the picker hides the route unpaired; the handler
      // refuses as the backstop): the recording passes through our server
      // under the user's account, so there is nothing to share it FROM
      // without a pairing. The text is uploaded VERBATIM — never rebuilt —
      // so the stored recording is byte-identical to the previewed text
      // (the privacy spec's scenario). Sharing again for the same workflow
      // is allowed and idempotent from the user's view (the server
      // replaces; the ref map overwrites).
      const settings = await loadSettings()
      if (!isPairedSettings(settings)) {
        return { type: 'connector-share-result', ok: false, error: 'Pair this device first — sharing a recording needs your account.' }
      }
      const client = createBackendClient({
        backendUrl: settings.backendUrl ?? DEFAULT_BACKEND_URL,
        token: async () => settings.deviceToken ?? null,
      })
      try {
        const shared = await client.shareRecording({ workflowClientId: raw.workflowId, name: raw.name, text: raw.text })
        // Contract 4's lookup record: the workflow deletion path needs the
        // recordingId to tell the server. Best-effort — a failed store
        // write must not undo the (server-side) share.
        try {
          await rememberConnectorRecording(raw.workflowId, {
            recordingId: shared.recordingId,
            workflowName: raw.name,
            sharedAt: new Date().toISOString(),
          })
        } catch (error) {
          console.error('[bwa] connector recording ref store failed', error)
        }
        return { type: 'connector-share-result', ok: true, recordingId: shared.recordingId }
      } catch (error) {
        return { type: 'connector-share-result', ok: false, error: backendErrorText(error) }
      }
    }
    case 'connector-delete-recording': {
      // Contract 4: the user deleted a workflow that had a shared recording
      // — tell the server to delete it too. The ref is forgotten FIRST (a
      // failed call must not leave a stale ref that re-fires later); the
      // DELETE itself is best-effort and logged: the workflow deletion
      // already happened, and the server's own 30-day sweep is the
      // backstop.
      const ref = await forgetConnectorRecording(raw.workflowId)
      if (ref !== null) {
        const settings = await loadSettings()
        if (isPairedSettings(settings)) {
          const client = createBackendClient({
            backendUrl: settings.backendUrl ?? DEFAULT_BACKEND_URL,
            token: async () => settings.deviceToken ?? null,
          })
          try {
            await client.deleteSharedRecording(ref.recordingId)
          } catch (error) {
            console.error(`[bwa] the shared recording of workflow "${raw.workflowId}" could not be deleted`, error)
          }
        }
      }
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    /* ---------------------------------------------------------------- */
    /* Repair (add-repair-flow tasks 3.1–3.4). Module-level guard over   */
    /* the defineBackground-constructed `repair` service — the same      */
    /* STORE_THIN fold discipline as the recorder routes above.          */
    /* ---------------------------------------------------------------- */
    case 'repair-get-state': {
      // The offer + the session in ONE shape: the waiting run's failure
      // (header), the workflow's name, and the session projection (null
      // before repair-start) — the panel renders the offer without other
      // round-trips (the doc diff is computed panel-side via
      // buildApprovalDiff from the proposal's baselineVersion + doc).
      if (STORE_THIN || repair === null) {
        return { type: 'repair-state', runId: raw.runId, found: false, session: null, error: REPAIR_UNAVAILABLE_ERROR }
      }
      const waiting = await loadWaitingRuns()
      const run = waiting.find((candidate) => candidate.runId === raw.runId)
      const record =
        run !== undefined && run.failure?.pageChanged !== undefined ? await loadWorkflowRecord(run.workflowId) : undefined
      return {
        type: 'repair-state',
        runId: raw.runId,
        found: run !== undefined,
        ...(run !== undefined
          ? {
              workflowId: run.workflowId,
              ...(record !== undefined ? { workflowName: record.name } : {}),
              ...(run.failure?.pageChanged !== undefined
                ? {
                    failure: {
                      kind: run.failure.pageChanged,
                      stepId: run.waiting?.stepId ?? run.failure.stepId ?? '',
                      message: run.failure.message,
                    },
                  }
                : {}),
            }
          : {}),
        session: await repair.state(raw.runId),
      }
    }
    case 'repair-start': {
      if (STORE_THIN || repair === null) return repairFlowReply('repair-start-result', raw.runId, { outcome: { kind: 'bad_request', message: REPAIR_UNAVAILABLE_ERROR }, status: null })
      return repairFlowReply('repair-start-result', raw.runId, await repair.startRepair({ runId: raw.runId, provider: raw.provider, ...(raw.notes !== undefined ? { notes: raw.notes } : {}) }))
    }
    case 'repair-submit-answer': {
      if (STORE_THIN || repair === null) return repairFlowReply('repair-submit-result', raw.runId, { outcome: { kind: 'no_session' }, status: null })
      return repairFlowReply('repair-submit-result', raw.runId, await repair.submitAnswer(raw.runId, raw.text))
    }
    case 'repair-copy-text': {
      // The EXACT pending user-turn text — what leaves the device.
      if (STORE_THIN || repair === null) return { type: 'repair-copy-text', ok: false, error: REPAIR_UNAVAILABLE_ERROR }
      return { type: 'repair-copy-text', ok: true, text: await repair.copyText(raw.runId) }
    }
    case 'repair-cancel': {
      if (STORE_THIN || repair === null) return { type: 'operation-result', request: raw.type, ok: false, error: REPAIR_UNAVAILABLE_ERROR }
      await repair.cancel(raw.runId)
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'repair-apply': {
      if (STORE_THIN || repair === null) return { type: 'repair-apply-result', ok: false, runId: raw.runId, error: REPAIR_UNAVAILABLE_ERROR }
      const outcome: RepairApplyResult = await repair.applyProposal(raw.runId)
      return outcome.ok
        ? { type: 'repair-apply-result', ok: true, runId: raw.runId, version: outcome.version, restartedRunId: outcome.restartedRunId }
        : { type: 'repair-apply-result', ok: false, runId: raw.runId, error: outcome.error }
    }
    case 'repair-handover-start': {
      if (STORE_THIN || repair === null) {
        return { type: 'repair-handover-result', ok: false, runId: raw.runId, outcome: 'error', error: REPAIR_UNAVAILABLE_ERROR }
      }
      const outcome: RepairHandoverOutcome = await repair.startHandover(raw.runId)
      return repairHandoverReply(raw.runId, outcome)
    }
    case 'repair-handover-cancel': {
      if (STORE_THIN || repair === null) return { type: 'operation-result', request: raw.type, ok: false, error: REPAIR_UNAVAILABLE_ERROR }
      await repair.cancelHandover(raw.runId)
      return { type: 'operation-result', request: raw.type, ok: true }
    }
    case 'repair-stop': {
      // Give up WITHOUT a repair: the run ends stopped-by-user (the host's
      // user-stop path — the expiry path minus the expiry semantics), the
      // repair session + context + snapshot are consumed (the host stops
      // the snapshot + context; the service drops the session and any armed
      // hand-over capture). A page-changed schedule pause STAYS as-is: the
      // user resumes it from the workflow row or repairs later.
      if (STORE_THIN || repair === null) return { type: 'operation-result', request: raw.type, ok: false, error: REPAIR_UNAVAILABLE_ERROR }
      const stopped = await host.stopRun(raw.runId)
      await repair.cancel(raw.runId)
      await host.recomputeBadge()
      return {
        type: 'operation-result',
        request: raw.type,
        ok: stopped,
        ...(stopped ? {} : { error: 'This run is not waiting anymore — nothing to stop.' }),
      }
    }
    /* ---------------------------------------------------------------- */
    /* Ratings, flags, test cases and the version gate                   */
    /* (add-ratings-and-autonomy tasks 3.1/4.1/5.4)                      */
    /* ---------------------------------------------------------------- */
    case 'rate-run': {
      // The rating sheet's answer (task 3.1): `saveRating` feeds the level
      // engine (needs-fix/wrong demote one rung, good converts a pending
      // clean run at once). The version is the run's own — best-effort from
      // the workflow store, the same rule the capture path applies
      // (RunState does not carry it). For a needs-fix/wrong verdict the run
      // is ALSO captured as a test case (task 3.2: the failed-run capture
      // at the reporting choke point covers terminal failures; the RATED
      // capture happens HERE), with mustNotSucceed when the user's wrong
      // verdict carries a note — the simplified "it should have stopped"
      // rule (documented deviation: any note counts, the sheet has no
      // dedicated checkbox).
      const record = await loadWorkflowRecord(raw.workflowId)
      if (record === undefined) {
        return { type: 'rate-run-result', ok: false, error: `Workflow ${raw.workflowId} is unknown on this device.` }
      }
      const version = record.activeVersion ?? newestVersionOf(record) ?? 0
      await saveRating({
        runId: raw.runId,
        workflowId: raw.workflowId,
        version,
        verdict: raw.verdict,
        ...(raw.note !== undefined ? { note: raw.note } : {}),
        at: new Date().toISOString(),
      })
      if (raw.verdict !== 'good') {
        // The run's state from history is the capture's outcome facts; a run
        // the capped history no longer knows still gets its rating (the
        // verdict is load-bearing) but no case — no facts to capture from.
        const history = await loadRunHistory()
        const run = history.filter((candidate) => candidate.runId === raw.runId && candidate.workflowId === raw.workflowId).at(-1)
        if (run !== undefined) {
          try {
            await captureTestCasesFromRun(run.state, {
              origin: raw.verdict,
              problem:
                raw.note !== undefined && raw.note.trim() !== ''
                  ? raw.note
                  : `Run ${raw.runId} rated ${raw.verdict} by the user`,
              now: new Date(),
              version,
              // "It should have stopped" — kept SIMPLE: a wrong verdict with
              // any explicit note flips the case to mustNotSucceed.
              ...(raw.verdict === 'wrong' && raw.note !== undefined && raw.note.trim() !== '' ? { mustNotSucceed: true } : {}),
            })
          } catch (error) {
            // The capture must never lose the user's rating (the rating is
            // already stored): log and go on, the reporting path's pattern.
            console.error('[bwa] rated-run test-case capture failed', error)
          }
        }
      }
      // Backed-up state changed (the ratings ride the backup, and a
      // needs-fix/wrong verdict also moved the LEVEL) — the push follows.
      backupSync.onWorkflowsChanged()
      return { type: 'rate-run-result', ok: true }
    }
    case 'flag-run': {
      // The flag action on a run row (task 3.1 / design decision 7): the
      // DEVICE flag demotes one rung through `setRunFlag` (never promotes)
      // and records the `flag-demote` event. Flags themselves are not
      // backed up, but the LEVEL the demotion changed IS — the push follows.
      const record = await loadWorkflowRecord(raw.workflowId)
      if (record === undefined) {
        return { type: 'flag-run-result', ok: false, error: `Workflow ${raw.workflowId} is unknown on this device.` }
      }
      await setRunFlag(raw.runId, {
        workflowId: raw.workflowId,
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        source: 'device',
      })
      backupSync.onWorkflowsChanged()
      return { type: 'flag-run-result', ok: true }
    }
    case 'retire-test-case': {
      // The explicit retirement (task 4.1): flips the case inactive with
      // the recorded reason; approval is possible again when the remaining
      // cases pass. Cases ride the backup — the push follows. `ok: false`
      // names a stale click (no such ACTIVE case), never an error surface.
      const retired = await retireTestCase(raw.workflowId, raw.caseId, raw.reason)
      if (retired === undefined) {
        return { type: 'retire-test-case-result', ok: false, error: 'No such active test case — it may already be retired.' }
      }
      backupSync.onWorkflowsChanged()
      return { type: 'retire-test-case-result', ok: true }
    }
    case 'run-version-gate': {
      // Start the gate (task 4.1): one read-only replay per ACTIVE case,
      // enqueued through the host's queue so the one-run-at-a-time rule
      // holds. Results land in the per-(version, case) cache; the panel
      // polls `get-version-gate`.
      const result = await startVersionGate(raw.workflowId, raw.version, {
        now: () => new Date(),
        enqueue: (entry) => host.enqueue(entry),
      })
      return { type: 'version-gate-started', workflowId: raw.workflowId, version: raw.version, started: result.started, skipped: result.skipped }
    }
    case 'get-version-gate': {
      // The gate's current status (task 4.1): one entry per active case and
      // whether approval may proceed. A thrown StoreError (unknown
      // workflow/version) rides the typed error field like everywhere else.
      try {
        const status = await readVersionGate(raw.workflowId, raw.version)
        return { type: 'version-gate', workflowId: raw.workflowId, version: raw.version, cases: status.cases, canApprove: status.canApprove }
      } catch (error) {
        return { type: 'version-gate', workflowId: raw.workflowId, version: raw.version, cases: [], canApprove: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    case 'get-autonomy-history': {
      // The version-history view's "Autonomy & ratings" data (task 6.1),
      // assembled from the wave-1 stores — read-only, nothing here writes.
      // `cases` carries RETIRED records too (a retirement with its reason
      // is part of the history); `caseResults` is filtered to exactly
      // those cases' cached replay verdicts. The approvals' change log
      // (import/approve/restore lines) already lives in the workflow
      // record the history screen reads directly.
      const [events, ratings, cases, caseResults] = await Promise.all([
        loadAutonomyEvents(),
        loadRatingsFor(raw.workflowId),
        loadTestCasesFor(raw.workflowId),
        loadCaseReplayResults(),
      ])
      const caseIds = new Set(cases.map((record) => record.id))
      return {
        type: 'autonomy-history',
        workflowId: raw.workflowId,
        events: events[raw.workflowId] ?? [],
        ratings,
        cases,
        caseResults: Object.values(caseResults).filter((result) => caseIds.has(result.caseId)),
      }
    }
    /* ---------------------------------------------------------------- */
    /* Guided builder (add-guided-builder tasks 3.1–3.6). One shared     */
    /* reply shape; the STORE_THIN fold mirrors the recorder's.          */
    /* ---------------------------------------------------------------- */
    case 'builder-get-usage': {
      // The panel's debug totals (task 6.1), read-only like
      // get-autonomy-history — its OWN reply shape, not BuilderResultReply,
      // and no STORE_THIN fold: the store is plain device data (empty, and
      // honestly so, when the builder graph is folded out). `sessionId`
      // filters the rows to one session; totals sum exactly the rows in the
      // reply, so an unfiltered reply's totals are all-time.
      const all = await loadBuilderUsage()
      const rows = raw.sessionId === undefined ? all : all.filter((row) => row.sessionId === raw.sessionId)
      return {
        type: 'builder-usage',
        ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
        rows,
        totals: builderUsageTotals(rows),
      }
    }
    case 'builder-get-state': {
      if (STORE_THIN || builder === null) return { type: 'builder-result', request: raw.type, ok: false, error: BUILDER_UNAVAILABLE_ERROR, session: null }
      const state = await builder.state()
      return { type: 'builder-result', request: raw.type, ok: true, session: state, ...builderCapFieldsOf(state) }
    }
    case 'builder-start': {
      if (STORE_THIN || builder === null) return { type: 'builder-result', request: raw.type, ok: false, error: BUILDER_UNAVAILABLE_ERROR, session: null }
      // goal optional: workflowId + editRequest present (goal omitted) opens
      // the guided EDIT session (design decision 8); the old build shape
      // passes through unchanged.
      const result = await builder.start({
        ...(raw.goal !== undefined ? { goal: raw.goal } : {}),
        name: raw.name,
        provider: raw.provider,
        ...(raw.standingAnswers !== undefined ? { standingAnswers: raw.standingAnswers } : {}),
        ...(raw.workflowId !== undefined ? { workflowId: raw.workflowId } : {}),
        ...(raw.editRequest !== undefined ? { editRequest: raw.editRequest } : {}),
        ...(raw.tabId !== undefined ? { tabId: raw.tabId } : {}),
      })
      // A session started for a tab the user has since left (to connect an account) is brought back to it.
      if (result.ok && raw.tabId !== undefined) void browser.tabs.update(raw.tabId, { active: true }).catch(() => {})
      const state = await builder.state()
      return {
        type: 'builder-result',
        request: raw.type,
        ok: result.ok,
        ...(!result.ok ? { error: result.error } : {}),
        session: state,
        ...(result.ok ? { workflowId: result.workflowId } : {}),
        ...builderCapFieldsOf(state),
        ...(!result.ok && result.errorKind !== undefined ? { errorKind: result.errorKind } : {}),
      }
    }
    case 'builder-cancel': {
      if (STORE_THIN || builder === null) return { type: 'builder-result', request: raw.type, ok: false, error: BUILDER_UNAVAILABLE_ERROR, session: null }
      const result = await builder.cancel()
      const state = await builder.state()
      return {
        type: 'builder-result',
        request: raw.type,
        ok: result.ok,
        ...(!result.ok ? { error: result.error } : {}),
        session: state,
        ...builderCapFieldsOf(state),
      }
    }
    case 'builder-approve-step':
    case 'builder-confirm-step':
    case 'builder-cancel-step':
    case 'builder-led':
    case 'builder-stop':
    case 'builder-change-step':
    case 'builder-change-answer':
    case 'builder-edit-step':
    case 'builder-finish':
    case 'builder-end-repeat':
    case 'builder-answer-effect':
    case 'builder-answer-questions':
    case 'builder-pick-start':
    case 'builder-use-tab':
    case 'builder-pick-stop':
    case 'builder-pick-resize':
    case 'builder-pick-group':
    case 'builder-pick-caption':
    case 'builder-pick-choice':
    case 'builder-set-value':
    case 'builder-edit-condition':
    case 'builder-condition-choice':
    case 'builder-end-path':
    case 'builder-open-tab':
    case 'builder-go-to-tab':
    case 'builder-find-path-item':
    case 'builder-remove-step':
    case 'builder-try-repeat':
    case 'builder-repeat-pause':
    case 'builder-add-row':
    case 'builder-saving':
    case 'builder-grant-screenshot':
    case 'builder-retry-turn':
    case 'builder-retry-replay':
    case 'builder-fix-replay':
    case 'builder-standing-answers':
    case 'builder-send-request':
    case 'builder-reject-step': {
      if (STORE_THIN || builder === null) return { type: 'builder-result', request: raw.type, ok: false, error: BUILDER_UNAVAILABLE_ERROR, session: null }
      // One dispatch over the message's payload (the discriminated union
      // narrows per case; the shared reply shape keeps the router flat).
      const outcome = await dispatchBuilderDecision(builder, raw)
      return {
        type: 'builder-result',
        request: raw.type,
        ok: outcome.ok,
        ...(!outcome.ok ? { error: outcome.error } : {}),
        session: outcome.session,
        ...builderCapFieldsOf(outcome.session),
      }
    }
    /* ---------------------------------------------------------------- */
    /* Workflow rename (task 4.3) + the key test button (task 4.4):      */
    /* direct controls — no AI session involved.                         */
    /* ---------------------------------------------------------------- */
    case 'workflow-rename': {
      // The DIRECT name control: the store validates (non-empty, trimmed,
      // ≤ WORKFLOW_NAME_MAX_LENGTH) and mutates only the record's display
      // name. The workflow store changed → the backup push follows (task
      // 9.13's rule; the name rides the account backup).
      const result = await renameWorkflow(raw.workflowId, raw.name)
      if (result.ok) backupSync.onWorkflowsChanged()
      return { type: 'operation-result', request: raw.type, ok: result.ok, ...(!result.ok ? { error: result.error } : {}) }
    }
    case 'drafting-test-key': {
      // Task 4.4's test button: the STORED key (never one from the wire),
      // one MINIMAL live call through the provider's probe (15 s deadline),
      // the key never in the reply or any log (it rides a header only).
      const result = await testDraftingKey(raw.provider, raw.model, { loadKey: getDraftingKey })
      return {
        type: 'drafting-test-key-result',
        ok: result.ok,
        ...(result.ok ? { model: result.model } : { error: result.error }),
      }
    }
  }
  // The switch covers every PanelToBackground member (raw is `never` here);
  // the tail keeps the promise from resolving undefined.
  throw new Error('unreachable: unhandled panel request')
}

/**
 * Routes the builder decision messages' payloads to the service (the panel
 * traffic's discriminated union — each member's payload matches exactly one
 * service call).
 */
function dispatchBuilderDecision(
  builder: BuilderSession,
  raw: Extract<PanelToBackground, { type: `builder-${string}` }>,
): Promise<{ ok: boolean; error?: string; session: BuilderSessionStatus | null }> {
  switch (raw.type) {
    case 'builder-send-request':
      return builder.sendRequest()
    case 'builder-approve-step':
      return builder.approveStep(raw.site, raw.each, raw.texts)
    case 'builder-confirm-step':
      return builder.confirmStep(raw.keepAnyway === true, raw.each, raw.valueName)
    case 'builder-cancel-step':
      return builder.cancelStep()
    case 'builder-led':
      return builder.ledAction(raw.action, raw.words)
    case 'builder-stop':
      return builder.stop()
    case 'builder-change-step':
      return builder.changeStep(raw.stepId)
    case 'builder-change-answer':
      return builder.answerChange(raw.answer)
    case 'builder-edit-step': {
      const { type: _type, stepId, ...change } = raw
      void _type
      return builder.editStep(stepId, change)
    }
    case 'builder-finish':
      return builder.finish(raw.anyway === true)
    case 'builder-end-repeat':
      return builder.endRepeat()
    case 'builder-answer-effect':
      return builder.answerEffect(raw.answer)
    case 'builder-answer-questions':
      return builder.answerQuestions(raw.answers)
    case 'builder-pick-start':
      return builder.pickStart(raw.inSessionTab === true, raw.whenMoved)
    case 'builder-use-tab':
      return builder.useTab(raw.site)
    case 'builder-pick-stop':
      return builder.pickStop()
    case 'builder-pick-resize':
      return builder.pickResize(raw.direction)
    case 'builder-pick-group':
      return builder.pickGroup(raw.mode)
    case 'builder-pick-caption':
      return builder.pickCaption(raw.caption)
    case 'builder-pick-choice':
      return builder.pickChoice(raw.instruction)
    case 'builder-set-value':
      return builder.setValue(raw.value)
    case 'builder-edit-condition':
      return builder.editCondition({ ...(raw.text !== undefined ? { text: raw.text } : {}), ...(raw.is !== undefined ? { is: raw.is } : {}), ...(raw.as !== undefined ? { as: raw.as } : {}), ...(raw.decimal !== undefined ? { decimal: raw.decimal } : {}) })
    case 'builder-condition-choice':
      return builder.setConditionChoice({ ...(raw.join !== undefined ? { join: raw.join } : {}), ...(raw.otherwise !== undefined ? { otherwise: raw.otherwise } : {}) })
    case 'builder-end-path':
      return builder.endPath()
    case 'builder-open-tab':
      return builder.openTab({ name: raw.name, ...(raw.url !== undefined ? { url: raw.url } : {}), ...(raw.site !== undefined ? { site: raw.site } : {}) })
    case 'builder-go-to-tab':
      return builder.goToTab(raw.name)
    case 'builder-find-path-item':
      return builder.findPathItem()
    case 'builder-remove-step':
      return builder.removeStep(raw.stepId, raw.answer)
    case 'builder-try-repeat':
      return builder.tryRepeat(raw.repeatId)
    case 'builder-repeat-pause':
      return builder.setRepeatPause(raw.repeatId, raw.which, raw.pause as Pause | null)
    case 'builder-add-row':
      return builder.addRow(raw.file, raw.address, raw.to)
    case 'builder-saving':
      return raw.do === 'set' ? builder.setSaving(raw.patch) : raw.do === 'open' ? builder.openSaving() : raw.do === 'close' ? builder.closeSaving() : builder.confirmSaving()
    case 'builder-grant-screenshot':
      return builder.grantScreenshot(raw.granted)
    case 'builder-standing-answers':
      return builder.setStandingAnswers(raw.nothingFound, raw.several)
    case 'builder-reject-step':
      return builder.rejectStep(raw.words)
    case 'builder-retry-turn':
      return builder.retryTurn()
    case 'builder-retry-replay':
      return builder.retryReplay()
    case 'builder-fix-replay':
      return builder.fixReplay()
    default:
      return Promise.resolve({ ok: false, error: 'Unknown builder request.', session: null })
  }
}

function handleRuntimeMessage(host: Host, scheduler: Scheduler, delivery: Delivery, recorder: RecorderSession | null, repair: RepairService | null, builder: BuilderSession | null) {
  return (raw: unknown, sender: unknown, sendResponse: (reply: BackgroundToPanel) => void): boolean => {
    if (isPanelToBackground(raw)) {
      void routePanelMessage(host, scheduler, delivery, recorder, repair, builder, raw).then(sendResponse, (error: unknown) => {
        const failure: OperationResult = { type: 'operation-result', request: raw.type, ok: false, error: error instanceof Error ? error.message : String(error) }
        sendResponse(failure)
      })
      return true // async reply: keep the message channel open
    }
    // Recorder capture frames (tasks 2.2/2.5/2.10 of add-recorder): the
    // capture script posts fire-and-forget, so no reply channel is opened.
    // Panel traffic was handled above; the adapter's own listener filters by
    // type and stays untouched — this one only claims the three recorder
    // frame types. STORE_THIN (add-store-thin-build): the store build ships
    // no capture scripts, so the flag-first conjunct folds the whole branch
    // (and the recorder/messages import) away; a stale frame is then foreign
    // traffic — ignored, no reply, no throw. add-repair-flow (task 3.3):
    // while a HAND-OVER capture is armed, the repair service consumes the
    // frame first (exactly one action), and the recorder session never sees it.
    if (!STORE_THIN && isRecorderFrameMessage(raw)) {
      if (repair !== null && repair.handleRecorderFrame(raw, sender as { tab?: { id?: number } | null })) return false
      if (recorder !== null) {
        void recorder
          .handleFrameMessage(raw, sender as { tab?: { id?: number } | null })
          .catch(logHookFailure('recorderFrame'))
      }
      return false
    }
    // The builder frame's spontaneous pick report (add-guided-builder):
    // fire-and-forget; the session records the picked element and the panel
    // renders the choice from the pushed builder-event.
    if (!STORE_THIN && raw !== null && isBuilderContentMessage(raw) && raw.type === 'builder-picked') {
      if (builder !== null) {
        void builder
          .handlePickedReport(raw.entry, raw.sessionId, raw.group)
          .catch(logHookFailure('builderPicked'))
      }
      return false
    }
    // The pointing went on: a click added an element to the group or took one out.
    if (!STORE_THIN && raw !== null && isBuilderContentMessage(raw) && raw.type === 'builder-group') {
      if (builder !== null) {
        void builder.handleGroupReport(raw).catch(logHookFailure('builderGroup'))
      }
      return false
    }
    // Esc while pointing: the session pauses, as with the panel's button.
    if (!STORE_THIN && raw !== null && isBuilderContentMessage(raw) && raw.type === 'builder-pick-cancelled') {
      if (builder !== null) void builder.handlePickCancelled(raw.sessionId).catch(logHookFailure('builderPickCancelled'))
      return false
    }
    // A new page in some tab: a session that waits there arms pointing in it.
    if (!STORE_THIN && raw !== null && isBuilderContentMessage(raw) && raw.type === 'builder-frame-ready') {
      const from = sender as { tab?: { id?: number } | null; frameId?: number }
      if (builder !== null && from.tab?.id !== undefined && from.frameId === 0) {
        void builder.handleFrameReady(from.tab.id).catch(logHookFailure('builderFrameReady'))
      }
      return false
    }
    return false // foreign traffic: ignore, no reply
  }
}

/** The fake Google server the e2e build stands in, when a spec installed one. Always undefined in other builds. */
function testGoogle(): GoogleDeps | undefined {
  if (typeof E2E_AUTO_GRANT === 'undefined' || !E2E_AUTO_GRANT) return undefined
  return (globalThis as { __bwa_test_google?: GoogleDeps }).__bwa_test_google
}

function handleExternalMessage(
  host: Host,
  google?: (message: unknown, senderUrl: string | undefined) => Promise<{ ok: boolean; error?: string }>,
  connect?: (message: { nonce?: unknown; code?: unknown }, senderUrl: string | undefined) => Promise<{ ok: boolean; error?: string }>,
) {
  return (raw: unknown, sender: unknown, sendResponse: (reply: BackgroundToExternal) => void): boolean => {
    if (!isExternalToBackground(raw)) return false
    if (raw.type === 'bring-window-forward') {
      // Focus the automation window (decision 10). `site` refinement is the
      // sign-in flow's business (task group 6).
      void host
        .raiseWindow()
        .then((ok) => sendResponse({ type: 'bring-window-forward-result', ok, ...(ok ? {} : { error: 'No automation window exists yet.' }) }))
        .catch((error: unknown) => {
          sendResponse({ type: 'bring-window-forward-result', ok: false, error: error instanceof Error ? error.message : String(error) })
        })
      return true
    }
    if (raw.type === 'connect-device') {
      if (connect === undefined) return false
      const senderUrl = typeof (sender as { url?: unknown } | undefined)?.url === 'string' ? (sender as { url: string }).url : undefined
      void connect(raw, senderUrl).then(
        (result) => sendResponse({ type: 'connect-device-result', ok: result.ok, ...(result.error !== undefined ? { error: result.error } : {}) }),
        () => sendResponse({ type: 'connect-device-result', ok: false, error: 'Connecting did not work. Try again from the panel.' }),
      )
      return true
    }
    if (raw.type === 'google-file-chosen') {
      if (google === undefined) return false
      const senderUrl = typeof (sender as { url?: unknown } | undefined)?.url === 'string' ? (sender as { url: string }).url : undefined
      void google(raw, senderUrl).then(
        (result) => sendResponse({ type: 'google-file-chosen-result', ok: result.ok, ...(result.error !== undefined ? { error: result.error } : {}) }),
        () => sendResponse({ type: 'google-file-chosen-result', ok: false, error: 'The file could not be taken.' }),
      )
      return true
    }
    return false
  }
}

function logHookFailure(hook: string): (error: unknown) => void {
  return (error: unknown) => {
    // Loud on purpose: a failed recovery must never fail silently (design.md).
    console.error(`[bwa] ${hook} failed`, error)
  }
}

export default defineBackground(() => {
  // Registered first, synchronously: a click's late new tab is looked up here.
  browser.tabs.onCreated.addListener((created) => createdTabs.record(created))
  // The icon opens the panel here, not by Chrome, so that the click gives access to the page in front (decision 058).
  // Set to false on every start: Chrome remembers the `true` of older versions.
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(logHookFailure('sidePanelBehavior'))
  browser.action.onClicked.addListener((tab) => {
    void handleIconClick(tab, Date.now(), {
      openPanel: (windowId) => browser.sidePanel.open({ windowId }),
      tellPanels: (message) => browser.runtime.sendMessage(message),
    }).catch(logHookFailure('iconClick'))
  })
  // Watchdog arms drive the chrome adapter's step pump (see chromeAdapter.ts).
  const observedAlarms = createObservedAlarms(alarms)

  // Narrow local shim over the chrome the ensure module declares (used by
  // the download hooks' saver and the OFFSCREEN_HOST bootstrap below).
  const saverChrome = {
    runtime: {
      getURL: (path: string) => browser.runtime.getURL(path as Parameters<typeof browser.runtime.getURL>[0]),
      getContexts: (filter: { contextTypes: string[] }) => browser.runtime.getContexts(filter as Parameters<typeof browser.runtime.getContexts>[0]),
    },
    offscreen: {
      createDocument: (parameters: { reasons: string[]; url: string; justification: string }) =>
        browser.offscreen.createDocument(parameters as Parameters<typeof browser.offscreen.createDocument>[0]),
    },
  }

  // ADAPTER SWAP POINT (task 4.7): the real chrome-backed adapter replaces
  // createNullAdapter() — which remains only in host/nullAdapter.ts for tests.
  const pageAdapter = createChromePageAdapter({
    tabs: tabsMessaging,
    runtime: browser.runtime,
    alarms: observedAlarms,
    automation: {
      openTab: (url, runId, name) => host.automation.openTab(url, runId, name),
      activateTab: (runId, name) => host.automation.activateTab(runId, name),
      forgetRun: (runId) => host.automation.forgetRun(runId),
      ensureAutomationWindow: () => host.automation.ensureAutomationWindow(),
      raiseWindow: () => host.raiseWindow(),
      registerTab: registerRunTab,
    },
    onStepCompleted: () => host.advanceActive({ type: 'step-completed' }),
    readActiveRun: readActiveRunSnapshot,
    readRunCorrelation: readRunCorrelation,
    // Task 6.4: content-script page loads of WAITING sign-in runs drive the
    // observation → resolve → resume chain.
    onPageReady: (tabId, url) => {
      void host.handlePageReady(tabId, url).catch(logHookFailure('onPageReady'))
    },
    now: () => new Date(),
  })

  // DOWNLOAD HOOKS (tasks 7.1–7.5, design decision 11): constructed over the
  // chrome.downloads slice (undefined without the optional permission — the
  // port then exposes `downloads: null` and download steps refuse with
  // DOWNLOADS_UNAVAILABLE) and attached to the adapter's single slot. The
  // blob-capture forward rides the runtime.onMessage listener the hooks
  // subscribe/unsubscribe per arm.
  // The permission is optional and may be granted while this worker runs
  // (finishing a guided build asks for it right before the test run), so
  // the hooks attach at startup or on the grant, whichever comes first.
  let downloadsAttached = false
  const attachDownloadsWhenAllowed = (): void => {
    const downloadsSlice = downloadsApi()
    if (downloadsAttached || downloadsSlice === null) return
    downloadsAttached = true
    pageAdapter.attachDownloads(
      createChromeDownloadHooks({
        downloads: downloadsSlice,
        permissions,
        ensureOffscreenDocument: () => ensureOffscreenDocument({ chrome: saverChrome }),
        sendMessage: (message) => browser.runtime.sendMessage(message),
        contentCommand: (command) => pageAdapter.downloadCommand(command),
        onContentMessage: (listener) => {
          browser.runtime.onMessage.addListener(listener as Parameters<typeof browser.runtime.onMessage.addListener>[0])
          return () => {
            const removable = browser.runtime.onMessage as unknown as { removeListener?: (l: unknown) => void }
            removable.removeListener?.(listener)
          }
        },
        now: () => new Date(),
        // add-email-file-attachments (task 3.1): the active run's client id
        // — the missing half of the offscreen attachment store's key (the
        // engine supplies the step id via the arm options). One run at a
        // time owns the hooks, so the persisted active run IS this run.
        activeRunId: async () => (await loadActiveRun())?.runId ?? null,
      }),
    )

    // PAGE CAPTURE SAVER (task 7.7): save_page's captured bytes ride the
    // SAME offscreen blob bridge + chrome.downloads pipeline as the download
    // hooks (decision 11). The executor refuses save_page steps already when
    // the hooks are absent (adapter.downloads null above), so the saver is
    // wired under the same guard.
    pageAdapter.attachPageCaptureSaver((name, bytes, mime, options) => {
      const saverDeps: DownloadsSaverDeps = {
        permissions,
        downloads: downloadsSlice as unknown as DownloadsSaverDeps['downloads'],
        ensureOffscreenDocument: () => ensureOffscreenDocument({ chrome: saverChrome }),
        sendMessage: (message) => browser.runtime.sendMessage(message),
        now: () => new Date(),
      }
      return saveCapturedFile(saverDeps, name, bytes, mime, options)
    })
  }
  attachDownloadsWhenAllowed()
  browser.permissions.onAdded.addListener(attachDownloadsWhenAllowed)

  // MEMORY FILES (add-workflow-memory task 4.3): `collect` writes its CSV
  // through the same offscreen blob bridge + chrome.downloads pipeline as
  // save_page. The permission is checked at save time, not at startup.
  const saveMemoryFile: SaveFile = async (name, bytes, mime, options) => {
    const downloadsSlice = downloadsApi()
    if (downloadsSlice === null) throw new Error('the downloads permission is not granted')
    const saverDeps: DownloadsSaverDeps = {
      permissions,
      downloads: downloadsSlice as unknown as DownloadsSaverDeps['downloads'],
      ensureOffscreenDocument: () => ensureOffscreenDocument({ chrome: saverChrome }),
      sendMessage: (message) => browser.runtime.sendMessage(message),
      now: () => new Date(),
    }
    return saveCapturedFile(saverDeps, name, bytes, mime, options)
  }

  // Adding rows to a Google file (add-condition-paths-tabs-and-google-files 7.4): only in a
  // build with a Google client id. A run never asks the user: no access means the rows wait.
  const realGoogleAuth = chromeGoogleAuth(
    {
      getAuthToken: (details) => (browser.identity as unknown as IdentityDep).getAuthToken(details),
      removeCachedAuthToken: (details) => (browser.identity as unknown as IdentityDep).removeCachedAuthToken(details),
    },
    false,
  )
  const googleSender =
    typeof GOOGLE_ENABLED !== 'undefined' && GOOGLE_ENABLED
      ? createGoogleSender({
          google: {
            // The e2e build can stand a fake Google server in (see the test surface below); every other build cannot.
            fetch: (input, init) => (testGoogle()?.fetch ?? fetch)(input, init),
            auth: {
              token: () => (testGoogle()?.auth ?? realGoogleAuth).token(),
              drop: (token) => (testGoogle()?.auth ?? realGoogleAuth).drop(token),
            },
          },
          alarms: observedAlarms.alarms,
          now: () => new Date(),
          disconnected: isDisconnected,
        })
      : undefined

  const host = createHost({
    adapter: pageAdapter,
    saveFile: saveMemoryFile,
    ...(googleSender !== undefined ? { googleSend: (workflowId: string, stepId: string) => googleSender.sendStep(workflowId, stepId) } : {}),
    now: () => new Date(),
    alarms: observedAlarms.alarms,
    permissions,
    windows,
    tabs,
    badge: browser.action,
    power,
    // Replay wiring (tasks 4.1/4.2 of add-recorder): the recording store and
    // the device-only mapping store let the queue rebuild a replay entry's
    // transient document (with its synthetic inputs) at start time.
    recordings: { load: (workflowId) => loadRecording(workflowId) },
    mappingEntries: (workflowId) => loadMappingEntries(workflowId),
    // Harden-run-correctness task 3.3: a run that finalizes with
    // `pauseSchedule: true` pauses its workflow's schedule — the backend
    // payload changes, so the registration push must follow (the paused
    // entry is omitted until resume).
    onSchedulesChanged: () => schedulesSync.onSchedulesChanged(),
    // Fix regression: the sign-in WAIT finalization adopts the pending
    // first-navigate tab (a first-step pause arms no watchdog and no
    // expiry alarm, so the adapter's alarm-driven settle never fires).
    settleRunTab: (runId) => pageAdapter.settleRunTab(runId),
  })

  // The drafting self-test loop's queue seam (task 4.1): the replay rides
  // the REAL queue through host.enqueue — captured here because the
  // module-level drafting service is constructed before the host exists.
  draftingEnqueue = (entry) => host.enqueue(entry)

  // The scheduling host (tasks 5.1–5.2): alarms + catch-up over the SAME
  // deps as the runner host, draining the queue through host.enqueue. The
  // early check (6.5) probes pages through the adapter's throwaway probe
  // tab surface. Task 9.13: every schedule store mutation (schedule/
  // unschedule — the choke points) marks the registration sync dirty.
  const scheduler = createScheduler({
    now: () => new Date(),
    alarms,
    host,
    onSchedulesChanged: () => schedulesSync.onSchedulesChanged(),
    probe: {
      probe: (url, expectedTextVisible) => pageAdapter.probeSignIn(url, expectedTextVisible),
      close: (tabId) => pageAdapter.closeProbe(tabId),
    },
  })

  /**
   * The repair session's test-case replay seam (add-repair-flow task 3.1):
   * the REAL version-gate replay — one read-only queue entry per ACTIVE
   * test case (the gate replays the pinned version through the real queue),
   * then a bounded poll for the cached verdicts. Answers whether EVERY
   * active case passed: undefined is never returned (the service only calls
   * this when active cases exist); a replay that does not finish inside the
   * deadline answers false — an unproven case never lets a repair
   * self-apply (the approval screen's gate re-checks drafts anyway).
   */
  const REPAIR_CASE_REPLAY_WAIT_MS = 90_000
  const REPAIR_CASE_REPLAY_POLL_MS = 1_000
  async function runRepairCaseReplays(workflowId: string, version: number): Promise<boolean> {
    await startVersionGate(workflowId, version, { now: () => new Date(), enqueue: (entry) => host.enqueue(entry) })
    const deadline = Date.now() + REPAIR_CASE_REPLAY_WAIT_MS
    while (Date.now() < deadline) {
      const status = await readVersionGate(workflowId, version)
      if (status.cases.every((entry) => entry.status === 'pass')) return true
      if (status.cases.some((entry) => entry.status === 'fail')) return false
      await new Promise((resolve) => setTimeout(resolve, REPAIR_CASE_REPLAY_POLL_MS))
    }
    return false // unproven past the deadline — never self-apply
  }

  /**
   * The repair service (add-repair-flow tasks 3.1–3.4): one instance over
   * the chrome-backed seams — the automation tab's live page (the waiting
   * run kept it registered), the real case-replay seam above, the host's
   * restart, the chronic pause and the hand-over capture
   * (`recorder-capture.js` injected into the EXISTING run tab via
   * executeScript — dynamic registrations do not inject into loaded pages;
   * see repair/handover.ts). STORE_THIN (same fold discipline as the
   * recorder — repair depends on the drafting routes): the store build
   * compiles the flag to `true`, the ternary folds to `null` and the
   * bundler drops createRepairService with its module graph; every
   * repair-* panel route answers the typed unavailable reply instead. The
   * DEFAULT build compiles the flag to `false` and keeps this intact.
   */
  const repair: RepairService | null = STORE_THIN
    ? null
    : createRepairService({
        now: () => Date.now(),
        liveSession: async () => await pageAdapter.currentSession(),
        runCaseReplays: runRepairCaseReplays,
        restart: (runId) => host.restartRepair(runId),
        pauseRepairExhausted: (workflowId) => pauseForRepairExhausted(workflowId, alarms, new Date()),
        onSchedulesChanged: () => schedulesSync.onSchedulesChanged(),
        handover: {
          // The tab the run works in (a second tab when its steps are there), so the user is shown the right page.
          tabForRun: async (runId) => {
            const run = (await loadActiveRun())?.runId === runId ? await loadActiveRun() : (await loadWaitingRuns()).find((candidate) => candidate.runId === runId)
            return await host.automation.tabIdForRun(runId, run?.activeTab)
          },
          raiseWindow: () => host.raiseWindow(),
          focusTab: async (tabId) => {
            await browser.tabs.update(tabId, { active: true })
          },
          injectCapture: async (tabId) => {
            await browser.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['/recorder-capture.js'] })
          },
          stopCapture: async (tabId) => {
            await browser.tabs.sendMessage(tabId, { type: 'recorder-stop-capture' }).catch(() => {})
          },
        },
      })

  // The recording session (tasks 2.1/2.2/2.7–2.10 of add-recorder): one
  // recorder over the chrome-backed deps, next to the host. `restoreBadge`
  // hands the toolbar back to the host's derived state when a recording
  // stops or is cancelled; the worker-restart `reattach()` runs on every
  // start path below.
  // STORE_THIN (add-store-thin-build): the store build compiles the flag to
  // `true`, the ternary folds to `null`, and the bundler drops
  // createRecorderSession together with its recorder-only imports (session,
  // draft) — every recorder-* panel route above then answers with the typed
  // RECORDER_UNAVAILABLE_ERROR reply instead. The DEFAULT build compiles the
  // flag to `false` and keeps this construction exactly as before.
  const recorder: RecorderSession | null = STORE_THIN ? null : createRecorderSession({
    store: {
      loadRecorderSession,
      saveRecorderSession,
      clearRecorderSession,
      mutateRecorderSession,
      loadRecordings,
      loadRecording,
      saveRecording,
      deleteRecording,
      mutateRecording,
      saveMappingEntry,
      loadMappingEntries,
      deleteMapping,
    },
    now: () => new Date(),
    permissions,
    tabs: recorderTabs,
    // The chrome scripting registrar, narrowed to the two calls the session
    // makes (register/unregister of the unlisted capture pair).
    scripting: {
      registerContentScripts: (scripts) => scriptingRegistrator.register(scripts),
      unregisterContentScripts: (filter) => scriptingRegistrator.unregister(filter),
    },
    sendMessageToTab: (tabId, message) => browser.tabs.sendMessage(tabId, message as Parameters<typeof browser.tabs.sendMessage>[1]),
    badge: browser.action,
    restoreBadge: () => host.recomputeBadge(),
    workflowHasVersions: async (workflowId) => {
      const record = await loadWorkflowRecord(workflowId)
      return record !== undefined && Object.keys(record.versions).length > 0
    },
    captureVisibleTab: (windowId) => browser.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 100 }),
    // The offscreen masker channel (task 2.9): the document is ensured on
    // first use so a screenshot request never races a cold worker.
    sendToOffscreen: async (message) => {
      await ensureOffscreenDocument({ chrome: saverChrome })
      return browser.runtime.sendMessage(message as never)
    },
  })

  // The guided-builder session (add-guided-builder tasks 3.1–3.6): one
  // builder over the chrome-backed seams, next to the recorder — the SAME
  // registration mechanism (the unlisted `builder-frame.js` ISOLATED script
  // + the recorder's MAIN-world data-sent observer, both registered on the
  // granted start origin and unregistered with the session), the SAME
  // attempt budget as the drafting routes, and the SAME self-test replay
  // seam as the drafting loop (`runDraftingSelfTest`). STORE_THIN folds it
  // to null like the recorder (the frame entrypoint is excluded from that
  // build's entrypoint list, so the session could never register it).
  const builder: BuilderSession | null = STORE_THIN
    ? null
    : createBuilderSession({
        now: () => new Date(),
        isConnected: async () => {
          // E2E build only: specs run without an account unless one says it needs the real gate.
          if (typeof E2E_AUTO_GRANT !== 'undefined' && E2E_AUTO_GRANT && !(globalThis as { __bwa_test_requireAccount?: boolean }).__bwa_test_requireAccount) return true
          return Boolean((await loadSettings()).deviceToken)
        },
        tabs: {
          query: recorderTabs.query,
          get: recorderTabs.get,
          update: (tabId, update) => browser.tabs.update(tabId, update),
          create: (properties) => browser.tabs.create(properties),
          remove: (tabId) => browser.tabs.remove(tabId),
        },
        permissions,
        scripting: {
          registerContentScripts: (scripts) => scriptingRegistrator.register(scripts),
          unregisterContentScripts: (filter) => scriptingRegistrator.unregister(filter),
        },
        // Registered scripts reach only pages loaded AFTER the registration:
        // the open start page gets the pair injected here (main frame — the
        // builder commands target frameId 0). Both scripts guard against a
        // second install in the same page.
        injectFrame: async (tabId) => {
          await browser.scripting.executeScript({ target: { tabId }, files: ['/recorder-observe.js'], world: 'MAIN' })
          await browser.scripting.executeScript({ target: { tabId }, files: ['/builder-frame.js'] })
        },
        sendToTab: (tab, message) => sendBuilderCommand(tab, message),
        runStep: (tab, request) => runBuilderStepInTab(tab, request),
        downloadsGranted: async () => downloadsApi() !== null,
        downloadStartedSince: (_tab, sinceIso, waitMs) => builderDownloadStartedSince(sinceIso, waitMs),
        openedTabSince: (tab, sinceIso, waitMs) => openedTabSince(tab, sinceIso, waitMs),
        dataSentSince: async (tab, sinceIso) => {
          const reply = await sendBuilderCommand(tab, { type: 'builder-data-sent-since', sessionId: tab.sessionId, sinceIso })
          return typeof reply === 'object' && reply !== null && (reply as { sent?: unknown }).sent === true
        },
        emit: (session) => {
          // Push to the panel (fire-and-forget): a builder-event after every
          // state change; no receiver (panel closed) rejects — caught.
          void browser.runtime.sendMessage({ type: 'builder-event', session } as never).catch(() => {})
        },
        createProvider: async (provider, context) => {
          // E2E build only (dead code in production): scripted model answers.
          if (typeof E2E_AUTO_GRANT !== 'undefined' && E2E_AUTO_GRANT) {
            const scripted = (globalThis as { __bwa_test_builderAnswers?: string[] }).__bwa_test_builderAnswers
            if (scripted !== undefined) {
              return {
                send: async (turns) => {
                  // A scripted answer may name an element by what it is, `@id(role|name)`:
                  // the id is read from the latest outline in the request, as the model would.
                  // `@picked` is the element the user pointed at.
                  const text = turns.at(-1)?.content ?? ''
                  let picked = /PICKED ELEMENT DATA BEGIN[\s\S]*?"id": "(e\d+)"/.exec(text)?.[1] ?? /the user pointed at element (e\d+)(?![\s\S]*the user pointed at element)/.exec(text)?.[1] ?? 'e0'
                  // As a real model, which may only use ids of the outline it was given.
                  if (!(text.split('--- OUTLINE DATA BEGIN ---')[1] ?? '').includes(`"id": "${picked}"`)) picked = 'e0'
                  let answer = scripted.shift() ?? '```json\n{ "say": "", "questions": ["What next?"] }\n```'
                  // `@wait(ms)` in front: a model that takes its time.
                  const wait = /^@wait\((\d+)\)/.exec(answer)
                  if (wait !== null) {
                    answer = answer.slice(wait[0].length)
                    await new Promise((resolve) => setTimeout(resolve, Number(wait[1])))
                  }
                  return answer.replaceAll('@picked', picked).replace(/@id\(([^|)]+)\|([^)]+)\)/g, (_match, role: string, name: string) => {
                    const found = [...text.matchAll(new RegExp(`"id": "(e\\d+)",\\s+"role": "${role}",\\s+"name": "${name}"`, 'g'))][0]?.[1]
                    return found ?? 'e0'
                  })
                },
              }
            }
          }
          // Decision 9: route B (own key, purpose build-step) or route A (the
          // hosted relay — the device token is the credential). The context's
          // outline SIZE (counts only, task 6.1) rides the hosted body's
          // ledger attribution; own-key providers ignore it.
          if (provider === 'hosted') {
            return defaultHostedProvider({ workflowId: context.workflowId, sessionId: context.sessionId, purpose: 'build-step', outline: context.outline, ...(context.afterFailure === true ? { afterFailure: true } : {}) })
          }
          const key = await getDraftingKey(provider)
          if (key === undefined) throw new DraftingApiError('bad_key', `No ${provider} API key is configured.`)
          return provider === 'anthropic'
            ? createAnthropicProvider({ getApiKey: async () => key.apiKey, model: key.model })
            : createGoogleProvider({ getApiKey: async () => key.apiKey, model: key.model })
        },
        saveMappingEntry: (workflowId, name, entry) => saveMappingEntry(workflowId, name, entry),
        loadMappingEntries: (workflowId) => loadMappingEntries(workflowId),
        saveRecording: (recording) => saveRecording(recording),
        // The edit session's baseline (design decision 8): the workflow's
        // latest APPROVED version doc + the next free version, read fresh
        // per use (the loaders live in lib/stores.ts).
        loadWorkflowDoc: (workflowId) => loadLatestApprovedWorkflowDoc(workflowId),
        importDraft: async (doc, provenance) => {
          await importWorkflow(doc, provenance)
          // The workflow store changed — the account backup push follows
          // (task 9.13's rule; fire-and-forget, the sync owns its retries).
          backupSync.onWorkflowsChanged()
          return { version: doc.version }
        },
        runColdReplay: (workflowId, version) => runDraftingSelfTest(workflowId, version),
        captureVisibleTab: (windowId) => browser.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 100 }),
        sendToOffscreen: async (message) => {
          await ensureOffscreenDocument({ chrome: saverChrome })
          return browser.runtime.sendMessage(message as never)
        },
      })

  // E2E TEST SURFACE (the auto-grant seam's other half — see e2e/README.md).
  // Time-dependent handlers cannot fire on schedule inside a test (the early
  // check is 08:00 local; a sign-in late-run window is hours long), so the
  // e2e build installs the alarm dispatcher's handlers on the service worker
  // global and the specs invoke them directly — the REAL functions the
  // onAlarm listener below routes to, over the real stores. Re-installed on
  // every worker start (the module re-runs on revival). The DEFAULT build
  // compiles E2E_AUTO_GRANT to false and the bundler dead-code-eliminates
  // this branch: grep the built JS for `__bwa_test` — 0 hits in production,
  // present in the e2e build.
  if (typeof E2E_AUTO_GRANT !== 'undefined' && E2E_AUTO_GRANT) {
    const testSurface = {
      /** `signin-expire:<runId>` alarm fire (waiting run → expired-missed). */
      handleSignInExpiry: (runId: string): Promise<void> => host.handleSignInExpiry(runId),
      /** `early-check:<workflowId>` alarm fire (probe → raise-or-join). */
      handleEarlyCheck: (workflowId: string): Promise<void> => scheduler.handleEarlyCheck(workflowId),
      /** `signin-group-email` alarm fire (one grouped morning email). */
      /** The guided builder's one-step run (the real background wiring) and its new-tab lookup. */
      builderRunStep: (tab: BuilderTabTarget, request: BuilderRunRequest): Promise<BuilderRunOutcome> => runBuilderStepInTab(tab, request),
      builderOpenedTabSince: (tab: BuilderTabTarget, sinceIso: string, waitMs: number) => openedTabSince(tab, sinceIso, waitMs),
      /** A fake Google server with one Sheet, standing in for Google (add-condition-paths-tabs-and-google-files 7.7). */
      installFakeGoogle: async (sheetId: string, header: string[]): Promise<void> => {
        const { FakeGoogle, fakeAuth } = await import('../google/fakeGoogle')
        const fake = new FakeGoogle()
        fake.addSheet(sheetId, [header], 'Ads')
        const g = globalThis as { __bwa_test_google?: GoogleDeps; __bwa_fake_google?: InstanceType<typeof FakeGoogle> }
        g.__bwa_fake_google = fake
        g.__bwa_test_google = { fetch: fake.fetch as typeof fetch, auth: fakeAuth(fake) }
      },
      fakeGoogleRows: (sheetId: string): unknown[][] => {
        const fake = (globalThis as { __bwa_fake_google?: { sheet(id: string): { tabs: Array<{ rows: unknown[][] }> } } }).__bwa_fake_google
        return fake?.sheet(sheetId).tabs[0]?.rows ?? []
      },
      fakeGoogleLoseNextAnswer: (): void => (globalThis as { __bwa_fake_google?: { loseNextAnswer(): void } }).__bwa_fake_google?.loseNextAnswer(),
      /** The retry that an alarm would make. */
      googleSendNow: async (workflowId: string, stepId: string): Promise<unknown> => googleSender?.sendStep(workflowId, stepId),
      sendGroupedEarlyCheckEmail: async (): Promise<string[]> => {
        const sites = await scheduler.sendGroupedEarlyCheckEmail()
        await host.recomputeBadge()
        return sites
      },
    }
    const globalWithTestSurface = globalThis as typeof globalThis & { __bwa_test?: typeof testSurface }
    globalWithTestSurface.__bwa_test = testSurface
    console.info('[bwa/e2e] test surface installed on globalThis.__bwa_test')
  }

  // OFFSCREEN_HOST build flag (decision 5): start the bridge worker (the
  // offscreen host's executor) and make sure the offscreen document exists.
  // The default build compiles OFFSCREEN_HOST to false and the bundler drops
  // both imports entirely.
  if (typeof OFFSCREEN_HOST !== 'undefined' && OFFSCREEN_HOST) {
    void import('../host/bridgeWorker').then(
      (module) => {
        module.startBridgeWorker({
          runtime: browser.runtime,
          storage: getStorageDriver(),
          alarms,
          permissions,
          windows,
          tabs: { ...tabs, sendMessage: tabsMessaging.sendMessage, remove: tabsMessaging.remove },
          badge: browser.action,
        })
        console.info('[bwa] bridge worker started (OFFSCREEN_HOST build)')
      },
      (error: unknown) => logHookFailure('bridgeWorker')(error),
    )
    void import('../offscreen/ensure').then(
      (module) => module.ensureOffscreenDocument({ chrome: saverChrome }),
      (error: unknown) => logHookFailure('ensureOffscreenDocument')(error),
    )
  }

  // Lifecycle: rebuild alarms + recover runs on EVERY worker start path
  // (design.md risks — alarm loss, killed worker). The dynamically
  // registered in-page script is re-asserted too (persistAcrossSessions
  // makes this a no-op in the common case). Task 9.13: the schedule/backup
  // sync loops re-arm their cadences and retry the persisted dirty flags.
  // The heartbeat starts AFTER the schedule rebuild (recovery's
  // `onSchedulesRebuilt`): it reports every schedule without an armed alarm,
  // and on update/restart the alarms were just wiped — contacting while the
  // rebuild re-arms them sent a false `missing-schedule-alarm` alert.
  const startHeartbeat = (): void => {
    void heartbeat.onWorkerStart().catch(logHookFailure('heartbeat'))
  }

  browser.runtime.onStartup.addListener(() => {
    console.info('[bwa] browser startup: rebuilding schedules, recovering runs')
    void runWorkerRecovery({ scheduler, host }, { interruptionReason: 'chrome-restart', onSchedulesRebuilt: startHeartbeat }).catch(logHookFailure('workerRecovery'))
    void ensureStartupInpageRegistration().catch(logHookFailure('inpageRegistration'))
    if (recorder !== null) void recorder.reattach().catch(logHookFailure('recorderSession'))
    if (builder !== null) void builder.reattach().catch(logHookFailure('builderSession'))
    void delivery.onWorkerStart().catch(logHookFailure('delivery'))
    void schedulesSync.onWorkerStart().catch(logHookFailure('schedules-sync'))
    void backupSync.onWorkerStart().catch(logHookFailure('backup-sync'))
    void refreshUninstallUrl().catch(logHookFailure('uninstallUrl'))
  })

  browser.runtime.onInstalled.addListener((details) => {
    console.info(`[bwa] installed/updated (${details.reason}): rebuilding schedules, recovering runs`)
    void runWorkerRecovery({ scheduler, host }, { onSchedulesRebuilt: startHeartbeat }).catch(logHookFailure('workerRecovery'))
    void ensureStartupInpageRegistration().catch(logHookFailure('inpageRegistration'))
    if (recorder !== null) void recorder.reattach().catch(logHookFailure('recorderSession'))
    if (builder !== null) void builder.reattach().catch(logHookFailure('builderSession'))
    void delivery.onWorkerStart().catch(logHookFailure('delivery'))
    void schedulesSync.onWorkerStart().catch(logHookFailure('schedules-sync'))
    void backupSync.onWorkerStart().catch(logHookFailure('backup-sync'))
    void refreshUninstallUrl().catch(logHookFailure('uninstallUrl'))
  })

  // Top level: the service worker itself restarted (SW death is invisible to
  // the lifecycle hooks) — recover from the persisted state.
  void runWorkerRecovery({ scheduler, host }, { onSchedulesRebuilt: startHeartbeat }).catch(logHookFailure('workerRecovery'))
  void ensureStartupInpageRegistration().catch(logHookFailure('inpageRegistration'))
  if (recorder !== null) void recorder.reattach().catch(logHookFailure('recorderSession'))
  if (builder !== null) void builder.reattach().catch(logHookFailure('builderSession'))
  void delivery.onWorkerStart().catch(logHookFailure('delivery'))
  void schedulesSync.onWorkerStart().catch(logHookFailure('schedules-sync'))
  void backupSync.onWorkerStart().catch(logHookFailure('backup-sync'))
  void heartbeat.onWorkerStart().catch(logHookFailure('heartbeat'))
  void refreshUninstallUrl().catch(logHookFailure('uninstallUrl'))

  // Side panel traffic (task 4.1 protocol) + recorder capture frames
  // (tasks 2.2/2.5/2.10 of add-recorder) + the builder frame's pick report.
  // Content-script traffic (the adapter's frame registry) has its own
  // listener inside the adapter.
  browser.runtime.onMessage.addListener(handleRuntimeMessage(host, scheduler, delivery, recorder, repair, builder))

  // Alarms (decision 6 + tasks 5.1, 6.4, 6.5): a fired step deadline
  // advances the ACTIVE run; a fired `workflow:<id>` alarm catches up that
  // workflow's schedule and re-arms its next occurrence; a fired
  // `early-check:<id>` alarm probes that workflow's site; a fired
  // `signin-expire:<runId>` alarm ends the waiting run expired-missed; the
  // grouped-email alarm flushes the morning's early-check requests.
  browser.alarms.onAlarm.addListener((alarm) => {
    const workflowId = parseWorkflowAlarmName(alarm.name)
    if (workflowId !== null) {
      void scheduler.handleWorkflowAlarm(workflowId).catch(logHookFailure('onAlarm(workflow)'))
      return
    }
    const earlyCheckId = parseEarlyCheckAlarmName(alarm.name)
    if (earlyCheckId !== null) {
      void scheduler.handleEarlyCheck(earlyCheckId).catch(logHookFailure('onAlarm(early-check)'))
      return
    }
    const expiredRunId = parseSignInExpireAlarmName(alarm.name)
    if (expiredRunId !== null) {
      void host.handleSignInExpiry(expiredRunId).catch(logHookFailure('onAlarm(signin-expire)'))
      return
    }
    if (alarm.name === GROUPED_EMAIL_ALARM) {
      void scheduler
        .sendGroupedEarlyCheckEmail()
        .then(() => host.recomputeBadge())
        .catch(logHookFailure('onAlarm(grouped-email)'))
      return
    }
    // Delivery (task 8.3): the 15-minute cadence and the 30-second enqueue
    // debounce both flush the outbox and re-arm the cadence afterwards.
    if (alarm.name === OUTBOX_FLUSH_ALARM || alarm.name === OUTBOX_FLUSH_DEBOUNCE_ALARM) {
      void delivery.handleFlushAlarm(alarm.name).catch(logHookFailure('onAlarm(outbox-flush)'))
      return
    }
    // Schedule-registration + backup sync (task 9.13): the 15-minute
    // cadences and the 30-second mutation debounces retry the persisted
    // dirty flags and re-arm their cadences.
    if (alarm.name === SCHEDULES_SYNC_ALARM || alarm.name === SCHEDULES_SYNC_SOON_ALARM) {
      void schedulesSync.handleSyncAlarm(alarm.name).catch(logHookFailure('onAlarm(schedules-sync)'))
      return
    }
    if (alarm.name === BACKUP_SYNC_ALARM || alarm.name === BACKUP_SYNC_SOON_ALARM) {
      void backupSync.handleSyncAlarm(alarm.name).catch(logHookFailure('onAlarm(backup-sync)'))
      return
    }
    // Device heartbeat (task 2.2, design decision 1): the 15-minute
    // periodic contact alarm carries each armed schedule's next due instant.
    if (alarm.name === HEARTBEAT_ALARM) {
      void heartbeat.handleHeartbeatAlarm(alarm.name).catch(logHookFailure('onAlarm(heartbeat)'))
      return
    }
    if (parseGoogleSendAlarm(alarm.name) !== null) {
      if (googleSender !== undefined) void googleSender.handleAlarm(alarm.name).catch(logHookFailure('onAlarm(google-send)'))
      return
    }
    if (parseStepAlarmName(alarm.name) === null) return
    void host.handleAlarm(alarm.name).catch(logHookFailure('onAlarm'))
  })

  // Automation tabs: a closed run tab interrupts its run (task 4.5).
  browser.tabs.onRemoved.addListener((tabId) => {
    void host.handleTabRemoved(tabId).catch(logHookFailure('tabs.onRemoved'))
  })

  // Web-app origin only (externally_connectable in wxt.config.ts).
  browser.runtime.onMessageExternal.addListener(
    handleExternalMessage(
      host,
      typeof GOOGLE_ENABLED !== 'undefined' && GOOGLE_ENABLED
        ? async (message, senderUrl) => {
            // Only the file page of our own web app, with the code of a choice started in the panel (google/pick.ts).
            const result = await acceptPick(message, senderUrl, {
              allowedOrigins: [new URL(DEFAULT_BACKEND_URL).origin, 'http://localhost:5173', 'http://127.0.0.1:5173'],
              now: Date.now(),
              google: { fetch: (input, init) => fetch(input, init), auth: chromeGoogleAuth(browser.identity as unknown as IdentityDep, false) },
            })
            return result.ok ? { ok: true } : { ok: false, error: result.message }
          }
        : undefined,
      // Only /connect of our own web app, for a request the panel started (account/connect.ts).
      async (message, senderUrl) => {
        const result = await acceptConnect(message, senderUrl, {
          now: Date.now(),
          isConnected: async () => Boolean((await loadSettings()).deviceToken),
          pair: async (code) => {
            const paired = await pairDevice({ type: 'pair-device', code }, delivery)
            return paired.ok ? { ok: true } : { ok: false, ...(paired.error !== undefined ? { error: paired.error } : {}) }
          },
        })
        if (!result.ok) return { ok: false, error: result.message }
        // The sentence is kept: a session that stopped for want of an account goes on by itself.
        if (!STORE_THIN && builder !== null && (await loadBuilderSession())?.lastError?.kind === 'not-connected') {
          void builder.retryTurn().catch(logHookFailure('connect(retry)'))
        }
        return { ok: true }
      },
    ),
  )
})
