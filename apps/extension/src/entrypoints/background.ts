/**
 * MV3 service worker entrypoint (task 4.1, design.md decision 5).
 *
 * Wires only seams here: the runtime-message router (handlers land with task
 * groups 4.4 and 5–8 — everything replies `not-implemented` except the
 * `ping` health check) and the lifecycle hooks that trigger schedule
 * rebuild / run recovery from src/host.
 */

import { browser, defineBackground } from '#imports'
import { recoverRuns, rebuildSchedules } from '../host'
import {
  isExternalToBackground,
  isPanelToBackground,
  type BackgroundToExternal,
  type BackgroundToPanel,
} from '../lib/protocol'

export default defineBackground(() => {
  // Lifecycle: rebuild alarms on EVERY worker start path and recover
  // interrupted runs (design.md risks — alarm loss, killed worker).
  browser.runtime.onStartup.addListener(() => {
    console.info('[bwa] browser startup: rebuilding schedules, recovering runs')
    void rebuildSchedules().catch(logHookFailure('rebuildSchedules'))
    void recoverRuns().catch(logHookFailure('recoverRuns'))
  })

  browser.runtime.onInstalled.addListener((details) => {
    console.info(`[bwa] installed/updated (${details.reason}): rebuilding schedules, recovering runs`)
    void rebuildSchedules().catch(logHookFailure('rebuildSchedules'))
    void recoverRuns().catch(logHookFailure('recoverRuns'))
  })

  // Side panel + (later) content-script traffic.
  browser.runtime.onMessage.addListener(handleRuntimeMessage)

  // Web-app origin only (externally_connectable in wxt.config.ts).
  browser.runtime.onMessageExternal.addListener(handleExternalMessage)
})

/* ------------------------------------------------------------------ */
/* Message routing                                                     */
/* ------------------------------------------------------------------ */

/**
 * Router over the `PanelToBackground` union. Every request gets a reply —
 * the side panel must never hang — but only `ping` does real work until the
 * handler tasks land; the rest answer `not-implemented`.
 */
function handleRuntimeMessage(
  raw: unknown,
  _sender: unknown,
  sendResponse: (reply: BackgroundToPanel) => void,
): undefined {
  if (!isPanelToBackground(raw)) return undefined // foreign traffic: ignore, no reply

  switch (raw.type) {
    case 'ping':
      sendResponse({ type: 'pong', at: new Date().toISOString() })
      return

    default:
      // Handlers: import/approval + UI commands (4.4), queue/runner (5–6),
      // sign-in + status (7), outbox/delivery (8).
      sendResponse({ type: 'not-implemented', request: raw.type })
  }
}

function handleExternalMessage(
  raw: unknown,
  _sender: unknown,
  sendResponse: (reply: BackgroundToExternal) => void,
): undefined {
  if (!isExternalToBackground(raw)) return undefined

  switch (raw.type) {
    case 'bring-window-forward':
      // Focus the run's automation window for `site` (design.md decision 10).
      // Implemented with the sign-in flow (task group 7).
      sendResponse({ type: 'not-implemented', request: raw.type })
      return
  }
}

function logHookFailure(hook: string): (error: unknown) => void {
  return (error: unknown) => {
    // Loud on purpose: a failed recovery must never fail silently (design.md).
    console.error(`[bwa] ${hook} failed`, error)
  }
}
