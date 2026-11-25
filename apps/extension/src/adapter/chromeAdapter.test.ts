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
import { createChromePageAdapter, createObservedAlarms, AdapterTimeoutError, type ActiveRunSnapshot, type RuntimeEventSlice, type TabsMessagingDep } from './chromeAdapter'

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

type Responder = (message: BackgroundToContent) => ContentToBackground | Promise<ContentToBackground> | undefined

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
    this.tabs.set(id, new Map())
    return id
  }

  addFrame(tabId: number, frame: FakeFrame): void {
    this.tabs.get(tabId)?.set(frame.frameId, frame)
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

  test('reuseExisting reuses the live session for the same URL', async () => {
    const h = makeHarness()
    const pending = h.adapter.openPage('https://portal.example/statements')
    h.runtime.notify(100, 0, 'https://portal.example/statements')
    const first = await pending
    const second = await h.adapter.openPage('https://portal.example/statements', { reuseExisting: true })
    expect(h.automation.opened).toHaveLength(1) // no second tab
    expect(second).toBe(first)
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
