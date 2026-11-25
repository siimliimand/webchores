/**
 * MV3 service worker entrypoint (tasks 4.1, 4.5–4.11, design.md decision 5).
 *
 * Wiring only: constructs the runner Host over chrome-backed dependency
 * implementations and connects the runtime message router, the watchdog
 * alarm handler, the automation-tab removal handler and the lifecycle hooks
 * (schedule rebuild + run recovery on every worker start path).
 *
 * ADAPTER SWAP POINT (one line): `createNullAdapter()` below is replaced by
 * the chrome-backed PageAdapter from task 4.7. Until then every run fails
 * loudly at its first page contact instead of acting on unverified code.
 */

import { browser, defineBackground } from '#imports'
import {
  buildStatusSnapshot,
  createHost,
  createNullAdapter,
  parseStepAlarmName,
  rebuildSchedules,
  type AlarmsDep,
  type Host,
  type PermissionsDep,
  type TabsDep,
  type WindowsDep,
} from '../host'
import { loadDevFlags, loadWorkflowRecord, importWorkflow, recordApproval, recordDecline, recordScheduleChange, setActiveVersion } from '../lib/stores'
import { computeApprovalRequest } from '../lib/approval'
import { isExternalToBackground, isPanelToBackground, type BackgroundToExternal, type BackgroundToPanel, type OperationResult, type PanelToBackground } from '../lib/protocol'
import { validateWorkflow } from '@bwa/workflow-schema'

/* ------------------------------------------------------------------ */
/* Chrome-backed dependency implementations                            */
/* ------------------------------------------------------------------ */

const alarms: AlarmsDep = {
  create: (name, info) => browser.alarms.create(name, { when: info.when }),
  clear: (name) => browser.alarms.clear(name),
}

const permissions: PermissionsDep = {
  contains: (request) =>
    browser.permissions.contains(request as Parameters<typeof browser.permissions.contains>[0]),
}

const windows: WindowsDep = {
  create: async (createData) => {
    const created = await browser.windows.create(createData)
    const id = created?.id
    if (id === undefined) throw new Error('chrome.windows.create returned no id')
    return { id }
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
}

/* ------------------------------------------------------------------ */
/* Panel request handlers                                              */
/* ------------------------------------------------------------------ */

async function approveVersion(raw: Extract<PanelToBackground, { type: 'approve-version' }>): Promise<BackgroundToPanel> {
  // The PERMISSION REQUEST ITSELF happened in the side panel's approve click
  // (browser.permissions.request needs the user gesture, decision 8) — the
  // panel sends this message only after the request resolved. Here the grant
  // is recorded and the version activated; the alarm schedule itself lands
  // with the scheduling host (task group 5).
  const record = await loadWorkflowRecord(raw.workflowId)
  const doc = record?.versions[raw.version]?.doc
  if (doc === undefined) {
    return { type: 'approval-result', workflowId: raw.workflowId, version: raw.version, outcome: 'approved', ok: false, error: 'version not found' }
  }
  const request = computeApprovalRequest(doc)
  await recordApproval(raw.workflowId, raw.version, {
    requestedOrigins: request.origins,
    requestedOptionalPermissions: request.optionalPermissions,
  })
  await setActiveVersion(raw.workflowId, raw.version)
  await recordScheduleChange(raw.workflowId, raw.version, true, 'approval recorded; alarm creation lands with the scheduler (task group 5)')
  return { type: 'approval-result', workflowId: raw.workflowId, version: raw.version, outcome: 'approved', ok: true }
}

async function routePanelMessage(host: Host, raw: PanelToBackground): Promise<BackgroundToPanel> {
  switch (raw.type) {
    case 'ping':
      return { type: 'pong', at: new Date().toISOString() }
    case 'get-status':
      return { type: 'status', snapshot: await buildStatusSnapshot() }
    case 'list-workflows':
      return { type: 'workflow-list', workflows: (await buildStatusSnapshot()).workflows }
    case 'run-on-demand': {
      const result = await host.runOnDemand(raw.workflowId)
      return result.ok
        ? { type: 'run-accepted', ok: true, runId: result.runId }
        : { type: 'run-accepted', ok: false, error: result.error }
    }
    case 'engage-kill-switch':
      await host.engageKillSwitch()
      return { type: 'operation-result', request: raw.type, ok: true }
    case 'release-kill-switch':
      await host.releaseKillSwitch()
      return { type: 'operation-result', request: raw.type, ok: true }
    case 'approve-version':
      return approveVersion(raw)
    case 'decline-version': {
      await recordDecline(raw.workflowId, raw.version)
      return { type: 'approval-result', workflowId: raw.workflowId, version: raw.version, outcome: 'declined', ok: true }
    }
    case 'import-workflow': {
      // Dev-flag gate (decision 16: hand-authored JSON reaches devices
      // through this import; the UI gate lives in the side panel).
      const flags = await loadDevFlags()
      if (flags.importWorkflowFile !== true) {
        return { type: 'import-result', ok: false, errors: ['File import is disabled: enable the developer flag first (task 4.4).'] }
      }
      // `doc` arrives untrusted over the message channel: run the one validator.
      const validation = validateWorkflow(raw.doc)
      if (!validation.ok) {
        return { type: 'import-result', ok: false, errors: validation.errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`) }
      }
      const record = await importWorkflow(raw.doc)
      return { type: 'import-result', ok: true, workflowId: record.id, version: raw.doc.version }
    }
    case 'schedule-version':
      await recordScheduleChange(raw.workflowId, raw.version, true)
      return { type: 'operation-result', request: raw.type, ok: true }
    case 'unschedule-version':
      await recordScheduleChange(raw.workflowId, raw.version, false)
      return { type: 'operation-result', request: raw.type, ok: true }
  }
  // The switch covers every PanelToBackground member (raw is `never` here);
  // the tail keeps the promise from resolving undefined.
  throw new Error('unreachable: unhandled panel request')
}

function handleRuntimeMessage(host: Host) {
  return (raw: unknown, _sender: unknown, sendResponse: (reply: BackgroundToPanel) => void): boolean => {
    if (!isPanelToBackground(raw)) return false // foreign traffic: ignore, no reply
    void routePanelMessage(host, raw).then(sendResponse, (error: unknown) => {
      const failure: OperationResult = { type: 'operation-result', request: raw.type, ok: false, error: error instanceof Error ? error.message : String(error) }
      sendResponse(failure)
    })
    return true // async reply: keep the message channel open
  }
}

function handleExternalMessage(host: Host) {
  return (raw: unknown, _sender: unknown, sendResponse: (reply: BackgroundToExternal) => void): boolean => {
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
  // ADAPTER SWAP POINT: task 4.7 replaces createNullAdapter() with the real one.
  const host = createHost({
    adapter: createNullAdapter(),
    now: () => new Date(),
    alarms,
    permissions,
    windows,
    tabs,
    badge: browser.action,
  })

  // Lifecycle: rebuild alarms + recover runs on EVERY worker start path
  // (design.md risks — alarm loss, killed worker).
  browser.runtime.onStartup.addListener(() => {
    console.info('[bwa] browser startup: rebuilding schedules, recovering runs')
    void rebuildSchedules().catch(logHookFailure('rebuildSchedules'))
    void host.recoverRuns().catch(logHookFailure('recoverRuns'))
  })

  browser.runtime.onInstalled.addListener((details) => {
    console.info(`[bwa] installed/updated (${details.reason}): rebuilding schedules, recovering runs`)
    void rebuildSchedules().catch(logHookFailure('rebuildSchedules'))
    void host.recoverRuns().catch(logHookFailure('recoverRuns'))
  })

  // Top level: the service worker itself restarted (SW death is invisible to
  // the lifecycle hooks) — recover from the persisted state.
  void host.recoverRuns().catch(logHookFailure('recoverRuns'))

  // Side panel traffic (task 4.1 protocol).
  browser.runtime.onMessage.addListener(handleRuntimeMessage(host))

  // Watchdog: a fired step deadline advances the active run (decision 6).
  browser.alarms.onAlarm.addListener((alarm) => {
    if (parseStepAlarmName(alarm.name) === null) return
    void host.handleAlarm(alarm.name).catch(logHookFailure('onAlarm'))
  })

  // Automation tabs: a closed run tab interrupts its run (task 4.5).
  browser.tabs.onRemoved.addListener((tabId) => {
    void host.handleTabRemoved(tabId).catch(logHookFailure('tabs.onRemoved'))
  })

  // Web-app origin only (externally_connectable in wxt.config.ts).
  browser.runtime.onMessageExternal.addListener(handleExternalMessage(host))
})
