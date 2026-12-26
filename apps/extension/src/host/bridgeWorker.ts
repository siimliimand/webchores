/**
 * The service-worker side of the runner-host messaging bridge (task 4.10,
 * design.md decision 5: "the flag costs one message bridge, not a second
 * runner"). The offscreen document gets only the `runtime` API, so under the
 * OFFSCREEN_HOST build flag every `chrome.*` call the bridged host makes is
 * forwarded here as
 *
 *     { bridge: { namespace, method, args } }
 *
 * and executed against the REAL browser APIs through an ALLOWLIST: an exact
 * `namespace.method` switch with no dynamic property dispatch — a malformed
 * or unknown pair is a typed error, never a lookup. The same table
 * (`BRIDGE_METHODS`) drives the offscreen-side proxies in `bridge.ts`, and a
 * unit test asserts the two surfaces stay in parity.
 *
 * Started by the background ONLY under the build flag (the default build
 * dead-code-eliminates the import). Single-writer note: the bridge hands the
 * offscreen host the same `chrome.storage.local` the SW stores use — the
 * experiment therefore has two writer contexts and is not enabled in
 * production; spike 5 decides the final split.
 */

import type { BadgeApplier } from '../lib/badge'
import { isBridgeRequest } from './bridge'
import type { PermissionsDep, WindowsDep, AlarmsDep, TabsDep } from './types'
import type { StorageDriver } from '../lib/storage'
import type { TabsMessagingDep } from '../adapter/chromeAdapter'

/**
 * The exhaustive allowlist: exact namespace → method pairs the bridge will
 * execute. Everything else is rejected. Shared with `bridge.ts` so the
 * proxies cannot drift from the executor.
 */
export const BRIDGE_METHODS = {
  storage: ['get', 'set', 'setMany', 'remove'],
  alarms: ['create', 'clear', 'get'],
  permissions: ['contains'],
  windows: ['create', 'get', 'getLastFocused', 'update'],
  tabs: ['create', 'get', 'sendMessage', 'remove'],
  badge: ['setBadgeText', 'setBadgeBackgroundColor', 'setTitle'],
} as const satisfies Record<string, readonly string[]>

export type BridgeNamespace = keyof typeof BRIDGE_METHODS

/** The runtime slice the worker listens on (injected for tests). */
export interface BridgeWorkerRuntime {
  onMessage: {
    addListener(
      listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void,
    ): void
  }
}

export interface BridgeWorkerDeps {
  runtime: BridgeWorkerRuntime
  storage: StorageDriver
  alarms: AlarmsDep
  permissions: PermissionsDep
  windows: WindowsDep
  tabs: TabsDep & TabsMessagingDep
  /** Absent → badge.* calls fail with a typed error (the badge stays SW-local). */
  badge?: BadgeApplier
}

/* ------------------------------------------------------------------ */
/* Argument guards (the allowlist boundary validates its inputs)       */
/* ------------------------------------------------------------------ */

function str(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`bridge: ${what} must be a string`)
  return value
}

function num(value: unknown, what: string): number {
  if (typeof value !== 'number') throw new Error(`bridge: ${what} must be a number`)
  return value
}

function obj<T>(value: unknown, what: string): T {
  if (typeof value !== 'object' || value === null) throw new Error(`bridge: ${what} must be an object`)
  return value as T
}

/* ------------------------------------------------------------------ */
/* The allowlist executor                                              */
/* ------------------------------------------------------------------ */

export async function executeBridgeCall(deps: BridgeWorkerDeps, namespace: string, method: string, args: readonly unknown[]): Promise<unknown> {
  const allowed = (BRIDGE_METHODS as Record<string, readonly string[] | undefined>)[namespace]
  if (allowed === undefined || !allowed.includes(method)) {
    throw new Error(`bridge: "${namespace}.${method}" is not on the allowlist`)
  }
  const first = args[0]
  const second = args[1]
  const third = args[2]
  switch (`${namespace}.${method}`) {
    // storage (the offscreen host shares chrome.storage.local with the SW stores)
    case 'storage.get':
      return deps.storage.get(str(first, 'storage.get key'))
    case 'storage.set':
      return deps.storage.set(str(first, 'storage.set key'), second)
    case 'storage.setMany':
      // The multi-key write (add-watch-workflows design decision 2): the
      // seen-items commit rides the terminal record in ONE update.
      return deps.storage.setMany(obj(first, 'storage.setMany items'))
    case 'storage.remove':
      return deps.storage.remove(str(first, 'storage.remove key'))
    // alarms (the offscreen host's watchdog arms the REAL alarm — the SW's onAlarm stays the single delivery point for it)
    case 'alarms.create':
      return deps.alarms.create(str(first, 'alarms.create name'), obj(second, 'alarms.create info'))
    case 'alarms.clear':
      return deps.alarms.clear(str(first, 'alarms.clear name'))
    case 'alarms.get':
      // The heartbeat's alarm read (design decision 1 of
      // fix-offline-and-recorder-review) — the SW answers for the offscreen host.
      return deps.alarms.get(str(first, 'alarms.get name'))
    // permissions (check-only across the bridge — requests need a user gesture in a visible context)
    case 'permissions.contains':
      return deps.permissions.contains(obj(first, 'permissions.contains request'))
    // windows (the automation window manager)
    case 'windows.create':
      return deps.windows.create(obj(first, 'windows.create createData'))
    case 'windows.get':
      return deps.windows.get(num(first, 'windows.get windowId'))
    case 'windows.getLastFocused':
      return deps.windows.getLastFocused?.() ?? {}
    case 'windows.update':
      return deps.windows.update(num(first, 'windows.update windowId'), obj(second, 'windows.update updateInfo'))
    // tabs (the automation window manager + the page adapter's messaging)
    case 'tabs.create':
      return deps.tabs.create(obj(first, 'tabs.create createData'))
    case 'tabs.get':
      return deps.tabs.get(num(first, 'tabs.get tabId'))
    case 'tabs.sendMessage':
      return deps.tabs.sendMessage(
        num(first, 'tabs.sendMessage tabId'),
        second,
        third === undefined ? undefined : obj<{ frameId?: number }>(third, 'tabs.sendMessage options'),
      )
    case 'tabs.remove':
      return deps.tabs.remove(num(first, 'tabs.remove tabId'))
    // badge (absent in some test wirings — typed refusal, never a silent drop)
    case 'badge.setBadgeText':
    case 'badge.setBadgeBackgroundColor':
    case 'badge.setTitle': {
      if (deps.badge === undefined) throw new Error('bridge: no badge applier is wired into the bridge worker')
      const details = obj<Record<string, string>>(first, `${namespace}.${method} details`)
      if (method === 'setBadgeText') return deps.badge.setBadgeText({ text: str(details.text, 'text') })
      if (method === 'setBadgeBackgroundColor') return deps.badge.setBadgeBackgroundColor({ color: str(details.color, 'color') })
      return deps.badge.setTitle({ title: str(details.title, 'title') })
    }
    default:
      // The allowlist check above makes this unreachable; kept for the switch's totality.
      throw new Error(`bridge: "${namespace}.${method}" is not on the allowlist`)
  }
}

/** Starts the worker listener. Returns the unregister function. */
export function startBridgeWorker(deps: BridgeWorkerDeps): () => void {
  const listener = (raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    if (!isBridgeRequest(raw)) return false
    void executeBridgeCall(deps, raw.bridge.namespace, raw.bridge.method, raw.bridge.args).then(
      (value) => sendResponse({ bridgeOk: true, value }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        const unknownMethod = message.includes('not on the allowlist')
        sendResponse({ bridgeOk: false, code: unknownMethod ? 'unknown-method' : 'bridge-failed', message })
      },
    )
    return true
  }
  deps.runtime.onMessage.addListener(listener)
  return () => {
    const removable = deps.runtime.onMessage as { removeListener?: (listener: unknown) => void }
    removable.removeListener?.(listener)
  }
}
