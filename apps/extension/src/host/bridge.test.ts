/**
 * Runner-host messaging bridge tests (task 4.10, design decision 5): a
 * round-trip for one method per namespace over a FAKE runtime messaging
 * pair (the real `startBridgeWorker` on one side, the real
 * `createBridgedDeps` proxies on the other — no offscreen runner is booted),
 * the typed unknown-method error, and an exhaustive parity walk: every
 * method the proxies expose has an allowlist entry and vice versa.
 */

import { describe, expect, test } from 'vitest'
import { MemoryDriver } from '../lib/storage'
import { FakeAlarms, FakeBadge, FakePermissions, FakeWindowsTabs } from './fakes'
import { createBridgedDeps, BridgeCallError, type BridgeRequest } from './bridge'
import { BRIDGE_METHODS, startBridgeWorker, type BridgeWorkerRuntime } from './bridgeWorker'
import type { TabsMessagingDep } from '../adapter/chromeAdapter'

/* ------------------------------------------------------------------ */
/* Fake runtime messaging pair (offscreen side ⇄ SW side)              */
/* ------------------------------------------------------------------ */

function makeFakeRuntimePair(): {
  swListeners: Array<(message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void>
  sendFromOffscreen: (message: unknown) => Promise<unknown>
} {
  const swListeners: Array<(message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void> = []
  const sendFromOffscreen = (message: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (swListeners.length === 0) {
        reject(new Error('Receiving end does not exist'))
        return
      }
      let settled = false
      for (const listener of [...swListeners]) {
        listener(
          message,
          {},
          (reply?: unknown) => {
            if (!settled) {
              settled = true
              resolve(reply)
            }
          },
        )
      }
    })
  return { swListeners, sendFromOffscreen }
}

class FakeWorkerRuntime implements BridgeWorkerRuntime {
  readonly listeners: Array<(message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void> = []
  onMessage = {
    addListener: (listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void) => {
      this.listeners.push(listener)
    },
  }
}

const noFrameTabsMessaging: TabsMessagingDep = {
  create: async () => {
    throw new Error('unused')
  },
  get: async () => {
    throw new Error('unused')
  },
  remove: async () => {},
  sendMessage: async () => {
    throw new Error('no frames in this fake')
  },
}

interface BridgeHarness {
  bridged: ReturnType<typeof createBridgedDeps>
  driver: MemoryDriver
  alarms: FakeAlarms
  browser: FakeWindowsTabs
  badge: FakeBadge
  sendFromOffscreen: (message: unknown) => Promise<unknown>
}

/** Real worker + real proxies over a fake runtime pair. */
function makeBridge(opts: { withBadge?: boolean } = {}): BridgeHarness {
  const pair = makeFakeRuntimePair()
  const workerRuntime = new FakeWorkerRuntime()
  const driver = new MemoryDriver()
  const alarms = new FakeAlarms()
  const browser = new FakeWindowsTabs()
  const badge = new FakeBadge()
  startBridgeWorker({
    runtime: workerRuntime,
    storage: driver,
    alarms,
    permissions: new FakePermissions(['*://*.portal.supplier.example/*'], ['downloads']),
    windows: browser.windowsDep,
    tabs: { ...browser.tabsDep, remove: noFrameTabsMessaging.remove, sendMessage: noFrameTabsMessaging.sendMessage },
    ...(opts.withBadge === false ? {} : { badge }),
  })
  pair.swListeners.push((message, sender, sendResponse) => {
    for (const listener of [...workerRuntime.listeners]) listener(message, sender, (reply?: unknown) => sendResponse(reply))
  })
  return {
    bridged: createBridgedDeps(pair.sendFromOffscreen),
    driver,
    alarms,
    browser,
    badge,
    sendFromOffscreen: pair.sendFromOffscreen,
  }
}

describe('bridge round-trips (one method per namespace)', () => {
  test('storage: set then get over the bridge lands in the SW-side driver', async () => {
    const h = makeBridge()
    await h.bridged.storageDriver.set('key', { a: 1 })
    expect(await h.driver.get('key')).toEqual({ a: 1 }) // really in the SW-side driver
    await expect(h.bridged.storageDriver.get('key')).resolves.toEqual({ a: 1 })
    await h.bridged.storageDriver.remove('key')
    await expect(h.bridged.storageDriver.get('key')).resolves.toBeUndefined()
  })

  test('alarms: create registers on the SW-side alarms, clear forgets it', async () => {
    const h = makeBridge()
    await h.bridged.alarms.create('step:r1:s1', { when: 123 })
    expect(h.alarms.created.get('step:r1:s1')).toEqual({ when: 123 })
    await expect(h.bridged.alarms.clear('step:r1:s1')).resolves.toBe(true)
    await expect(h.bridged.alarms.clear('step:r1:missing')).resolves.toBe(false)
  })

  test('tabs: create + get through the allowlist', async () => {
    const h = makeBridge()
    const created = await h.bridged.tabs.create({ url: 'https://portal.example/x', active: false })
    expect(created.id).toBeGreaterThan(0)
    expect(h.browser.createdTabs).toEqual([{ url: 'https://portal.example/x', active: false }])
    await expect(h.bridged.tabs.get(created.id)).resolves.toMatchObject({ id: created.id })
  })

  test('windows: create + update focus the fake window', async () => {
    const h = makeBridge()
    const created = await h.bridged.windows.create({ focused: false, type: 'normal', url: 'about:blank' })
    expect(created.id).toBeGreaterThan(0)
    await expect(h.bridged.windows.update(created.id, { focused: true, state: 'normal' })).resolves.toBeDefined()
    await expect(h.bridged.windows.getLastFocused?.()).resolves.toEqual({})
    expect(h.browser.updates).toHaveLength(1)
    await expect(h.bridged.windows.get(created.id)).resolves.toMatchObject({ id: created.id })
  })

  test('permissions: contains answers from the SW grant list', async () => {
    const h = makeBridge()
    await expect(h.bridged.permissions.contains({ permissions: ['downloads'] })).resolves.toBe(true)
    await expect(h.bridged.permissions.contains({ permissions: ['downloads', 'debugger'] })).resolves.toBe(false)
  })

  test('badge: setBadgeText reaches the real applier', async () => {
    const h = makeBridge()
    await h.bridged.badge.setBadgeText({ text: '▶' })
    expect(h.badge.texts).toEqual(['▶'])
    expect(h.badge.current.text).toBe('▶')
  })

  test('tabs.sendMessage across the bridge surfaces the tab error honestly', async () => {
    const h = makeBridge()
    const created = await h.bridged.tabs.create({ url: 'https://portal.example/x' })
    // The adapter's messaging slice is bridged too (the offscreen adapter's
    // page commands would ride this); with no frames the error propagates.
    await expect(h.bridged.tabsMessaging.sendMessage(created.id, { type: 'page-ready', runId: 'r', stepId: 's' }, { frameId: 0 })).rejects.toThrow(/no frames/)
  })
})

describe('bridge failures', () => {
  test('an unknown namespace.method is a typed error, never a dynamic dispatch', async () => {
    const h = makeBridge()
    const evil: BridgeRequest = { bridge: { namespace: 'storage', method: 'dropEverything', args: [] } }
    await expect(h.sendFromOffscreen(evil)).resolves.toMatchObject({ bridgeOk: false, code: 'unknown-method' })

    const foreign: BridgeRequest = { bridge: { namespace: 'chrome', method: 'runtime', args: [] } }
    await expect(h.sendFromOffscreen(foreign)).resolves.toMatchObject({ bridgeOk: false, code: 'unknown-method' })
  })

  test('a failing call (bad arguments) arrives as a typed BridgeCallError through the proxy', async () => {
    const h = makeBridge()
    await expect(h.bridged.storageDriver.get(42 as unknown as string)).rejects.toBeInstanceOf(BridgeCallError)
  })

  test('a missing badge applier is a typed error, not a silent drop', async () => {
    const pair = makeFakeRuntimePair()
    const workerRuntime = new FakeWorkerRuntime()
    startBridgeWorker({
      runtime: workerRuntime,
      storage: new MemoryDriver(),
      alarms: new FakeAlarms(),
      permissions: new FakePermissions([], []),
      windows: new FakeWindowsTabs().windowsDep,
      tabs: { ...new FakeWindowsTabs().tabsDep, remove: noFrameTabsMessaging.remove, sendMessage: noFrameTabsMessaging.sendMessage },
      // no badge
    })
    pair.swListeners.push((message, sender, sendResponse) => {
      for (const listener of [...workerRuntime.listeners]) listener(message, sender, (reply?: unknown) => sendResponse(reply))
    })
    const bridged = createBridgedDeps(pair.sendFromOffscreen)
    await expect(bridged.badge.setBadgeText({ text: 'x' })).rejects.toThrow(/no badge applier/)
  })
})

/* ------------------------------------------------------------------ */
/* Allowlist exhaustiveness                                            */
/* ------------------------------------------------------------------ */

describe('allowlist parity', () => {
  test('every method the bridge proxies expose has an allowlist entry — and every allowlist entry is exposed', async () => {
    const h = makeBridge()
    const exposed = new Set<string>()
    const groups: Array<[string, object]> = [
      ['storage', h.bridged.storageDriver],
      ['alarms', h.bridged.alarms],
      ['permissions', h.bridged.permissions],
      ['windows', h.bridged.windows],
      ['tabs', h.bridged.tabs],
      ['tabsMessaging', h.bridged.tabsMessaging],
      ['badge', h.bridged.badge],
    ]
    for (const [namespaceLabel, group] of groups) {
      const namespace = namespaceLabel === 'tabsMessaging' ? 'tabs' : namespaceLabel
      for (const [method, value] of Object.entries(group)) {
        if (typeof value === 'function') exposed.add(`${namespace}.${method}`)
      }
    }
    for (const pair of exposed) {
      const [namespace, method] = pair.split('.')
      expect(
        ((BRIDGE_METHODS as Record<string, readonly string[]>)[namespace ?? ''] ?? []).includes(method ?? ''),
        `proxy exposes "${pair}" but the allowlist does not`,
      ).toBe(true)
    }
    for (const [namespace, methods] of Object.entries(BRIDGE_METHODS)) {
      for (const method of methods) {
        expect(exposed.has(`${namespace}.${method}`), `allowlist has "${namespace}.${method}" but no proxy exposes it`).toBe(true)
      }
    }
  })

  test('the allowlist table is exactly the documented surface (19 pairs)', () => {
    // add-watch-workflows: storage gained `setMany` (the seen-items commit's
    // one multi-key write rides the bridge like every other storage call).
    const total = Object.values(BRIDGE_METHODS).reduce((sum, methods) => sum + methods.length, 0)
    expect(total).toBe(19)
  })
})
