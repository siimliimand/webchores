/**
 * The offscreen side of the runner-host messaging bridge (task 4.10,
 * design.md decision 5). `createBridgedDeps` builds the ENTIRE HostDeps
 * browser surface — storage driver, alarms, permissions, windows, tabs, the
 * adapter's tabs messaging and the badge applier — as typed proxies that
 * forward EVERY call over `runtime.sendMessage({ bridge: { … } })` to the
 * service-worker executor (`bridgeWorker.ts`, the exact-pair allowlist).
 *
 * The proxies are the typed seams the host already consumes (types.ts /
 * storage.ts / badge.ts), so `createHost` cannot tell the difference: the
 * offscreen bootstrap wires `createBridgedDeps()` into `createHost` exactly
 * like the background wires its chrome-backed slices. Nothing here touches
 * `chrome.*` — under the offscreen host only `runtime` exists.
 */

import type { TabsMessagingDep } from '../adapter/chromeAdapter'
import type { BadgeApplier } from '../lib/badge'
import type { StorageDriver } from '../lib/storage'
import type { AlarmsDep, PermissionsDep, TabsDep, WindowsDep } from './types'
import { BRIDGE_METHODS, type BridgeNamespace } from './bridgeWorker'

/** Envelope: every forwarded call rides this shape. */
export interface BridgeRequest {
  bridge: {
    namespace: string
    method: string
    args: unknown[]
  }
}

export interface BridgeOk {
  bridgeOk: true
  value: unknown
}

export interface BridgeError {
  bridgeOk: false
  code: 'unknown-method' | 'bridge-failed'
  message: string
}

export type BridgeReply = BridgeOk | BridgeError

export function isBridgeRequest(value: unknown): value is BridgeRequest {
  if (typeof value !== 'object' || value === null) return false
  const bridge = (value as { bridge?: unknown }).bridge
  if (typeof bridge !== 'object' || bridge === null) return false
  const { namespace, method, args } = bridge as { namespace?: unknown; method?: unknown; args?: unknown }
  return typeof namespace === 'string' && typeof method === 'string' && Array.isArray(args)
}

export function isBridgeReply(value: unknown): value is BridgeReply {
  if (typeof value !== 'object' || value === null) return false
  return (value as { bridgeOk?: unknown }).bridgeOk === true || (value as { bridgeOk?: unknown }).bridgeOk === false
}

/** The transport: `runtime.sendMessage` on the offscreen side. */
export type BridgeSend = (message: BridgeRequest) => Promise<unknown>

/** The reply said bridgeOk:false — the worker refused or the call failed. */
export class BridgeCallError extends Error {
  constructor(readonly code: BridgeError['code'], message: string) {
    super(message)
    this.name = 'BridgeCallError'
  }
}

async function callBridge(send: BridgeSend, namespace: BridgeNamespace, method: string, args: unknown[]): Promise<unknown> {
  const reply = await send({ bridge: { namespace, method, args } })
  if (!isBridgeReply(reply)) {
    throw new BridgeCallError('bridge-failed', `bridge: ${namespace}.${method} got no valid reply`)
  }
  if (!reply.bridgeOk) throw new BridgeCallError(reply.code, `bridge: ${namespace}.${method} failed: ${reply.message}`)
  return reply.value
}

export interface BridgedDeps {
  storageDriver: StorageDriver
  alarms: AlarmsDep
  permissions: PermissionsDep
  windows: WindowsDep
  tabs: TabsDep
  /** The chrome-backed PageAdapter's messaging slice, bridged. */
  tabsMessaging: TabsMessagingDep
  badge: BadgeApplier
}

/** The proxy surface as namespace.method strings — parity-checked against the allowlist in tests. */
export const BRIDGE_PROXY_SURFACE: ReadonlySet<string> = new Set(
  Object.entries(BRIDGE_METHODS).flatMap(([namespace, methods]) => methods.map((method) => `${namespace}.${method}`)),
)

export function createBridgedDeps(send: BridgeSend): BridgedDeps {
  const storageDriver: StorageDriver = {
    get: async <T>(key: string) => (await callBridge(send, 'storage', 'get', [key])) as T | undefined,
    set: async (key, value) => {
      await callBridge(send, 'storage', 'set', [key, value])
    },
    setMany: async (items) => {
      await callBridge(send, 'storage', 'setMany', [items])
    },
    remove: async (key) => {
      await callBridge(send, 'storage', 'remove', [key])
    },
  }

  const alarms: AlarmsDep = {
    create: (name, info) => callBridge(send, 'alarms', 'create', [name, info]),
    clear: async (name) => (await callBridge(send, 'alarms', 'clear', [name])) as boolean,
    // The heartbeat's alarm read (fix-offline-and-recorder-review design
    // decision 1) — forwarded like every other alarms.* call.
    get: async (name) => (await callBridge(send, 'alarms', 'get', [name])) as { name: string; scheduledTime: number } | undefined,
  }

  const permissions: PermissionsDep = {
    contains: async (request) => (await callBridge(send, 'permissions', 'contains', [request])) as boolean,
  }

  const windows: WindowsDep = {
    create: async (createData) => (await callBridge(send, 'windows', 'create', [createData])) as { id: number },
    getLastFocused: async () => (await callBridge(send, 'windows', 'getLastFocused', [])) as Awaited<ReturnType<NonNullable<WindowsDep['getLastFocused']>>>,
    get: async (windowId) => (await callBridge(send, 'windows', 'get', [windowId])) as { id: number },
    update: async (windowId, updateInfo) => callBridge(send, 'windows', 'update', [windowId, updateInfo]),
  }

  const tabs: TabsDep = {
    create: async (createData) => (await callBridge(send, 'tabs', 'create', [createData])) as { id: number },
    get: async (tabId) => (await callBridge(send, 'tabs', 'get', [tabId])) as { id: number; windowId: number },
  }

  const tabsMessaging: TabsMessagingDep = {
    create: async (createData) => (await callBridge(send, 'tabs', 'create', [createData])) as { id: number },
    get: async (tabId) => (await callBridge(send, 'tabs', 'get', [tabId])) as { id: number },
    remove: async (tabId) => {
      await callBridge(send, 'tabs', 'remove', [tabId])
    },
    sendMessage: async (tabId, message, options) =>
      callBridge(send, 'tabs', 'sendMessage', [tabId, message, options]),
  }

  const badge: BadgeApplier = {
    setBadgeText: async (details) => {
      await callBridge(send, 'badge', 'setBadgeText', [details])
    },
    setBadgeBackgroundColor: async (details) => {
      await callBridge(send, 'badge', 'setBadgeBackgroundColor', [details])
    },
    setTitle: async (details) => {
      await callBridge(send, 'badge', 'setTitle', [details])
    },
  }

  return { storageDriver, alarms, permissions, windows, tabs, tabsMessaging, badge }
}
