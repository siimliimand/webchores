/**
 * The watch adapter surfaces (add-watch-workflows tasks 2.1/3.1 wiring):
 * the session's scoped multiplicity read (`read-rows` across frames) and the
 * adapter's seen-items port slot (default: the storage-backed device store;
 * null stages the SEEN_ITEMS_UNAVAILABLE refusal; tests inject a fake).
 */

import { describe, expect, test } from 'vitest'
import type { SeenItemsPort, SeenItemsSnapshot } from '@bwa/interpreter'
import type { AlarmsDep } from '../host/types'
import { createChromePageAdapter, createObservedAlarms, type ActiveRunSnapshot, type RuntimeEventSlice, type TabsMessagingDep } from './chromeAdapter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { loadWatchEntry, saveWatchEntry, storageSeenItems } from '../host/watchStore'

/* ------------------------------------------------------------------ */
/* Minimal messaging fakes (mirroring chromeAdapter.test.ts)           */
/* ------------------------------------------------------------------ */

type Reply = unknown

class FakeTabBus implements TabsMessagingDep {
  readonly sent: Array<{ tabId: number; frameId: number | undefined; type: string }> = []
  readonly tabs = new Map<number, Array<{ frameId: number; url: string; reply: Reply }>>()
  private nextTabId = 100

  openTab(): number {
    return this.nextTabId++
  }

  addFrame(tabId: number, frame: { frameId: number; url: string; reply: Reply }): void {
    const list = this.tabs.get(tabId) ?? []
    // A RE-ARMED frame replaces its earlier stub (tests stage the reply
    // after the session opened).
    const existing = list.findIndex((candidate) => candidate.frameId === frame.frameId)
    if (existing === -1) list.push(frame)
    else list[existing] = frame
    this.tabs.set(tabId, list)
  }

  async create(): Promise<{ id: number }> {
    return { id: this.openTab() }
  }

  async get(tabId: number): Promise<{ id: number }> {
    if (!this.tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`)
    return { id: tabId }
  }

  async remove(tabId: number): Promise<void> {
    this.tabs.delete(tabId)
  }

  async sendMessage(tabId: number, message: unknown, options?: { frameId?: number }): Promise<unknown> {
    const type = (message as { type?: string }).type ?? ''
    this.sent.push({ tabId, frameId: options?.frameId, type })
    const frames = this.tabs.get(tabId) ?? []
    const frame = options?.frameId !== undefined ? frames.find((candidate) => candidate.frameId === options.frameId) : frames[0]
    if (frame === undefined) throw new Error('Receiving end does not exist')
    if (typeof frame.reply === 'function') return (frame.reply as (message: unknown) => Reply)(message)
    return frame.reply
  }
}

class FakeRuntime implements RuntimeEventSlice {
  readonly listeners: Array<(message: unknown, sender: unknown) => void> = []
  onMessage = {
    addListener: (listener: (message: unknown, sender: unknown) => void) => {
      this.listeners.push(listener)
    },
  }
  notify(tabId: number, frameId: number, url: string): void {
    for (const listener of [...this.listeners]) {
      listener({ type: 'page-ready-notify', url }, { tab: { id: tabId }, frameId, url })
    }
  }
}

const fakeAlarms: AlarmsDep = {
  create: () => {},
  clear: async () => true,
  get: async () => undefined,
}

function makeAdapter(opts: { seenItems?: SeenItemsPort | null } = {}) {
  const bus = new FakeTabBus()
  const runtime = new FakeRuntime()
  const adapter = createChromePageAdapter({
    tabs: bus,
    runtime,
    alarms: createObservedAlarms(fakeAlarms),
    automation: {
      openTab: async () => bus.openTab(),
      forgetRun: async () => {},
      ensureAutomationWindow: async () => 5,
      raiseWindow: async () => true,
    },
    onStepCompleted: async () => {},
    readActiveRun: async (): Promise<ActiveRunSnapshot | null> => null,
    readRunCorrelation: async () => ({ runId: 'run-1', stepId: 's2' }),
    now: () => new Date('2026-12-10T08:00:00.000Z'),
    ...(opts.seenItems !== undefined ? { seenItems: opts.seenItems } : {}),
  })
  return { bus, runtime, adapter }
}

/** A live session over a PINNED tab (the one automation.openTab returns) with two registered frames. */
async function liveSession(opts: { seenItems?: SeenItemsPort | null } = {}) {
  const bus = new FakeTabBus()
  const runtime = new FakeRuntime()
  const tabId = bus.openTab() // the tab the adapter's automation.openTab will return
  bus.addFrame(tabId, { frameId: 0, url: 'https://portal.example/notices', reply: {} })
  bus.addFrame(tabId, { frameId: 1, url: 'https://portal.example/notices?frame=1', reply: {} })
  const adapter = createChromePageAdapter({
    tabs: bus,
    runtime,
    alarms: createObservedAlarms(fakeAlarms),
    automation: {
      openTab: async () => tabId,
      forgetRun: async () => {},
      ensureAutomationWindow: async () => 5,
      raiseWindow: async () => true,
    },
    onStepCompleted: async () => {},
    readActiveRun: async (): Promise<ActiveRunSnapshot | null> => null,
    readRunCorrelation: async () => ({ runId: 'run-1', stepId: 's2' }),
    now: () => new Date('2026-12-10T08:00:00.000Z'),
    ...(opts.seenItems !== undefined ? { seenItems: opts.seenItems } : {}),
  })
  const pending = adapter.openPage('https://portal.example/notices')
  runtime.notify(tabId, 0, 'https://portal.example/notices') // page-ready (both frames register)
  runtime.notify(tabId, 1, 'https://portal.example/notices?frame=1')
  const session = await pending
  return { bus, tabId, session, adapter }
}

/* ------------------------------------------------------------------ */
/* readRows                                                            */
/* ------------------------------------------------------------------ */

describe('ChromePageSession.readRows (add-watch-workflows task 2.2)', () => {
  test('sends read-rows and returns the TOP frame’s matched reply', async () => {
    const { bus, tabId, session } = await liveSession()
    bus.addFrame(tabId, { frameId: 0, url: 'https://portal.example/notices', reply: { type: 'read-rows-result', result: { matched: true, locatorIndex: 0, matchedLocator: 'css=li', rows: [{ text: 'top' }] } } })
    bus.addFrame(tabId, { frameId: 1, url: 'https://portal.example/notices?frame=1', reply: { type: 'read-rows-result', result: { matched: true, locatorIndex: 0, matchedLocator: 'css=li', rows: [{ text: 'frame-1' }] } } })

    const result = await session.readRows({ locators: ['css=li'], within: { role: 'list', containsText: 'Notices' } })
    expect(result).toEqual({ matched: true, locatorIndex: 0, matchedLocator: 'css=li', rows: [{ text: 'top' }] })
    const readRowsSent = bus.sent.filter((entry) => entry.type === 'read-rows')
    expect(readRowsSent).toHaveLength(2) // fanned out to both frames
  })

  test('a frame whose scope failed surfaces the scope outcome (the engine writes the broken-page failure)', async () => {
    const { bus, tabId, session } = await liveSession()
    bus.addFrame(tabId, { frameId: 0, url: 'https://portal.example/notices', reply: { type: 'read-rows-result', result: { matched: false, locatorIndex: null, matchedLocator: null, rows: [], scope: { kind: 'not-found', count: 0 } } } })

    const result = await session.readRows({ locators: ['css=li'] })
    expect(result.matched).toBe(false)
    expect(result.scope).toEqual({ kind: 'not-found', count: 0 })
    expect(result.rows).toEqual([])
  })

  test('columns ride the read-rows command and the cells come back (add-workflow-memory task 3.4)', async () => {
    const { bus, tabId, session } = await liveSession()
    const cells = { Name: 'Kettle' }
    const commands: unknown[] = []
    const reply = (message: unknown): Reply => {
      commands.push(message)
      return { type: 'read-rows-result', result: { matched: true, locatorIndex: 0, matchedLocator: 'css=li', rows: [{ text: 'Kettle', cells }] } }
    }
    bus.addFrame(tabId, { frameId: 0, url: 'https://portal.example/notices', reply })
    const columns = [{ name: 'Name', locators: ['role=heading'] }]
    const result = await session.readRows({ locators: ['css=li'] }, columns)
    expect(result.rows).toEqual([{ text: 'Kettle', cells }])
    expect(commands).toHaveLength(1)
    expect((commands[0] as { columns?: unknown }).columns).toEqual(columns)
  })

  test('no read-rows reply at all maps to a plain miss with empty rows', async () => {
    const { bus, tabId, session } = await liveSession()
    bus.addFrame(tabId, { frameId: 0, url: 'https://portal.example/notices', reply: { type: 'captcha-present-result', present: false } })

    const result = await session.readRows({ locators: ['css=li'] })
    expect(result).toEqual({ matched: false, locatorIndex: null, matchedLocator: null, rows: [] })
  })
})

/* ------------------------------------------------------------------ */
/* The seen-items port slot                                            */
/* ------------------------------------------------------------------ */

describe('the adapter’s seenItems port (add-watch-workflows tasks 2.1/3.1)', () => {
  test('defaults to the storage-backed device store; null stages SEEN_ITEMS_UNAVAILABLE; a fake passes through', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    await saveWatchEntry('wf', { fingerprint: 'fp', keys: ['k1', 'k2'], savedCopy: [{ text: 'one' }] })

    const defaulted = makeAdapter()
    expect(defaulted.adapter.seenItems).not.toBeNull()
    const snapshot: SeenItemsSnapshot = await (defaulted.adapter.seenItems as SeenItemsPort).load('wf')
    expect(snapshot).toEqual({ fingerprint: 'fp', items: [{ text: 'one' }] })
    const seen = await (defaulted.adapter.seenItems as SeenItemsPort).lookup('wf', ['k1', 'k3'])
    expect([...seen]).toEqual(['k1'])
    // An unknown workflow: nothing seen, no baseline.
    expect(await (defaulted.adapter.seenItems as SeenItemsPort).load('wf-other')).toEqual({ fingerprint: null, items: [] })

    expect(makeAdapter({ seenItems: null }).adapter.seenItems).toBeNull()
    const fake: SeenItemsPort = { load: async () => ({ fingerprint: null, items: [] }), lookup: async () => new Set() }
    expect(makeAdapter({ seenItems: fake }).adapter.seenItems).toBe(fake)
  })

  test('the storage port reads through the SAME store the host commits (empty entry = no baseline)', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    const port = storageSeenItems()
    expect(await port.load('wf-empty')).toEqual({ fingerprint: null, items: [] })
    expect([...await port.lookup('wf-empty', ['k'])]).toEqual([])
    await saveWatchEntry('wf-empty', { fingerprint: null, keys: [], savedCopy: [] })
    expect(await loadWatchEntry('wf-empty')).toEqual({ fingerprint: null, keys: [], savedCopy: [] })
  })
})
