/**
 * Hand-rolled fakes for the runner-host unit tests (tasks 4.5–4.11).
 *
 * The Host runs against the REAL stores over MemoryDriver, the REAL machine
 * over FakePageAdapter, and these tiny fakes for the browser seams the host
 * cannot reach in Node: chrome.alarms, chrome.permissions.contains,
 * chrome.windows/tabs and chrome.action (the badge applier). Every fake
 * records the calls tests assert on.
 */

import { FakeClock, FakePageAdapter, type FakePageScript, type PageAdapter } from '@bwa/interpreter'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import type { BadgeApplier } from '../lib/badge'
import type { BadgeState } from '../lib/protocol'
import type { QueueEntry } from '../lib/stores'
import { importWorkflow, setActiveVersion } from '../lib/stores'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { makeQueueEntry } from './queue'
import { newRunId } from './ids'
import { createHost, type AlarmsDep, type Host, type PermissionsDep, type TabsDep, type WindowsDep } from './index'
import type { AutomationWindowManager } from './windowManager'

/* ------------------------------------------------------------------ */
/* Alarms                                                              */
/* ------------------------------------------------------------------ */

export class FakeAlarms implements AlarmsDep {
  readonly created = new Map<string, { when?: number; periodInMinutes?: number }>()
  readonly cleared: string[] = []
  /**
   * The pending alarm's next fire instant per name — what chrome.alarms.get
   * would report as `scheduledTime`: the one-shot's `when`, else (a periodic
   * like the heartbeat) creation + period, approximated at create time.
   */
  private readonly scheduledAt = new Map<string, number>()

  create(name: string, info: { when?: number; periodInMinutes?: number }): void {
    this.created.set(name, { ...info })
    this.scheduledAt.set(name, info.when ?? Date.now() + (info.periodInMinutes ?? 0) * 60_000)
  }

  async clear(name: string): Promise<boolean> {
    this.cleared.push(name)
    const removed = this.created.delete(name)
    this.scheduledAt.delete(name)
    return removed
  }

  /** chrome.alarms.get: the pending alarm with this name, if any (the arm-if-absent debounce + the heartbeat's alarm read). */
  async get(name: string): Promise<{ name: string; scheduledTime: number } | undefined> {
    const found = this.created.get(name)
    if (found === undefined) return undefined
    return { name, scheduledTime: this.scheduledAt.get(name) ?? found.when ?? 0 }
  }

  /** The watchdog deadline armed for a run/step, if any. */
  when(runId: string, stepId: string): number | undefined {
    return this.created.get(`step:${runId}:${stepId}`)?.when
  }
}

/* ------------------------------------------------------------------ */
/* Permissions                                                         */
/* ------------------------------------------------------------------ */

export class FakePermissions implements PermissionsDep {
  constructor(
    private readonly grantedOrigins: string[] = [],
    private readonly grantedPermissions: string[] = [],
  ) {}

  async contains(request: { origins?: string[]; permissions?: string[] }): Promise<boolean> {
    // chrome.permissions.contains: true only when EVERYTHING requested is granted.
    const origins = request.origins ?? []
    const permissions = request.permissions ?? []
    return (
      origins.every((origin) => this.grantedOrigins.includes(origin)) &&
      permissions.every((permission) => this.grantedPermissions.includes(permission))
    )
  }
}

/* ------------------------------------------------------------------ */
/* Windows + tabs                                                      */
/* ------------------------------------------------------------------ */

interface FakeWindow {
  id: number
  focused: boolean
  state: string
}

interface FakeTab {
  id: number
  windowId: number
  url: string
}

export class FakeWindowsTabs {
  readonly windows = new Map<number, FakeWindow>()
  readonly tabs = new Map<number, FakeTab>()
  readonly createdWindows: Array<{ focused?: boolean; type?: string; url?: string; left?: number; top?: number; width?: number; height?: number }> = []
  /** The window the user is in; undefined when Chrome names no size. */
  lastFocused: { left?: number; top?: number; width?: number; height?: number } = {}
  readonly createdTabs: Array<{ windowId?: number; url?: string; active?: boolean }> = []
  readonly updates: Array<{ windowId: number; updateInfo: { focused?: boolean; state?: string } }> = []
  private nextWindowId = 1
  private nextTabId = 1

  readonly windowsDep: WindowsDep = {
    getLastFocused: async () => this.lastFocused,
    create: async (createData) => {
      this.createdWindows.push({ ...createData })
      const id = this.nextWindowId++
      this.windows.set(id, { id, focused: createData.focused ?? false, state: 'normal' })
      return { id }
    },
    get: async (windowId) => {
      const found = this.windows.get(windowId)
      if (found === undefined) throw new Error(`No window with id: ${windowId}.`)
      return { id: found.id }
    },
    update: async (windowId, updateInfo) => {
      const found = this.windows.get(windowId)
      if (found === undefined) throw new Error(`No window with id: ${windowId}.`)
      this.updates.push({ windowId, updateInfo: { ...updateInfo } })
      if (updateInfo.focused !== undefined) found.focused = updateInfo.focused
      if (updateInfo.state !== undefined) found.state = updateInfo.state
      return { id: windowId }
    },
  }

  readonly tabsDep: TabsDep = {
    create: async (createData) => {
      this.createdTabs.push({ ...createData })
      const id = this.nextTabId++
      const windowId = createData.windowId ?? 0
      this.tabs.set(id, { id, windowId, url: createData.url ?? '' })
      return { id }
    },
    get: async (tabId) => {
      const found = this.tabs.get(tabId)
      if (found === undefined) throw new Error(`No tab with id: ${tabId}.`)
      return { id: found.id, windowId: found.windowId }
    },
    // The sign-in flow closes a waiting run's tab when its late window
    // expires (task 6.4).
    remove: async (tabId) => {
      this.tabs.delete(tabId)
    },
    update: async (tabId, updateInfo) => {
      if (!this.tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}.`)
      this.tabUpdates.push({ tabId, updateInfo: { ...updateInfo } })
    },
  }

  /** Every `tabs.update` call (task 4.3: activating a tab inside the window). */
  readonly tabUpdates: Array<{ tabId: number; updateInfo: { active?: boolean } }> = []

  /** Test helper: the user/browser closed a tab (chrome removes it, then fires onRemoved). */
  closeTab(tabId: number): void {
    this.tabs.delete(tabId)
  }

  /** Test helper: the user closed the whole automation window. */
  closeWindow(windowId: number): void {
    this.windows.delete(windowId)
  }
}

/* ------------------------------------------------------------------ */
/* Power (keep-awake, task 5.3)                                        */
/* ------------------------------------------------------------------ */

/** Records the chrome.power request/release call sequence, in order. */
export class FakePower {
  readonly calls: Array<'request' | 'release'> = []

  readonly dep = {
    requestKeepAwake: (): void => {
      this.calls.push('request')
    },
    releaseKeepAwake: (): void => {
      this.calls.push('release')
    },
  }

  /** The sequence, for `expect(...).toEqual(['request', 'release', …])`. */
  get sequence(): string[] {
    return this.calls
  }
}

/* ------------------------------------------------------------------ */
/* Badge applier                                                       */
/* ------------------------------------------------------------------ */
export class FakeBadge implements BadgeApplier {
  /** The badge as the LAST applyBadge left it. */
  current: BadgeState = { text: null, color: null, title: null }
  /** Every setBadgeText call, in order (one per recompute). */
  readonly texts: string[] = []

  async setBadgeText(details: { text: string }): Promise<void> {
    this.current = { ...this.current, text: details.text === '' ? null : details.text }
    this.texts.push(details.text)
  }

  async setBadgeBackgroundColor(details: { color: string }): Promise<void> {
    this.current = { ...this.current, color: details.color }
  }

  async setTitle(details: { title: string }): Promise<void> {
    this.current = { ...this.current, title: details.title }
  }
}

/* ------------------------------------------------------------------ */
/* Documents                                                           */
/* ------------------------------------------------------------------ */

/** Build a VALID workflow document through the one validator. */
export function makeDoc(raw: Record<string, unknown>): WorkflowDocument {
  const result = validateWorkflow(raw)
  if (!result.ok) {
    throw new Error(
      `fixture doc must validate: ${result.errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`).join('; ')}`,
    )
  }
  return workflowDocumentSchema.parse(raw)
}

const PORTAL = 'portal.supplier.example'

export function portalDomain(): string {
  return PORTAL
}

export function portalOrigin(): string {
  return `*://*.${PORTAL}/*`
}

/**
 * The per-scheme grant the host gate now checks against (`computeApprovalRequest`
 * emits one http + one https pattern per domain — see lib/approval.ts): what
 * a full approval of the portal doc records, so default harnesses pass the
 * pre-run gate exactly like real Chrome grants would.
 */
export function portalOrigins(): string[] {
  return [`http://*.${PORTAL}/*`, `https://*.${PORTAL}/*`]
}

/** The page the happy fixtures land on (text satisfies the navigate expect). */
export function portalPage(elements: FakeElementSpec[] = [{ text: 'Statements' }]): FakePageScript {
  return { urlPrefix: `https://${PORTAL}/`, elements }
}

type FakeElementSpec = import('@bwa/interpreter').FakeElement

/** Happy-path navigate document (optionally with extra steps). */
export function makeFetchDoc(id: string, extraSteps: Array<Record<string, unknown>> = []): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Fetch ${id}`,
    kind: 'fetch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${PORTAL}/statements`,
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
      ...extraSteps,
    ],
  })
}

/** Second page step so a run is still `running` after its first step. */
export function assertStep(): Record<string, unknown> {
  return { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } }
}

/** Document whose first navigate fails and asks for a sign-in (delta scenario). */
export function makeSignInDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Sign-in ${id}`,
    kind: 'fetch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${PORTAL}/statements`,
        expect: { textVisible: 'Statements' },
        onFail: 'request_sign_in',
      },
    ],
  })
}

/** Document with a `download` step: needs the optional `downloads` permission. */
export function makeDownloadDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Download ${id}`,
    kind: 'fetch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      {
        id: 'd1',
        type: 'download',
        effect: 'read',
        target: { locators: ['css=#statement-pdf'] },
        saveAs: 'statement.pdf',
        expect: { textVisible: 'Statements' },
      },
    ],
  })
}

/** Document with a `save_page` step: rides the downloads stack (decision 11), so it needs the optional `downloads` permission AND real download hooks. */
export function makeSavePageDoc(id: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Save ${id}`,
    kind: 'fetch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      {
        id: 'save_it',
        type: 'save_page',
        kind: 'html',
        saveAs: 'page.html',
        expect: { textVisible: 'Statements' },
      },
    ],
  })
}

/** A second navigate step: keeps a run `running` after start and survives a fresh adapter (it opens its own page). */
export function navigateStep(): Record<string, unknown> {
  return {
    id: 's2',
    type: 'navigate',
    url: `https://${PORTAL}/settings`,
    expect: { textVisible: 'Statements' },
    onFail: 'stop',
  }
}

/* ------------------------------------------------------------------ */
/* Host harness                                                        */
/* ------------------------------------------------------------------ */

export interface HostHarness {
  host: Host & { automation: AutomationWindowManager }
  adapter: FakePageAdapter
  alarms: FakeAlarms
  browser: FakeWindowsTabs
  badge: FakeBadge
  permissions: FakePermissions
  /** Keep-awake recorder; the host only holds requests when `opts.power` was passed. */
  power: FakePower
  /** The persisted-storage view (MemoryDriver) for restart simulations. */
  driver: MemoryDriver
  /** The page scripts the adapter matches against (mutable mid-test). */
  pages: FakePageScript[]
  /** Imports + activates a doc (runOnDemand needs an active version). */
  activate(doc: WorkflowDocument): Promise<void>
  /** One on-demand queue entry for a doc (for direct enqueue control). */
  entryFor(doc: WorkflowDocument, runId?: string): QueueEntry
  clock: FakeClock
  /** The run ids the host settled through `settleRunTab` (fix regression). */
  settledRunTabs: string[]
}

export async function makeHarness(
  opts: {
    pages?: FakePageScript[]
    grantedOrigins?: string[]
    grantedPermissions?: string[]
    withBadge?: boolean
    /** Wire the keep-awake seam (task 5.3 tests assert the call sequence). */
    power?: boolean
    /** Reuse the SAME storage (simulated worker restart over persisted state). */
    storage?: MemoryDriver
    /** Reuse the SAME windows/tabs (the browser did not restart). */
    browser?: FakeWindowsTabs
    /**
     * add-repair-flow (task 1.3): the device-only placeholder→value mapping
     * the host masks repair snapshots with (`deps.mappingEntries`). Absent →
     * the masking seam is unwired and snapshots are stored as captured.
     */
    mappingEntries?: import('./replay').MappingEntries
    /** add-workflow-memory (task 4.3): the CSV saver the host writes collections with. */
    saveFile?: import('./memoryRun').SaveFile
  } = {},
): Promise<HostHarness> {
  const driver = opts.storage ?? new MemoryDriver()
  setStorageDriver(driver)
  const clock = new FakeClock('2026-11-25T08:00:00.000Z')
  const pages = opts.pages ?? [portalPage()]
  const adapter = new FakePageAdapter({ pages, clock })
  const alarms = new FakeAlarms()
  const browser = opts.browser ?? new FakeWindowsTabs()
  const badge = new FakeBadge()
  const permissions = new FakePermissions(opts.grantedOrigins ?? portalOrigins(), opts.grantedPermissions ?? [])
  const power = new FakePower()
  const settledRunTabs: string[] = []
  const host = createHost({
    adapter,
    now: () => clock.now(),
    alarms,
    permissions,
    windows: browser.windowsDep,
    tabs: browser.tabsDep,
    ...(opts.withBadge === false ? {} : { badge }),
    ...(opts.power ? { power: power.dep } : {}),
    ...(opts.saveFile !== undefined ? { saveFile: opts.saveFile } : {}),
    // add-repair-flow (task 1.3): the repair snapshot's masking seam.
    ...(opts.mappingEntries !== undefined ? { mappingEntries: async () => opts.mappingEntries ?? {} } : {}),
    // Fix regression: the real adapter adopts the pending first-navigate tab
    // here; recorded so tests can assert the WAIT finalization settled it.
    settleRunTab: (runId) => {
      settledRunTabs.push(runId)
      return Promise.resolve()
    },
  })

  return {
    host,
    adapter,
    alarms,
    browser,
    badge,
    permissions,
    power,
    driver,
    pages,
    clock,
    settledRunTabs,
    async activate(doc: WorkflowDocument): Promise<void> {
      await importWorkflow(doc)
      await setActiveVersion(doc.id, doc.version)
    },
    entryFor(doc: WorkflowDocument, runId?: string): QueueEntry {
      return makeQueueEntry({
        runId: runId ?? newRunId(clock.now()),
        workflowId: doc.id,
        version: doc.version,
        occurrence: null,
        trigger: 'on-demand',
        resolvedInputs: {},
        now: clock.now(),
      })
    },
  }
}

export type { PageAdapter }
