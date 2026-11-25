/**
 * The experimental offscreen runner host (task 4.10, design.md decision 5:
 * "service worker first, offscreen document behind a build flag").
 *
 * Booted by the offscreen page ONLY when OFFSCREEN_HOST=1 at build time; the
 * dynamic import in `offscreen/offscreenMain.ts` is dead-code-eliminated
 * otherwise, so the default build never ships this module.
 *
 * Scope of the experiment (honest, and all spike 5 needs): the Host is
 * created over `createBridgedDeps()` — storage driver, alarms, permissions,
 * windows, tabs, adapter messaging and badge all forward to the service
 * worker over the `bridge` protocol (see `bridge.ts` / `bridgeWorker.ts`),
 * proving the one-bridge-not-a-second-runner shape with round-trip tests.
 * The host is booted DORMANT: it reads no run state, drains no queue and
 * re-arms no schedules — the service worker stays the single runner until
 * spike 5's matrix decides the split (two live runners over one store would
 * race the active-run slot).
 */

import { browser } from '#imports'
import { createChromePageAdapter, createObservedAlarms } from '../adapter/chromeAdapter'
import { readActiveRunSnapshot, readRunCorrelation } from '../adapter/runReaders'
import { setStorageDriver } from '../lib/storage'
import { createBridgedDeps, type BridgeSend } from './bridge'
import { createHost, type Host } from './index'

/** A host plus what the spike needs to probe it from the console/tests. */
export interface OffscreenHostBoot {
  host: Host
}

let boot: OffscreenHostBoot | undefined

export function bootOffscreenHost(): OffscreenHostBoot {
  if (boot !== undefined) return boot

  const send: BridgeSend = (message) => browser.runtime.sendMessage(message)
  const bridged = createBridgedDeps(send)

  // The stores (and the window manager) run against the BRIDGED storage
  // driver so the offscreen host sees exactly the device state the SW sees.
  setStorageDriver(bridged.storageDriver)

  const observed = createObservedAlarms(bridged.alarms)

  const adapter = createChromePageAdapter({
    tabs: bridged.tabsMessaging,
    runtime: browser.runtime,
    alarms: observed,
    automation: {
      openTab: (url, runId) => host.automation.openTab(url, runId),
      forgetRun: (runId) => host.automation.forgetRun(runId),
      ensureAutomationWindow: () => host.automation.ensureAutomationWindow(),
      raiseWindow: () => host.raiseWindow(),
    },
    onStepCompleted: () => host.advanceActive({ type: 'step-completed' }),
    readActiveRun: readActiveRunSnapshot,
    readRunCorrelation: readRunCorrelation,
    now: () => new Date(),
  })

  const host = createHost({
    adapter,
    now: () => new Date(),
    alarms: observed.alarms,
    permissions: bridged.permissions,
    windows: bridged.windows,
    tabs: bridged.tabs,
    badge: bridged.badge,
  })

  boot = { host }
  console.info('[bwa] offscreen host booted over the messaging bridge (experimental; dormant until spike 5)')
  return boot
}

/** Test/diagnostic helper: whether a host is booted in this context. */
export function bootedOffscreenHost(): OffscreenHostBoot | undefined {
  return boot
}
