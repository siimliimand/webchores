/**
 * The adapter ↔ runner event-delivery contract, proven END TO END (task 4.7):
 *
 * the REAL machine runs inside the REAL host over the REAL stores
 * (MemoryDriver) with the REAL chrome PageAdapter whose browser slices are
 * fakes — ONE shared tab universe for the adapter's messaging and the
 * window manager (as in the background, where both wrap `browser.tabs`) —
 * and the run completes WITHOUT a single manual `advanceActive` call. The
 * watchdog arms drive the pump: startRun executes the navigate, its settle
 * arms step 2's alarm, the arm wakes the pump, the pump delivers
 * `step-completed`, the assert executes, the run reaches `succeeded` and
 * frees the slot.
 */

import { describe, expect, test, vi } from 'vitest'
import { isRunResultOutboxEntry, loadActiveRun, loadResultOutbox, loadRunHistory, importWorkflow, setActiveVersion } from '../lib/stores'
import { MemoryDriver, getStorageDriver, setStorageDriver } from '../lib/storage'
import { FakeAlarms, FakeBadge, FakePermissions, FakeWindowsTabs, makeFetchDoc, makeDoc, portalOrigins, assertStep } from '../host/fakes'
import { createHost } from '../host'
import { createChromePageAdapter, createObservedAlarms, type RuntimeEventSlice, type TabsMessagingDep } from './chromeAdapter'
import { readActiveRunSnapshot, readRunCorrelation } from './runReaders'
import type { BackgroundToContent, ContentToBackground } from '../lib/protocol'
import type { SignInProbeCommand, SignInProbeReply } from '../content/inpageCore'

/* ------------------------------------------------------------------ */
/* One shared fake browser: window manager + adapter messaging          */
/* ------------------------------------------------------------------ */

class FakeFrame {
  constructor(
    readonly frameId: number,
    readonly url: string,
    readonly responder: (message: BackgroundToContent | SignInProbeCommand) => Promise<ContentToBackground | SignInProbeReply>,
  ) {}
}

class SharedTabs implements TabsMessagingDep {
  readonly frames = new Map<number, Map<number, FakeFrame>>()
  private readonly browser = new FakeWindowsTabs()

  get tabsDep(): import('../host/types').TabsDep {
    return this.browser.tabsDep
  }

  get windowsDep(): import('../host/types').WindowsDep {
    return this.browser.windowsDep
  }

  /** First tab id the fake hands out (deterministic for the fixtures). */
  firstTabId(): number {
    return 1
  }

  addFrame(tabId: number, frame: FakeFrame): void {
    const list = this.frames.get(tabId) ?? new Map()
    list.set(frame.frameId, frame)
    this.frames.set(tabId, list)
  }

  async create(createData: { windowId?: number; url?: string; active?: boolean }): Promise<{ id: number }> {
    return await this.browser.tabsDep.create(createData)
  }

  async get(tabId: number): Promise<{ id: number }> {
    const tab = await this.browser.tabsDep.get(tabId)
    return { id: tab.id }
  }

  async remove(tabId: number): Promise<void> {
    this.browser.closeTab(tabId)
    this.frames.delete(tabId)
  }

  async sendMessage(tabId: number, message: unknown, options?: { frameId?: number }): Promise<unknown> {
    const command = message as BackgroundToContent
    const list = this.frames.get(tabId)
    if (list === undefined) throw new Error('Receiving end does not exist')
    const frame = options?.frameId !== undefined ? list.get(options.frameId) : [...list.values()][0]
    if (frame === undefined) throw new Error('Receiving end does not exist')
    return await frame.responder(command)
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

/** A frame that answers like the fixture portal's statements page. */
function portalFrame(frameId: number, url: string): FakeFrame {
  return new FakeFrame(frameId, url, async (message) => {
    switch (message.type) {
      case 'resolve-locator':
        return { type: 'resolve-locator-result', matched: true, locatorIndex: 0, matchedLocator: message.locators[0] ?? '', frameUrl: url }
      case 'read-page':
        return { type: 'read-page-result', result: { matched: true, locatorIndex: 0, matchedLocator: message.target.locators[0] ?? null, text: 'Statements' }, frameUrl: url }
      case 'dispatch-event':
        return { type: 'dispatch-event-result', ok: true }
      case 'page-ready':
        return { type: 'page-ready-result', ready: true, url }
      case 'wait-for':
        return { type: 'wait-for-result', result: { met: true } }
      case 'is-captcha-present':
        return { type: 'captcha-present-result', present: false }
      default:
        throw new Error(`unexpected command ${(message as { type: string }).type}`)
    }
  })
}

const PORTAL_PAGE = 'https://portal.supplier.example/statements'

async function makeWiredHost(): Promise<{
  host: ReturnType<typeof createHost>
  tabs: SharedTabs
  runtime: FakeRuntime
  browser: FakeWindowsTabs
}> {
  setStorageDriver(new MemoryDriver())
  const tabs = new SharedTabs()
  const observed = createObservedAlarms(new FakeAlarms())
  const runtime = new FakeRuntime()

  const adapter = createChromePageAdapter({
    tabs,
    runtime,
    alarms: observed,
    automation: {
      openTab: (url, runId) => host.automation.openTab(url, runId),
      forgetRun: (runId) => host.automation.forgetRun(runId),
      ensureAutomationWindow: () => host.automation.ensureAutomationWindow(),
      raiseWindow: () => host.raiseWindow(),
      // As the background does, so the run's tab counts as its own when a pause ends.
      registerTab: async (runId, tabId) => {
        const registry = (await getStorageDriver().get<Array<{ runId: string; tabId: number }>>('automationTabs')) ?? []
        if (!registry.some((entry) => entry.tabId === tabId)) await getStorageDriver().set('automationTabs', [...registry, { runId, tabId }])
      },
    },
    onStepCompleted: () => host.advanceActive({ type: 'step-completed' }),
    readActiveRun: readActiveRunSnapshot,
    readRunCorrelation: readRunCorrelation,
    now: () => new Date(),
    delay: async () => {},
  })

  const host = createHost({
    adapter,
    now: () => new Date(),
    alarms: observed.alarms,
    permissions: new FakePermissions(portalOrigins(), []),
    windows: tabs.windowsDep,
    tabs: tabs.tabsDep,
    badge: new FakeBadge(),
  })
  return { host, tabs, runtime, browser: (tabs as unknown as { browser: FakeWindowsTabs }).browser }
}

describe('the real adapter drives a full run through the host (no manual deliveries)', () => {
  test('a two-step fetch workflow: navigate executes in startRun, the watchdog arm wakes the pump, the assert completes the run', async () => {
    const { host, tabs, runtime } = await makeWiredHost()
    const doc = makeFetchDoc('wf_pump', [assertStep()])
    await importWorkflow(doc)
    await setActiveVersion(doc.id, doc.version)

    // The page the run opens: the FIRST created tab carries the portal
    // frame, which announces itself before the run starts so openPage's
    // gate passes instantly.
    tabs.addFrame(tabs.firstTabId(), portalFrame(0, PORTAL_PAGE))
    runtime.notify(tabs.firstTabId(), 0, PORTAL_PAGE)

    const result = await host.runOnDemand(doc.id)
    expect(result.ok).toBe(true)
    const runId = result.ok ? result.runId : ''

    // The run completes WITHOUT any manual advanceActive: the navigate ran
    // in startRun, its settle armed the assert's watchdog, the arm woke the
    // pump, and the pump delivered step-completed.
    let record: Awaited<ReturnType<typeof loadRunHistory>>[number] | undefined
    for (let attempt = 0; attempt < 200; attempt++) {
      record = (await loadRunHistory()).find((entry) => entry.runId === runId)
      if (record !== undefined && (record.state.status === 'succeeded' || record.state.status === 'failed-and-notified')) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(record?.state.status).toBe('succeeded')
    expect(record?.state.log.map((entry) => entry.stepId)).toEqual(['s1', 's2'])
    expect(await loadActiveRun()).toBeNull()
  })

  test('a sign-in pause still ends waiting: the pump parks (no arm after a waiting settle)', async () => {
    const { host, tabs, runtime } = await makeWiredHost()
    const doc = makeDoc({
      id: 'wf_pump_wait',
      schema: '1.0',
      version: 1,
      name: 'Wait pump',
      kind: 'fetch',
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: {},
      steps: [
        {
          id: 's1',
          type: 'navigate',
          url: 'https://portal.supplier.example/statements',
          expect: { textVisible: 'Statements' },
          onFail: 'request_sign_in',
        },
      ],
    })
    await importWorkflow(doc)
    await setActiveVersion(doc.id, doc.version)

    // A frame whose waits NEVER meet but which DOES show a sign-in form:
    // the navigate fails → the signal gate passes → sign-in-requested.
    tabs.addFrame(
      tabs.firstTabId(),
      new FakeFrame(0, PORTAL_PAGE, async (message) => {
        switch (message.type) {
          case 'page-ready':
            return { type: 'page-ready-result', ready: true, url: PORTAL_PAGE }
          case 'wait-for':
            return { type: 'wait-for-result', result: { met: false } }
          case 'is-captcha-present':
            return { type: 'captcha-present-result', present: false }
          case 'has-sign-in-signal':
            return { type: 'sign-in-signal-result', present: true, detail: 'visible input[type=password]', url: PORTAL_PAGE }
          default:
            return { type: 'read-page-result', result: { matched: false, locatorIndex: null, matchedLocator: null, text: '' } }
        }
      }),
    )
    runtime.notify(tabs.firstTabId(), 0, PORTAL_PAGE)

    const result = await host.runOnDemand(doc.id)
    const runId = result.ok ? result.runId : ''
    const record = (await loadRunHistory()).find((entry) => entry.runId === runId)
    expect(record?.state.status).toBe('sign-in-requested')
    expect(await loadActiveRun()).toBeNull() // the wait released the slot
  })

  test('a MISSING sign-in signal ends the run BROKEN-PAGE failed-and-notified (task 6.1, end to end)', async () => {
    const { host, tabs, runtime } = await makeWiredHost()
    const doc = makeDoc({
      id: 'wf_pump_broken',
      schema: '1.0',
      version: 1,
      name: 'Broken pump',
      kind: 'fetch',
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: {},
      steps: [
        {
          id: 's1',
          type: 'navigate',
          url: 'https://portal.supplier.example/statements',
          expect: { textVisible: 'Statements' },
          onFail: 'request_sign_in',
        },
      ],
    })
    await importWorkflow(doc)
    await setActiveVersion(doc.id, doc.version)

    // Same unmet waits, but the probe answers ABSENT — the site is down, not
    // signed out: no sign-in request, a broken-page report instead.
    tabs.addFrame(
      tabs.firstTabId(),
      new FakeFrame(0, PORTAL_PAGE, async (message) => {
        switch (message.type) {
          case 'page-ready':
            return { type: 'page-ready-result', ready: true, url: PORTAL_PAGE }
          case 'wait-for':
            return { type: 'wait-for-result', result: { met: false } }
          case 'is-captcha-present':
            return { type: 'captcha-present-result', present: false }
          case 'has-sign-in-signal':
            return { type: 'sign-in-signal-result', present: false, url: PORTAL_PAGE }
          default:
            return { type: 'read-page-result', result: { matched: false, locatorIndex: null, matchedLocator: null, text: '' } }
        }
      }),
    )
    runtime.notify(tabs.firstTabId(), 0, PORTAL_PAGE)

    const result = await host.runOnDemand(doc.id)
    const runId = result.ok ? result.runId : ''
    const record = (await loadRunHistory()).find((entry) => entry.runId === runId)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.failure?.code).toBe('BROKEN_PAGE')
    expect(record?.state.failure?.message).toContain('no sign-in form')
    expect(await loadActiveRun()).toBeNull()
    // The broken-page report is recorded to the outbox like every terminal.
    const outbox = await loadResultOutbox()
    expect(outbox.some((entry) => isRunResultOutboxEntry(entry) && entry.runId === runId && entry.summary.status === 'failed-and-notified')).toBe(true)
  })
})

describe('a planned pause between items holds with the real step pump', () => {
  test('the next item does not open until the pause is over', async () => {
    const { host, tabs, runtime } = await makeWiredHost()
    const doc = makeFetchDoc('wf_pump_pause', [
      { id: 's2', type: 'loop', each: ['css=li'], maxIterations: 5, pause: { items: { unit: 'seconds', min: 1 } }, steps: ['s3'] },
      { id: 's3', type: 'wait_for', target: { locators: ['nth={{s2_item}}|css=li'] }, expect: { elementPresent: 'nth={{s2_item}}|css=li' } },
    ])
    await importWorkflow(doc)
    await setActiveVersion(doc.id, doc.version)

    const base = portalFrame(0, PORTAL_PAGE)
    tabs.addFrame(
      tabs.firstTabId(),
      new FakeFrame(0, PORTAL_PAGE, async (message) => {
        const reply = await base.responder(message)
        if (reply.type === 'read-page-result') return { ...reply, result: { ...reply.result, matchCount: 2 } }
        return reply
      }),
    )
    runtime.notify(tabs.firstTabId(), 0, PORTAL_PAGE)

    const started = Date.now()
    const result = await host.runOnDemand(doc.id)
    const runId = result.ok ? result.runId : ''

    let record: Awaited<ReturnType<typeof loadRunHistory>>[number] | undefined
    for (let attempt = 0; attempt < 600; attempt++) {
      record = (await loadRunHistory()).find((entry) => entry.runId === runId)
      if (record !== undefined) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(record?.state.status).toBe('succeeded')
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000)
  })
})

describe('"Go on now" with the real step pump', () => {
  test('a long pause holds the run, and ending it early lets the next item open', async () => {
    const { host, tabs, runtime } = await makeWiredHost()
    const doc = makeFetchDoc('wf_pump_go_on', [
      { id: 's2', type: 'loop', each: ['css=li'], maxIterations: 5, pause: { items: { unit: 'hours', min: 1 } }, steps: ['s3'] },
      { id: 's3', type: 'wait_for', target: { locators: ['nth={{s2_item}}|css=li'] }, expect: { elementPresent: 'nth={{s2_item}}|css=li' } },
    ])
    await importWorkflow(doc)
    await setActiveVersion(doc.id, doc.version)
    const base = portalFrame(0, PORTAL_PAGE)
    tabs.addFrame(
      tabs.firstTabId(),
      new FakeFrame(0, PORTAL_PAGE, async (message) => {
        const reply = await base.responder(message)
        return reply.type === 'read-page-result' ? { ...reply, result: { ...reply.result, matchCount: 2 } } : reply
      }),
    )
    runtime.notify(tabs.firstTabId(), 0, PORTAL_PAGE)

    const result = await host.runOnDemand(doc.id)
    const runId = result.ok ? result.runId : ''
    await vi.waitFor(async () => expect((await loadActiveRun())?.pause).toBeDefined())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await loadActiveRun())?.status).toBe('running') // still held

    expect(await host.goOnNow()).toBe(true)
    await vi.waitFor(async () => expect((await loadRunHistory()).find((entry) => entry.runId === runId)?.state.status).toBe('succeeded'))
  })
})
