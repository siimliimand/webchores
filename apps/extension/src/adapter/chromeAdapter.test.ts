/**
 * Chrome PageAdapter tests (task 4.7) over a fake `browser.tabs` messaging
 * bus with two fake frames:
 *
 * - multi-frame resolution with TOP-FRAME PREFERENCE (else the first frame
 *   that matched, in registry order);
 * - typed timeout outcomes at the command backstop (fake timers);
 * - page-ready GATING of openPage (spontaneous `page-ready-notify` and/or
 *   the `page-ready` probe; retry loop until the deadline);
 * - close() removing the tab and FORGETTING THE RUN;
 * - the first-navigate correlation gap (raw tab creation + late registry
 *   registration on the first watchdog arm);
 * - the step pump: arms drive `step-completed` deliveries, the log-length
 *   guard suppresses mid-step wakes, a terminal run stops the chain.
 */

import { describe, expect, test, vi } from 'vitest'
import type { AlarmsDep } from '../host/types'
import type { BackgroundToContent, ContentToBackground } from '../lib/protocol'
import type { SignInProbeCommand, SignInProbeReply } from '../content/inpageCore'
import type { SavePageCommand, SavePageReply } from '../content/inpageCore'
import { DOWNLOAD_SUBFOLDER } from './downloadsHooks'
import { createChromePageAdapter, createObservedAlarms, AdapterTimeoutError, type ActiveRunSnapshot, type RuntimeEventSlice, type TabsMessagingDep } from './chromeAdapter'

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

/** The frozen command set plus the additive sign-in probe (task 6.1) and the save_page command (task 7.7). */
type AdapterCommand = BackgroundToContent | SignInProbeCommand | SavePageCommand
type AdapterReply = ContentToBackground | SignInProbeReply | SavePageReply

type Responder = (message: AdapterCommand) => AdapterReply | Promise<AdapterReply> | undefined

class FakeFrame {
  constructor(
    readonly frameId: number,
    readonly url: string,
    readonly responder: Responder,
  ) {}
}

/** A per-tab bus: sendMessage delivers to THAT tab's frames only. */
class FakeTabBus implements TabsMessagingDep {
  readonly liveTabs = new Set<number>()
  readonly removed: number[] = []
  readonly created: Array<Record<string, unknown>> = []
  readonly sent: Array<{ tabId: number; frameId: number | undefined; type: string }> = []
  readonly tabs = new Map<number, Map<number, FakeFrame>>()
  private nextTabId = 100

  /** Opens a fake tab and returns its id (as chrome would). */
  openTab(): number {
    const id = this.nextTabId++
    this.liveTabs.add(id)
    // A tab's frame registrations survive the create (the content script
    // registers when the page loads) — never wipe a prepared tab.
    if (!this.tabs.has(id)) this.tabs.set(id, new Map())
    return id
  }

  addFrame(tabId: number, frame: FakeFrame): void {
    const list = this.tabs.get(tabId) ?? new Map()
    list.set(frame.frameId, frame)
    this.tabs.set(tabId, list)
  }

  async create(createData: { windowId?: number; url?: string; active?: boolean }): Promise<{ id: number }> {
    this.created.push({ ...createData })
    return { id: this.openTab() }
  }

  async get(tabId: number): Promise<{ id: number }> {
    if (!this.liveTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`)
    return { id: tabId }
  }

  async remove(tabId: number): Promise<void> {
    this.removed.push(tabId)
    this.liveTabs.delete(tabId)
    this.tabs.delete(tabId)
  }

  async sendMessage(tabId: number, message: unknown, options?: { frameId?: number }): Promise<unknown> {
    const command = message as BackgroundToContent
    this.sent.push({ tabId, frameId: options?.frameId, type: command.type })
    const tab = this.tabs.get(tabId)
    if (tab === undefined) throw new Error('Receiving end does not exist')
    const frame = options?.frameId !== undefined ? tab.get(options.frameId) : [...tab.values()][0]
    if (frame === undefined) throw new Error('Receiving end does not exist')
    const reply = await frame.responder(command)
    if (reply === undefined) return new Promise<never>(() => {}) // never replies (deadline territory)
    return reply
  }

  sentOf(type: string): Array<{ tabId: number; frameId: number | undefined }> {
    return this.sent.filter((entry) => entry.type === type).map(({ tabId, frameId }) => ({ tabId, frameId }))
  }
}

class FakeRuntime implements RuntimeEventSlice {
  readonly listeners: Array<(message: unknown, sender: unknown) => void> = []
  onMessage = {
    addListener: (listener: (message: unknown, sender: unknown) => void) => {
      this.listeners.push(listener)
    },
  }
  /** The content script posted `page-ready-notify`. */
  notify(tabId: number, frameId: number, url: string): void {
    for (const listener of [...this.listeners]) {
      listener({ type: 'page-ready-notify', url }, { tab: { id: tabId }, frameId, url })
    }
  }
}

class FakeAlarms implements AlarmsDep {
  readonly created = new Map<string, { when: number }>()
  create(name: string, info: { when: number }): void {
    this.created.set(name, { when: info.when })
  }
  async clear(name: string): Promise<boolean> {
    return this.created.delete(name)
  }
  /** The pending alarm lookup (required since the heartbeat reads it): the one-shot's `when` is its scheduledTime. */
  async get(name: string): Promise<{ name: string; scheduledTime: number } | undefined> {
    const found = this.created.get(name)
    return found === undefined ? undefined : { name, scheduledTime: found.when }
  }
}

interface HarnessDeps {
  correlation?: { runId: string; stepId: string } | null
  snapshots?: Array<ActiveRunSnapshot | null>
  pageReadyTimeoutMs?: number
  delay?: (ms: number) => Promise<void>
}

function makeHarness(opts: HarnessDeps = {}): {
  bus: FakeTabBus
  runtime: FakeRuntime
  observed: ReturnType<typeof createObservedAlarms>
  automation: {
    opened: Array<{ url: string; runId: string }>
    forgotten: string[]
    registerTab: ReturnType<typeof vi.fn>
    ensureAutomationWindow: ReturnType<typeof vi.fn>
  }
  readRunCorrelation: ReturnType<typeof vi.fn>
  readActiveRun: ReturnType<typeof vi.fn>
  onStepCompleted: ReturnType<typeof vi.fn>
  adapter: ReturnType<typeof createChromePageAdapter>
} {
  const bus = new FakeTabBus()
  const runtime = new FakeRuntime()
  const observed = createObservedAlarms(new FakeAlarms())
  // A queue of correlations; the LAST value sticks when the queue is drained
  // (matches a stable persisted run).
  const defaultCorrelation = opts.correlation === undefined ? { runId: 'run-1', stepId: 's2' } : opts.correlation
  const correlationQueue = [defaultCorrelation]
  const snapshotQueue = [...(opts.snapshots ?? [])]
  const automation = {
    opened: [] as Array<{ url: string; runId: string }>,
    forgotten: [] as string[],
    registerTab: vi.fn(async () => {}),
    ensureAutomationWindow: vi.fn(async () => 5),
  }
  const readRunCorrelation = vi.fn(async () => correlationQueue.shift() ?? defaultCorrelation)
  const readActiveRun = vi.fn(async () => snapshotQueue.shift() ?? null)
  const onStepCompleted = vi.fn(async () => {})

  const adapter = createChromePageAdapter({
    tabs: bus,
    runtime,
    alarms: observed,
    automation: {
      openTab: async (url, runId) => {
        automation.opened.push({ url, runId })
        return bus.openTab()
      },
      forgetRun: async (runId) => {
        automation.forgotten.push(runId)
      },
      ensureAutomationWindow: automation.ensureAutomationWindow,
      raiseWindow: async () => true,
      registerTab: automation.registerTab,
    },
    onStepCompleted,
    readActiveRun,
    readRunCorrelation,
    now: () => new Date(),
    delay: opts.delay ?? (async () => {}),
    ...(opts.pageReadyTimeoutMs !== undefined ? { pageReadyTimeoutMs: opts.pageReadyTimeoutMs } : {}),
  })

  return { bus, runtime, observed, automation, readRunCorrelation, readActiveRun, onStepCompleted, adapter }
}

/** A frame that answers everything (matching every locator with `text`). */
function matchingFrame(frameId: number, url: string, text: string): FakeFrame {
  return new FakeFrame(frameId, url, (message) => {
    switch (message.type) {
      case 'resolve-locator':
        return { type: 'resolve-locator-result', matched: true, locatorIndex: 0, matchedLocator: message.locators[0] ?? '', frameUrl: url }
      case 'read-page':
        return { type: 'read-page-result', result: { matched: true, locatorIndex: 0, matchedLocator: message.target.locators[0] ?? null, text }, frameUrl: url }
      case 'dispatch-event':
        return { type: 'dispatch-event-result', ok: true }
      case 'page-ready':
        return { type: 'page-ready-result', ready: true, url }
      case 'wait-for':
        return { type: 'wait-for-result', result: { met: false } }
      case 'is-captcha-present':
        return { type: 'captcha-present-result', present: false }
      default:
        return undefined
    }
  })
}

/** A frame answering ONLY the sign-in signal probe with a scripted outcome. */
function signalFrame(frameId: number, url: string, present: boolean, detail?: string): FakeFrame {
  return new FakeFrame(frameId, url, (message) => {
    if (message.type === 'has-sign-in-signal') {
      return { type: 'sign-in-signal-result', present, ...(present && detail !== undefined ? { detail } : {}), url }
    }
    return { type: 'page-ready-result', ready: true, url }
  })
}

/* ------------------------------------------------------------------ */
/* openPage: page-ready gating + correlation                           */
/* ------------------------------------------------------------------ */

describe('openPage', () => {
  test('waits for page-ready from the tab before returning the session (notify path)', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    expect(h.automation.opened).toEqual([{ url: 'https://portal.example/statements', runId: 'run-1' }])
    expect(session).not.toBeNull()
  })

  test('the page-ready probe is the backstop when no notify arrived yet', async () => {
    const h = makeHarness()
    const tabId = h.bus.openTab()
    h.bus.addFrame(tabId, matchingFrame(0, 'https://portal.example/statements', 'Statements'))
    // Wire automation.openTab to return the prepared tab (single flush).
    const adapter = createChromePageAdapter({
      tabs: h.bus,
      runtime: h.runtime,
      automation: {
        openTab: async () => tabId,
        forgetRun: async () => {},
        ensureAutomationWindow: async () => 5,
        raiseWindow: async () => true,
      },
      onStepCompleted: async () => {},
      readActiveRun: async () => null,
      readRunCorrelation: async () => ({ runId: 'run-1', stepId: 's2' }),
      now: () => new Date(),
      delay: async () => {},
    })
    const session = await adapter.openPage('https://portal.example/statements')
    expect(session).not.toBeNull()
    expect(h.bus.sentOf('page-ready').some((entry) => entry.frameId === 0)).toBe(true)
  })

  test('no page-ready within the deadline → typed timeout (retry loop, not a hang)', async () => {
    const h = makeHarness({ pageReadyTimeoutMs: 10 })
    await expect(h.adapter.openPage('https://portal.example/x')).rejects.toBeInstanceOf(AdapterTimeoutError)
    // It retried before giving up (probe attempts, not a single hang).
    expect(h.bus.sentOf('page-ready').length).toBeGreaterThanOrEqual(1)
  })

  test('a finished tab that no page answers in says where it ended, for the run to judge', async () => {
    const h = makeHarness({ pageReadyTimeoutMs: 10 })
    h.bus.get = async (tabId) => ({ id: tabId, status: 'complete' })
    await expect(h.adapter.openPage('https://portal.example/x')).rejects.toMatchObject({ name: 'PageNotReadableError', url: undefined })
  })

  test('the first navigate has no correlation: raw tab creation in the automation window + late registration on the first arm', async () => {
    const h = makeHarness({ correlation: null })
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    await pending
    expect(h.automation.opened).toHaveLength(0) // no runId to register with yet
    expect(h.automation.ensureAutomationWindow).toHaveBeenCalled()
    expect(h.bus.created).toEqual([{ windowId: 5, url: 'https://portal.example/statements', active: false }])

    // The run is persisted → its first watchdog arm carries the runId → the
    // pending tab is registered late.
    h.observed.alarms.create('step:run-1:s2', { when: 1 })
    await vi.waitFor(() => expect(h.automation.registerTab).toHaveBeenCalledWith('run-1', 100))
  })

  test('settleRunTab adopts the pending first-navigate tab without an alarm arm (fix regression: an on-demand first-step sign-in pause arms no expiry)', async () => {
    const h = makeHarness({ correlation: null })
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    await pending
    expect(h.automation.opened).toHaveLength(0) // parked as pending, like the real first navigate

    // The host finalizes the sign-in WAIT: no `signin-expire` alarm exists
    // to settle through (on-demand — no occurrence, no window), so the
    // adapter's direct surface must land the registration.
    await h.adapter.settleRunTab('run-1')
    expect(h.automation.registerTab).toHaveBeenCalledWith('run-1', 100)

    // Settled exactly once: a second call has nothing pending (no tab id).
    await h.adapter.settleRunTab('run-1')
    expect(h.automation.registerTab).toHaveBeenCalledTimes(1)
  })

  test('reuseExisting reuses the live session for the same URL', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const first = await pending
    const second = await h.adapter.openPage('https://portal.example/statements', { reuseExisting: true })
    expect(h.automation.opened).toHaveLength(1) // no second tab
    expect(second).toBe(first)
  })

  test('a navigate to another address loads it in the run\'s own tab: one run, one tab', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const first = await pending
    const loads: string[] = []
    Object.assign(h.bus, {
      update: async (tabId: number, update: { url: string }) => {
        loads.push(update.url)
        h.runtime.notify(tabId, 0, update.url)
      },
    })
    expect(await h.adapter.openPage('https://portal.example/item/1', { reuseExisting: true })).toBe(first)
    expect(await h.adapter.openPage('https://portal.example/item/2', { load: true })).toBe(first)
    expect(loads).toEqual(['https://portal.example/item/1', 'https://portal.example/item/2'])
    expect(h.automation.opened).toHaveLength(1) // no second tab
  })

  test('a resumed run leaves a sign-in page the user already passed in another tab', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/signin')
    const first = await pending
    let signedOut = true
    h.bus.addFrame(100, new FakeFrame(0, 'https://portal.example/signin', (message) => (message.type === 'has-sign-in-signal' ? { type: 'sign-in-signal-result', present: signedOut, url: 'https://portal.example/signin' } : undefined)))
    const loads: string[] = []
    Object.assign(h.bus, {
      update: async (tabId: number, update: { url: string }) => {
        loads.push(update.url)
        signedOut = false
        h.runtime.notify(tabId, 0, update.url)
      },
    })
    expect(await h.adapter.openPage('https://portal.example/statements', { reuseExisting: true })).toBe(first)
    expect(await h.adapter.openPage('https://portal.example/statements', { reuseExisting: true })).toBe(first)
    expect(loads).toEqual(['https://portal.example/statements']) // only while it showed the sign-in page
  })

  test('load: going back to an address loads it again in the same tab, also while the tab is between two pages', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const first = await pending
    const loads: string[] = []
    Object.assign(h.bus, {
      update: async (tabId: number, update: { url: string }) => {
        loads.push(update.url)
        h.runtime.notify(tabId, 0, update.url)
      },
    })
    expect(await h.adapter.openPage('https://portal.example/statements', { reuseExisting: true, load: true })).toBe(first)
    expect(loads).toEqual(['https://portal.example/statements'])
    expect(h.automation.opened).toHaveLength(1) // no second tab

    const sendMessage = h.bus.sendMessage.bind(h.bus)
    let silent = 2
    h.bus.addFrame(100, new FakeFrame(0, 'https://portal.example/item', (message) => (message.type === 'page-ready' ? { type: 'page-ready-result', ready: true, url: 'https://portal.example/item' } : undefined)))
    h.bus.sendMessage = async (...args: Parameters<typeof sendMessage>) => {
      if (silent-- > 0) throw new Error('Could not establish connection. Receiving end does not exist.')
      return sendMessage(...args)
    }
    expect(await first.currentUrl()).toBe('https://portal.example/item')
  })

  test('a NEW run never takes up the tab an earlier run of the same workflow left behind', async () => {
    let correlation: { runId: string; stepId: string } | null = null
    const h = makeHarness()
    h.readRunCorrelation.mockImplementation(async () => correlation)
    const open = async (tabId: number) => {
      const pending = h.adapter.openPage('https://portal.example/statements', { reuseExisting: true })
      h.runtime.notify(tabId, 0, 'https://portal.example/statements')
      return pending
    }
    const first = await open(100)
    // The first run, once persisted, finds its own tab again (resume) …
    correlation = { runId: 'run-1', stepId: 's1' }
    expect(await h.adapter.openPage('https://portal.example/statements', { reuseExisting: true })).toBe(first)
    // … the next run starts on a fresh page.
    correlation = null
    expect(await open(101)).not.toBe(first)
  })
})

/* ------------------------------------------------------------------ */
/* Multi-frame resolution + dispatch routing                           */
/* ------------------------------------------------------------------ */

describe('multi-frame resolution', () => {
  test('read prefers the TOP frame when both frames match', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 1, 'https://portal.example/iframe')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    h.bus.addFrame(100, matchingFrame(1, 'https://portal.example/iframe', 'CHILD'))
    h.bus.addFrame(100, matchingFrame(0, 'https://portal.example/statements', 'TOP'))

    const read = await session.read({ locators: ['text=Sign in'] })
    expect(read.matched).toBe(true)
    expect(read.text).toBe('TOP')
    // The fan-out went to BOTH frames individually (per-frame sendMessage).
    const reads = h.bus.sentOf('read-page')
    expect(reads.map((entry) => entry.frameId).sort()).toEqual([0, 1])
  })

  test('read falls back to the first frame that matched when the top frame misses', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    h.runtime.notify(100, 1, 'https://portal.example/iframe')
    const session = await pending
    // The TOP frame has neither element (a drifted page); only the child
    // frame still answers — with the SECOND locator.
    h.bus.addFrame(
      100,
      new FakeFrame(0, 'https://portal.example/statements', (message) => {
        if (message.type === 'read-page') {
          return { type: 'read-page-result', result: { matched: false, locatorIndex: null, matchedLocator: null, text: '' } }
        }
        return matchingFrame(0, 'https://portal.example/statements', 'TOP').responder(message)
      }),
    )
    h.bus.addFrame(
      100,
      new FakeFrame(1, 'https://portal.example/iframe', (message) => {
        if (message.type === 'read-page' && message.target.locators[1] === 'css=#child-thing') {
          return { type: 'read-page-result', result: { matched: true, locatorIndex: 1, matchedLocator: 'css=#child-thing', text: 'CHILD' }, frameUrl: 'https://portal.example/iframe' }
        }
        if (message.type === 'read-page') {
          return { type: 'read-page-result', result: { matched: false, locatorIndex: null, matchedLocator: null, text: '' } }
        }
        return matchingFrame(1, 'https://portal.example/iframe', 'CHILD').responder(message)
      }),
    )

    const read = await session.read({ locators: ['css=#top-only', 'css=#child-thing'] })
    expect(read.matched).toBe(true)
    expect(read.locatorIndex).toBe(1)
    expect(read.text).toBe('CHILD')
  })

  test('a read that matches nothing reports the miss', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    h.bus.addFrame(
      100,
      new FakeFrame(0, 'https://portal.example/statements', () => ({
        type: 'read-page-result',
        result: { matched: false, locatorIndex: null, matchedLocator: null, text: '' },
      })),
    )
    const read = await session.read({ locators: ['css=#nowhere'] })
    expect(read.matched).toBe(false)
    expect(read.locatorIndex).toBeNull()
  })

  test('dispatch goes to the frame whose reply matched', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    h.runtime.notify(100, 1, 'https://portal.example/iframe')
    const session = await pending
    // Top frame matches only the top locator; child frame only the child locator.
    h.bus.addFrame(
      100,
      new FakeFrame(0, 'https://portal.example/statements', (message) => {
        if (message.type === 'resolve-locator') {
          return message.locators[0] === 'text=Sign in'
            ? { type: 'resolve-locator-result', matched: true, locatorIndex: 0, matchedLocator: 'text=Sign in', frameUrl: 'https://portal.example/statements' }
            : { type: 'resolve-locator-result', matched: false, locatorIndex: null, matchedLocator: null }
        }
        return matchingFrame(0, 'https://portal.example/statements', 'TOP').responder(message)
      }),
    )
    h.bus.addFrame(
      100,
      new FakeFrame(1, 'https://portal.example/iframe', (message) => {
        if (message.type === 'resolve-locator') {
          return message.locators[0] === 'css=#child-only'
            ? { type: 'resolve-locator-result', matched: true, locatorIndex: 0, matchedLocator: 'css=#child-only', frameUrl: 'https://portal.example/iframe' }
            : { type: 'resolve-locator-result', matched: false, locatorIndex: null, matchedLocator: null }
        }
        return matchingFrame(1, 'https://portal.example/iframe', 'CHILD').responder(message)
      }),
    )

    // The top frame resolves the locator → the dispatch is targeted there.
    await session.dispatch('text=Sign in', { kind: 'click' })
    const dispatches = h.bus.sentOf('dispatch-event')
    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]?.frameId).toBe(0)

    // Only the child frame has the child locator → targeted there.
    await session.dispatch('css=#child-only', { kind: 'click' })
    const childDispatch = h.bus.sentOf('dispatch-event')[1]
    expect(childDispatch?.frameId).toBe(1)
  })

  test('dispatch throws when the locator matches no frame (page drift between read and act)', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    h.bus.addFrame(
      100,
      new FakeFrame(0, 'https://portal.example/statements', () => ({
        type: 'resolve-locator-result',
        matched: false,
        locatorIndex: null,
        matchedLocator: null,
      })),
    )
    await expect(session.dispatch('css=#gone', { kind: 'click' })).rejects.toThrow(/matched no frame/)
  })
})

/* ------------------------------------------------------------------ */
/* Command outcomes                                                    */
/* ------------------------------------------------------------------ */

describe('command outcomes', () => {
  test('currentUrl probes the top frame — no tabs permission anywhere', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/after-redirect')
    const session = await pending
    h.bus.addFrame(100, matchingFrame(0, 'https://portal.example/after-redirect', 'x'))
    await expect(session.currentUrl()).resolves.toBe('https://portal.example/after-redirect')
    expect(h.bus.sentOf('page-ready').every((entry) => entry.frameId === 0)).toBe(true)
  })

  test('currentUrl asks again when the page change leaves the first probe unanswered', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    const session = await pending
    h.bus.addFrame(100, matchingFrame(0, 'https://portal.example/next', 'x'))
    const sendMessage = h.bus.sendMessage.bind(h.bus)
    let empty = 1
    h.bus.sendMessage = async (...args: Parameters<typeof sendMessage>) => (empty-- > 0 ? undefined : sendMessage(...args))
    await expect(session.currentUrl()).resolves.toBe('https://portal.example/next')
  })

  test('waitFor maps the page timeout to a WaitOutcome', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    const session = await pending
    h.bus.addFrame(100, new FakeFrame(0, 'https://portal.example/x', () => ({ type: 'wait-for-result', result: { met: false } })))
    await expect(session.waitFor({ textVisible: 'Later' }, new Date(Date.now() + 50))).resolves.toEqual({ met: false })
  })

  test('waitFor passes the in-page deadline and returns a met outcome with the observed field', async () => {
    const h = makeHarness()
    const seen: string[] = []
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    const session = await pending
    h.bus.addFrame(
      100,
      new FakeFrame(0, 'https://portal.example/x', (message) => {
        if (message.type === 'wait-for') {
          seen.push(message.deadlineIso)
          return { type: 'wait-for-result', result: { met: true, observed: 'the-value' } }
        }
        return { type: 'page-ready-result', ready: true, url: 'https://portal.example/x' }
      }),
    )
    const outcome = await session.waitFor({ fieldEquals: 'the-value' }, new Date(Date.now() + 5_000))
    expect(outcome).toEqual({ met: true, observed: 'the-value' })
    expect(seen[0]).toBeDefined()
    expect(Date.now() - new Date(seen[0] ?? '').getTime()).toBeLessThan(5_000) // an ISO deadline was passed
  })

  test('a page change mid-wait does not end the wait: it goes on in the page that replaces it', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    const session = await pending
    let asked = 0
    h.bus.addFrame(
      100,
      new FakeFrame(0, 'https://portal.example/x', (message) => {
        if (message.type !== 'wait-for') return undefined
        asked += 1
        if (asked === 1) throw new Error('The message port closed before a response was received.')
        return { type: 'wait-for-result', result: { met: true } }
      }),
    )
    await expect(session.waitFor({ elementPresent: 'css=#next' }, new Date(Date.now() + 5_000))).resolves.toEqual({ met: true })
    expect(asked).toBe(2)
  })

  test('a short wait during a page change asks the new page, and reads as not there yet', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    const session = await pending
    let asked = 0
    h.bus.addFrame(
      100,
      new FakeFrame(0, 'https://portal.example/x', (message) => {
        if (message.type !== 'wait-for') return undefined
        asked += 1
        if (asked <= 2) throw new Error('The message port closed before a response was received.')
        return { type: 'wait-for-result', result: { met: false } }
      }),
    )
    // A slice of 0 ms: its deadline has passed before the page answers at all.
    await expect(session.waitFor({ elementPresent: 'beside=Job type' }, new Date(Date.now()))).resolves.toEqual({ met: false })
    expect(asked).toBe(3)
  })

  test('a frame that never replies → typed timeout at the command backstop', async () => {
    vi.useFakeTimers()
    try {
      const h = makeHarness()
      const pending = h.adapter.openPage('https://portal.example/x')
      h.runtime.notify(100, 0, 'https://portal.example/x')
      const session = await pending
      h.bus.addFrame(100, new FakeFrame(0, 'https://portal.example/x', () => undefined)) // never replies
      const assertion = expect(session.waitFor({ textVisible: 'Later' }, new Date(Date.now() + 60_000))).rejects.toBeInstanceOf(AdapterTimeoutError)
      await vi.advanceTimersByTimeAsync(70_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  test('isCaptchaPresent is true when ANY frame reports a captcha', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    h.runtime.notify(100, 1, 'https://portal.example/captcha-frame')
    const session = await pending
    h.bus.addFrame(100, matchingFrame(0, 'https://portal.example/x', 'top'))
    h.bus.addFrame(100, new FakeFrame(1, 'https://portal.example/captcha-frame', () => ({ type: 'captcha-present-result', present: true })))
    await expect(session.isCaptchaPresent()).resolves.toBe(true)
  })

  test('currentSession returns the live session and null once the tab is gone', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    await pending
    expect(await h.adapter.currentSession()).not.toBeNull()
    h.bus.liveTabs.clear()
    await expect(h.adapter.currentSession()).resolves.toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* close                                                               */
/* ------------------------------------------------------------------ */

describe('close', () => {
  test('closes the tab and forgets the run', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/x')
    h.runtime.notify(100, 0, 'https://portal.example/x')
    const session = await pending
    await session.close()
    expect(h.bus.removed).toEqual([100])
    expect(h.automation.forgotten).toEqual(['run-1'])
    // The tab is gone: no session, and a fresh openPage against the dead tab
    // context times out instead of hanging.
    await expect(h.adapter.currentSession()).resolves.toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* The sign-in signal probe (task 6.1) + the early-check probe (6.5)   */
/* ------------------------------------------------------------------ */

describe('the sign-in signal probe', () => {
  test('the session probe fans out to ALL frames; a signal in ANY frame counts, top frame preferred', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    h.runtime.notify(100, 1, 'https://portal.example/iframe')
    const session = await pending

    // Only the CHILD frame shows the form (an embedded sign-in iframe).
    h.bus.addFrame(100, signalFrame(0, 'https://portal.example/statements', false))
    h.bus.addFrame(100, signalFrame(1, 'https://portal.example/iframe', true, 'form iframe autocomplete="current-password"'))
    expect(await session.hasSignInSignal()).toEqual({ present: true, detail: 'form iframe autocomplete="current-password"' })

    // Both frames show a form: the TOP frame's signal wins.
    h.bus.addFrame(100, signalFrame(0, 'https://portal.example/statements', true, 'visible input[type=password]'))
    expect(await session.hasSignInSignal()).toEqual({ present: true, detail: 'visible input[type=password]' })

    // No frame shows one: honest absence.
    h.bus.addFrame(100, signalFrame(0, 'https://portal.example/statements', false))
    h.bus.addFrame(100, signalFrame(1, 'https://portal.example/iframe', false))
    expect(await session.hasSignInSignal()).toEqual({ present: false })
  })

  test('probeSignIn opens a THROWAWAY tab (no run registry), reports signal + expected text, and closeProbe removes it', async () => {
    const bus = new FakeTabBus()
    bus.openTab() // occupy the first id; tabs.create below hands out the next one
    const probeTab = 101
    bus.addFrame(
      probeTab,
      new FakeFrame(0, 'https://portal.example/signin', (message) => {
        if (message.type === 'has-sign-in-signal') {
          return { type: 'sign-in-signal-result', present: true, detail: 'visible input[type=password]', url: 'https://portal.example/signin' }
        }
        if (message.type === 'wait-for') {
          return { type: 'wait-for-result', result: { met: false } }
        }
        return { type: 'page-ready-result', ready: true, url: 'https://portal.example/signin' }
      }),
    )
    const runtime = new FakeRuntime()
    const probed = createChromePageAdapter({
      tabs: bus,
      runtime,
      automation: {
        openTab: async () => bus.openTab(),
        forgetRun: async () => {},
        ensureAutomationWindow: async () => 5,
        raiseWindow: async () => true,
      },
      onStepCompleted: async () => {},
      readActiveRun: async () => null,
      readRunCorrelation: async () => null,
      now: () => new Date(),
      delay: async () => {},
    }) as never as {
      probeSignIn(url: string, expected?: string): Promise<{ tabId: number; url: string; signal: { present: boolean; detail?: string }; expectedTextVisible: boolean | null }>
      closeProbe(tabId: number): Promise<void>
    }

    const result = await probed.probeSignIn('https://portal.example/signin', 'Sign in')
    expect(result.tabId).toBe(probeTab) // the raw tab create() handed out
    expect(result.signal).toEqual({ present: true, detail: 'visible input[type=password]' })
    expect(result.url).toBe('https://portal.example/signin')
    expect(result.expectedTextVisible).toBe(false) // the frame answers unmet
    // The probe tab is opened RAW in the automation window (tabs.create) —
    // never registered as a run tab (automation.openTab untouched).
    expect(bus.created).toEqual([{ windowId: 5, url: 'https://portal.example/signin', active: false }])

    await probed.closeProbe(result.tabId)
    expect(bus.removed).toEqual([probeTab])
  })

  test('onPageReady observes every content-script announce (the sign-in flow hooks in)', async () => {
    const seen: Array<{ tabId: number; url: string }> = []
    const h = makeHarness()
    // makeHarness wires its own adapter; a second one with the observer:
    const runtime = new FakeRuntime()
    createChromePageAdapter({
      tabs: h.bus,
      runtime,
      automation: {
        openTab: async () => h.bus.openTab(),
        forgetRun: async () => {},
        ensureAutomationWindow: async () => 5,
        raiseWindow: async () => true,
      },
      onStepCompleted: async () => {},
      readActiveRun: async () => null,
      readRunCorrelation: async () => null,
      onPageReady: (tabId, url) => {
        seen.push({ tabId, url })
      },
      now: () => new Date(),
      delay: async () => {},
    })
    runtime.notify(42, 0, 'https://portal.example/statements')
    expect(seen).toEqual([{ tabId: 42, url: 'https://portal.example/statements' }])
  })
})

/* ------------------------------------------------------------------ */
/* The step pump (adapter ↔ runner event delivery)                     */
/* ------------------------------------------------------------------ */

describe('the step pump', () => {
  test('arms drive step-completed deliveries: the loop chains steps until the run stops', async () => {
    const h = makeHarness({
      snapshots: [
        { runId: 'run-1', status: 'running', logLength: 1, stepIndex: 1 },
        { runId: 'run-1', status: 'running', logLength: 2, stepIndex: 2 },
        { runId: 'run-1', status: 'succeeded', logLength: 2, stepIndex: 3 },
      ],
    })
    // ONE arm starts the pump; the loop delivers step after step while the
    // persisted state keeps advancing, and the terminal snapshot stops it.
    h.observed.alarms.create('step:run-1:s2', { when: 1 })
    await vi.waitFor(() => expect(h.onStepCompleted).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(h.onStepCompleted).toHaveBeenCalledTimes(2) // terminal: nothing more

    // A stale arm afterwards is harmless.
    h.observed.alarms.create('step:run-1:s3', { when: 3 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(h.onStepCompleted).toHaveBeenCalledTimes(2)
  })

  test('the log-length guard suppresses a wake while the persisted state has not moved', async () => {
    const h = makeHarness({
      snapshots: [
        { runId: 'run-1', status: 'running', logLength: 3, stepIndex: 2 },
        { runId: 'run-1', status: 'running', logLength: 3, stepIndex: 2 }, // still executing step 2
        { runId: 'run-1', status: 'running', logLength: 3, stepIndex: 2 },
      ],
    })
    h.observed.alarms.create('step:run-1:s3', { when: 1 })
    await vi.waitFor(() => expect(h.onStepCompleted).toHaveBeenCalledTimes(1))
    // A second arm for the SAME step (mid-step settle of something else): suppressed.
    h.observed.alarms.create('step:run-1:s3', { when: 2 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(h.onStepCompleted).toHaveBeenCalledTimes(1)
  })

  test('a waiting settle parks the pump until the next arm (the resume path)', async () => {
    const h = makeHarness({
      snapshots: [
        { runId: 'run-2', status: 'running', logLength: 1, stepIndex: 1 },
        { runId: 'run-2', status: 'sign-in-requested', logLength: 1, stepIndex: 1 },
        { runId: 'run-2', status: 'running', logLength: 2, stepIndex: 2 },
      ],
    })
    h.observed.alarms.create('step:run-2:s2', { when: 1 })
    await vi.waitFor(() => expect(h.onStepCompleted).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(h.onStepCompleted).toHaveBeenCalledTimes(1) // waiting: no more deliveries
    // The user signs in → resume → the resumed step settles → its arm wakes the pump.
    h.observed.alarms.create('step:run-2:s3', { when: 2 })
    await vi.waitFor(() => expect(h.onStepCompleted).toHaveBeenCalledTimes(2))
  })
})

/* ------------------------------------------------------------------ */
/* capturePage (save_page, task 7.7)                                   */
/* ------------------------------------------------------------------ */

describe('capturePage', () => {
  /** A frame answering ONLY the save-page command with a scripted reply. */
  function savePageFrame(frameId: number, url: string, reply: SavePageReply | undefined): FakeFrame {
    return new FakeFrame(frameId, url, (message) => {
      if (message.type === 'save-page') return reply
      return { type: 'page-ready-result', ready: true, url }
    })
  }

  async function sessionWith(reply: SavePageReply | undefined) {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    h.bus.addFrame(100, savePageFrame(0, 'https://portal.example/statements', reply))
    return { h, session }
  }

  test('serializes the TOP frame and delivers the bytes to the attached saver', async () => {
    const html = '<html><body><h1>Snapshot</h1></body></html>'
    const { h, session } = await sessionWith({
      type: 'save-page-result',
      ok: true,
      kind: 'html',
      html,
      mime: 'text/html',
      stats: { stylesheetsInlined: 1, stylesheetsKept: 0, stylesheetsFailed: 0, importsSkipped: 0, imagesInlined: 2, imagesSkipped: 1, scriptsRemoved: 3, hiddenSkipped: 0, framesSkipped: 0 },
    })
    const saved: Array<{ name: string; text: string; mime: string }> = []
    h.adapter.attachPageCaptureSaver(async (name, bytes, mime) => {
      saved.push({ name, text: new TextDecoder().decode(bytes), mime })
      return { filename: `/home/u/Downloads/${name}`, downloadId: 7 }
    })

    const outcome = await session.capturePage({ kind: 'html', filename: 'statement.html' })

    // The serializer ran in the TOP frame only (ISOLATED world; no fan-out).
    expect(h.bus.sentOf('save-page').map((entry) => entry.frameId)).toEqual([0])
    // The adapter owns the subfolder (same discipline as the download hooks).
    expect(saved).toEqual([{ name: `${DOWNLOAD_SUBFOLDER}/statement.html`, text: html, mime: 'text/html;charset=utf-8' }])
    // A resolved outcome reports a file already on disk (decision 11) — and
    // maps the reply's exclusion counters into metadata.captureStats
    // (fix-save-page-visible-text task 1.3).
    expect(outcome).toEqual({
      ok: true,
      metadata: {
        filename: `/home/u/Downloads/${DOWNLOAD_SUBFOLDER}/statement.html`,
        mimeType: 'text/html;charset=utf-8',
        bytes: new TextEncoder().encode(html).length,
        captureStats: { scriptsRemoved: 3, hiddenSkipped: 0, framesSkipped: 0 },
      },
    })
  })

  test('the text kind saves with the text/plain mime and the serialized text', async () => {
    const { h, session } = await sessionWith({
      type: 'save-page-result',
      ok: true,
      kind: 'text',
      text: 'Statements\n\nMonth Amount',
      mime: 'text/plain',
      stats: { stylesheetsInlined: 0, stylesheetsKept: 0, stylesheetsFailed: 0, importsSkipped: 0, imagesInlined: 0, imagesSkipped: 0, scriptsRemoved: 4, hiddenSkipped: 3, framesSkipped: 1 },
    })
    const saved: Array<{ name: string; mime: string }> = []
    h.adapter.attachPageCaptureSaver(async (name, _bytes, mime) => {
      saved.push({ name, mime })
      return { filename: name, downloadId: 1 }
    })
    const outcome = await session.capturePage({ kind: 'text', filename: 'statement.txt' })
    expect(saved).toEqual([{ name: `${DOWNLOAD_SUBFOLDER}/statement.txt`, mime: 'text/plain;charset=utf-8' }])
    expect(outcome).toMatchObject({ ok: true, metadata: { captureStats: { scriptsRemoved: 4, hiddenSkipped: 3, framesSkipped: 1 } } })
  })

  test('no saver attached → cancelled before anything reaches the page', async () => {
    const { h, session } = await sessionWith({
      type: 'save-page-result',
      ok: true,
      kind: 'text',
      text: 'x',
      mime: 'text/plain',
      stats: { stylesheetsInlined: 0, stylesheetsKept: 0, stylesheetsFailed: 0, importsSkipped: 0, imagesInlined: 0, imagesSkipped: 0, scriptsRemoved: 0, hiddenSkipped: 0, framesSkipped: 0 },
    })
    const outcome = await session.capturePage({ kind: 'text', filename: 'page.txt' })
    expect(outcome).toMatchObject({ ok: false, reason: 'cancelled' })
    expect(h.bus.sentOf('save-page')).toEqual([])
  })

  test('a serializer error reply → interrupted naming the page-side error', async () => {
    const { h, session } = await sessionWith({ type: 'save-page-result', ok: false, error: 'serializing the page failed: boom' })
    h.adapter.attachPageCaptureSaver(async (name) => ({ filename: name, downloadId: 1 }))
    const outcome = await session.capturePage({ kind: 'html', filename: 'page.html' })
    expect(outcome).toMatchObject({ ok: false, reason: 'interrupted', message: expect.stringContaining('boom') })
  })

  test('no reply at all → interrupted at the command backstop (no deadline declared)', async () => {
    vi.useFakeTimers()
    try {
      const { h, session } = await sessionWith(undefined)
      h.adapter.attachPageCaptureSaver(async (name) => ({ filename: name, downloadId: 1 }))
      const outcomePromise = session.capturePage({ kind: 'html', filename: 'page.html' })
      const assertion = expect(outcomePromise).resolves.toMatchObject({ ok: false, reason: 'interrupted' })
      await vi.advanceTimersByTimeAsync(15_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  test('a step deadline the serialization misses → reason deadline', async () => {
    vi.useFakeTimers()
    try {
      const { h, session } = await sessionWith(undefined)
      h.adapter.attachPageCaptureSaver(async (name) => ({ filename: name, downloadId: 1 }))
      const outcomePromise = session.capturePage({ kind: 'html', filename: 'page.html', deadline: new Date(Date.now() + 5_000) })
      const assertion = expect(outcomePromise).resolves.toMatchObject({ ok: false, reason: 'deadline' })
      await vi.advanceTimersByTimeAsync(15_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  test('saver failures map by code: Chrome-side interruptions vs everything else', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    h.bus.addFrame(100, savePageFrame(0, 'https://portal.example/statements', { type: 'save-page-result', ok: true, kind: 'html', html: '<html></html>', mime: 'text/html', stats: { stylesheetsInlined: 0, stylesheetsKept: 0, stylesheetsFailed: 0, importsSkipped: 0, imagesInlined: 0, imagesSkipped: 0, scriptsRemoved: 0, hiddenSkipped: 0, framesSkipped: 0 } }))

    const interruptedError = new Error('download 3 was interrupted')
    ;(interruptedError as Error & { code?: string }).code = 'download-interrupted'
    h.adapter.attachPageCaptureSaver(async () => {
      throw interruptedError
    })
    expect(await session.capturePage({ kind: 'html', filename: 'a.html' })).toMatchObject({ ok: false, reason: 'interrupted' })

    const otherError = new Error('the optional "downloads" permission is not granted')
    ;(otherError as Error & { code?: string }).code = 'permission-missing'
    h.adapter.attachPageCaptureSaver(async () => {
      throw otherError
    })
    expect(await session.capturePage({ kind: 'html', filename: 'b.html' })).toMatchObject({ ok: false, reason: 'cancelled' })
  })

  test('both kinds map the reply stats into metadata.captureStats (fix-save-page-visible-text task 1.3)', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    h.adapter.attachPageCaptureSaver(async (name) => ({ filename: name, downloadId: 1 }))

    // html: only scriptsRemoved can be non-zero (the snapshot keeps every
    // element, so nothing is hidden-skipped or frame-skipped).
    h.bus.addFrame(100, savePageFrame(0, 'https://portal.example/statements', { type: 'save-page-result', ok: true, kind: 'html', html: '<html></html>', mime: 'text/html', stats: { stylesheetsInlined: 0, stylesheetsKept: 0, stylesheetsFailed: 0, importsSkipped: 0, imagesInlined: 0, imagesSkipped: 0, scriptsRemoved: 2, hiddenSkipped: 0, framesSkipped: 0 } }))
    expect(await session.capturePage({ kind: 'html', filename: 'a.html' })).toMatchObject({
      ok: true,
      metadata: { captureStats: { scriptsRemoved: 2, hiddenSkipped: 0, framesSkipped: 0 } },
    })

    // text: the exclusion counters are exactly what the step log explains
    // the size drop with (design decision 4).
    h.bus.addFrame(100, savePageFrame(0, 'https://portal.example/statements', { type: 'save-page-result', ok: true, kind: 'text', text: 'Statements\n\nMonth Amount', mime: 'text/plain', stats: { stylesheetsInlined: 0, stylesheetsKept: 0, stylesheetsFailed: 0, importsSkipped: 0, imagesInlined: 0, imagesSkipped: 0, scriptsRemoved: 4, hiddenSkipped: 3, framesSkipped: 1 } }))
    expect(await session.capturePage({ kind: 'text', filename: 'b.txt' })).toMatchObject({
      ok: true,
      metadata: { captureStats: { scriptsRemoved: 4, hiddenSkipped: 3, framesSkipped: 1 } },
    })
  })
})

/* ------------------------------------------------------------------ */
/* within-scope plumbing (harden-run-correctness: read forwards the     */
/* scope; dispatch re-resolves inside the last resolved container)      */
/* ------------------------------------------------------------------ */

describe('the within scope plumbing', () => {
  /** A frame that CAPTURES the commands it receives and answers reads/dispatches scripted. */
  function capturingFrame(frameId: number, url: string, received: unknown[], read: { matched: boolean; matchCount?: number; scope?: { kind: 'ambiguous' | 'not-found'; count: number } }): FakeFrame {
    return new FakeFrame(frameId, url, (message) => {
      received.push(message)
      if (message.type === 'read-page') {
        if (read.matched) {
          return {
            type: 'read-page-result',
            result: {
              matched: true,
              locatorIndex: 0,
              matchedLocator: message.target.locators[0] ?? null,
              text: 'OCTOBER',
              ...(read.matchCount !== undefined ? { matchCount: read.matchCount } : {}),
            },
            frameUrl: url,
          }
        }
        return {
          type: 'read-page-result',
          result: { matched: false, locatorIndex: null, matchedLocator: null, text: '', ...(read.scope !== undefined ? { scope: read.scope } : {}) },
          frameUrl: url,
        }
      }
      if (message.type === 'resolve-locator') {
        return { type: 'resolve-locator-result', matched: true, locatorIndex: 0, matchedLocator: message.locators[0] ?? '', frameUrl: url }
      }
      if (message.type === 'dispatch-event') return { type: 'dispatch-event-result', ok: true }
      return matchingFrame(frameId, url, 'OCTOBER').responder(message)
    })
  }

  async function sessionWith(read: { matched: boolean; matchCount?: number; scope?: { kind: 'ambiguous' | 'not-found'; count: number } }) {
    const h = makeHarness()
    const received: unknown[] = []
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const session = await pending
    h.bus.addFrame(100, capturingFrame(0, 'https://portal.example/statements', received, read))
    return { h, session, received }
  }

  test('read forwards the scope in the read-page command and returns matchCount + the result verbatim', async () => {
    const { session, received } = await sessionWith({ matched: true, matchCount: 1 })

    const result = await session.read({ locators: ['css=a'], within: { role: 'row', containsText: 'October 2026' } })

    expect(result.matched).toBe(true)
    expect(result.matchCount).toBe(1)
    const command = received.find((candidate) => (candidate as { type: string }).type === 'read-page') as
      | { target: { locators: string[]; within?: { role: string; containsText: string } } }
      | undefined
    expect(command?.target.within).toEqual({ role: 'row', containsText: 'October 2026' })
    expect(command?.target.locators).toEqual(['css=a'])
  })

  test('a refused payment button reaches the engine as its own error, with the name', async () => {
    const h = makeHarness()
    const url = 'https://portal.example/statements'
    const pending = h.adapter.openPage(url)
    h.runtime.notify(100, 0, url)
    const session = await pending
    h.bus.addFrame(
      100,
      new FakeFrame(0, url, (message) => {
        if (message.type === 'dispatch-event') return { type: 'dispatch-event-result', ok: false, error: 'refused', paymentButton: 'Pay now' }
        if (message.type === 'next-page') return { type: 'next-page-result', pagerSeen: true, nextFound: true, frameUrl: url, ...(message.act === 'click' ? { ok: false, paymentButton: 'Buy now' } : {}) }
        return matchingFrame(0, url, 'TOP').responder(message)
      }),
    )
    await expect(session.dispatch('css=button', { kind: 'click' })).rejects.toMatchObject({ name: 'PaymentButtonError', buttonName: 'Pay now' })
    await expect(session.openNextPage({ by: 'link', target: ['css=a.next'] }, 1)).rejects.toMatchObject({ name: 'PaymentButtonError', buttonName: 'Buy now' })
  })

  test('opening the next result page returns once the address changed (a page that needs 1.5 s)', async () => {
    const delays: number[] = []
    const h = makeHarness({ delay: async (ms) => void delays.push(ms) })
    const first = 'https://jobs.example/list?page=1'
    const pending = h.adapter.openPage(first)
    h.runtime.notify(100, 0, first)
    const session = await pending
    let url = first
    let probesAfterClick = -1
    h.bus.addFrame(
      100,
      new FakeFrame(0, first, (message) => {
        if (message.type === 'next-page') {
          if (message.act === 'click') probesAfterClick = 0
          return { type: 'next-page-result', pagerSeen: true, nextFound: true, frameUrl: first, ...(message.act === 'click' ? { ok: true } : {}) }
        }
        if (message.type === 'page-ready') {
          if (probesAfterClick >= 0) {
            probesAfterClick += 1
            if (probesAfterClick > 6) url = 'https://jobs.example/list?page=2'
          }
          return { type: 'page-ready-result', ready: true, url }
        }
        return matchingFrame(0, first, 'TOP').responder(message)
      }),
    )
    await session.openNextPage({ by: 'number', target: ['css=a.p'] }, 1)
    expect(await session.currentUrl()).toBe('https://jobs.example/list?page=2')
    expect(delays.filter((ms) => ms === 250).length).toBeGreaterThanOrEqual(5)
  })

  test('a pager that does nothing ends the wait, and the address is still the old one', async () => {
    const h = makeHarness()
    const first = 'https://jobs.example/list?page=1'
    const pending = h.adapter.openPage(first)
    h.runtime.notify(100, 0, first)
    const session = await pending
    h.bus.addFrame(
      100,
      new FakeFrame(0, first, (message) => {
        if (message.type === 'next-page') return { type: 'next-page-result', pagerSeen: true, nextFound: true, frameUrl: first, ...(message.act === 'click' ? { ok: true } : {}) }
        return matchingFrame(0, first, 'TOP').responder(message)
      }),
    )
    await session.openNextPage({ by: 'number', target: ['css=a.p'] }, 1)
    expect(await session.currentUrl()).toBe(first)
  })

  test('a scoped read that RESOLVED arms the follow-up dispatch: the scope rides resolve-locator + dispatch-event', async () => {
    const { h, session, received } = await sessionWith({ matched: true, matchCount: 1 })

    await session.read({ locators: ['css=a'], within: { role: 'row', containsText: 'October 2026' } })
    await session.dispatch('css=a', { kind: 'click' })

    // read-page carries the scope inside `target`; resolve-locator and
    // dispatch-event carry it top-level (the JSON-serialisable contract).
    const withScope = received.filter((candidate) => {
      const command = candidate as { type: string; within?: unknown; target?: { within?: unknown } }
      return command.within !== undefined || command.target?.within !== undefined
    }) as Array<{ type: string; within?: { role: string; containsText: string }; target?: { within?: { role: string; containsText: string } } }>
    expect(withScope.map((entry) => entry.type).sort()).toEqual(['dispatch-event', 'read-page', 'resolve-locator'].sort())
    for (const entry of withScope) {
      expect(entry.within ?? entry.target?.within).toEqual({ role: 'row', containsText: 'October 2026' })
    }
    // The dispatch went to the frame that matched (frame 0).
    expect(h.bus.sentOf('dispatch-event').map((entry) => entry.frameId)).toEqual([0])
  })

  test('an unscoped read clears the dispatch scope (legacy behaviour for unscoped targets)', async () => {
    const { session, received } = await sessionWith({ matched: true, matchCount: 3 })

    await session.read({ locators: ['css=a'], within: { role: 'row', containsText: 'October 2026' } })
    await session.read({ locators: ['css=b'] })
    await session.dispatch('css=b', { kind: 'click' })

    const dispatch = received.find((candidate) => (candidate as { type: string }).type === 'dispatch-event') as
      | { within?: { role: string } }
      | undefined
    expect(dispatch?.within).toBeUndefined()
  })

  test('a scope FAILURE (ambiguous/not-found) clears the dispatch scope — nothing dispatches scoped then', async () => {
    const { session, received } = await sessionWith({ matched: false, scope: { kind: 'ambiguous', count: 2 } })

    const result = await session.read({ locators: ['css=a'], within: { role: 'row', containsText: 'October 2026' } })
    expect(result.matched).toBe(false)
    // The scope outcome rides the ReadResult verbatim — the engine writes
    // the failure naming the scope.
    expect(result.scope).toEqual({ kind: 'ambiguous', count: 2 })

    await session.dispatch('css=a', { kind: 'click' })
    const dispatch = received.find((candidate) => (candidate as { type: string }).type === 'dispatch-event') as
      | { within?: { role: string } }
      | undefined
    expect(dispatch?.within).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Named tabs (tasks 4.2 and 4.5 of add-condition-paths-tabs-and-google-files) */
/* ------------------------------------------------------------------ */

describe('openTab / switchTab', () => {
  test('a second tab becomes the current one, a switch goes back without loading, and an unknown tab is null', async () => {
    const h = makeHarness()
    const first = h.adapter.openPage('https://portal.example/list')
    h.runtime.notify(100, 0, 'https://portal.example/list')
    const main = await first
    const second = h.adapter.openTab('Prices', 'https://portal.example/prices')
    h.runtime.notify(101, 0, 'https://portal.example/prices')
    const prices = await second
    expect(prices).not.toBe(main)
    expect(await h.adapter.currentSession()).toBe(prices)

    const back = await h.adapter.switchTab('main')
    expect(back).toBe(main)
    expect(await h.adapter.currentSession()).toBe(main)
    expect(h.automation.opened).toHaveLength(2) // the switch opened nothing

    expect(await h.adapter.switchTab('Nope')).toBeNull()
  })
})

describe('readLinkAddress (a click step with open: "address")', () => {
  test('asks the frame that matched, inside the scope of the last read, and clicks nothing', async () => {
    const url = 'https://portal.example/statements'
    const h = makeHarness()
    const received: Array<{ type: string; within?: unknown; locator?: string }> = []
    const pending = h.adapter.openPage(url)
    h.runtime.notify(100, 0, url)
    const session = await pending
    h.bus.addFrame(
      100,
      new FakeFrame(0, url, (message) => {
        received.push(message as { type: string })
        if ((message as { type: string }).type === 'link-address') return { type: 'link-address-result', address: 'https://portal.example/job/1' } as never
        return matchingFrame(0, url, 'OCTOBER').responder(message)
      }),
    )
    await session.read({ locators: ['css=a'], within: { role: 'row', containsText: 'October' } })

    expect(await session.readLinkAddress('css=a')).toBe('https://portal.example/job/1')
    expect(received.find((command) => command.type === 'link-address')).toMatchObject({ locator: 'css=a', within: { role: 'row', containsText: 'October' } })
    expect(received.some((command) => command.type === 'dispatch-event')).toBe(false)
  })
})
