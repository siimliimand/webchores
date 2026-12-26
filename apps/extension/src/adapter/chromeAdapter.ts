/**
 * The REAL PageAdapter over chrome messaging (task 4.7).
 *
 * Everything page-facing crosses `runtime`/`tabs` messaging into the content
 * script (`content/inpage.ts`): resolution, plain events, observer waits and
 * the captcha probe run IN THE PAGE; the adapter orchestrates them from the
 * service worker. It never reads tab URLs (no `tabs` permission anywhere) —
 * page URLs come from content-script messages.
 *
 * MULTI-FRAME RESOLUTION: `sender.frameId` exists only on SPONTANEOUS
 * messages, so every frame announces itself with a `page-ready-notify` on
 * load and the adapter keeps a per-tab frame registry (insertion ≈ document
 * order). Resolve/read fan out to all registered frames (per-frame
 * `tabs.sendMessage` with `frameId`), prefer the top frame's match, else the
 * first frame that matched. Dispatch goes to the frame whose reply matched.
 *
 * EVENT DELIVERY (the adapter ↔ runner contract, as implemented): the
 * machine executes ONE step per `advanceActive` event; the host persists
 * after each step and then arms the NEXT step's watchdog alarm
 * (`applyStartResult` / `applyAdvanceResult` in runner.ts). That arm is the
 * exact "the previous step settled" signal, so the background wraps
 * `alarms.create` (`createObservedAlarms`) and every `step:<runId>:<stepId>`
 * arm wakes this adapter's PUMP: a single-flight loop that delivers
 * `host.advanceActive({type:'step-completed'})` while the persisted run is
 * `running` and its `log.length` has grown since the last delivered step.
 * The log-length guard is what makes mid-step wakes (or a duplicate arm)
 * harmless: an executing step has not been persisted yet, so nothing is
 * delivered until its own arm announces the settle. Terminal and waiting
 * settles arm nothing, so the chain stops by itself; the per-step watchdog
 * remains the hang net (decision 6). No polling anywhere.
 *
 * The FIRST navigate of a freshly started run is the one correlation gap:
 * `tryStart` dequeues the entry BEFORE `startRun`, so no active run is
 * persisted (and no arm has fired) while `openPage` runs — the port carries
 * no runId either. The adapter then opens the tab raw in the automation
 * window, keeps it as a pending registration and registers it in the run-tab
 * registry (`deps.automation.registerTab`) as soon as a correlation appears
 * (typically milliseconds later, at the first arm).
 */

import type {
  ItemIdentityRead,
  NextPageProbe,
  NextPageSpec,
  OpenPageOptions,
  PageAdapter,
  PageAdapterCapabilities,
  PageSession,
  PlainEvent,
  ReadResult,
  RowColumn,
  RowsReadResult,
  SeenItemsPort,
  DoneItemsPort,
  SignInSignal,
  WaitCheck,
  WaitOutcome,
} from '@bwa/interpreter'
import { PaymentButtonError, PAGE_NOT_READABLE } from '@bwa/interpreter'
import type { AlarmsDep } from '../host/types'
import { parseSignInExpireAlarmName } from '../host/signIn'
import { parseStepAlarmName } from '../host/watchdog'
import { storageSeenItems } from '../host/watchStore'
import type { BackgroundToContent, ContentToBackground } from '../lib/protocol'
import type { SignInProbeCommand, SignInProbeReply } from '../content/inpageCore'
import type { DownloadCommand, DownloadReply } from '../content/inpageCore'
import type { LinkAddressCommand, LinkAddressReply } from '../content/inpageCore'
import { storageDoneItems } from '../host/doneItemsStore'
import type { SavePageCommand, SavePageReply } from '../content/inpageCore'
import { DOWNLOAD_SUBFOLDER } from './downloadsHooks'
import type { SavedFile } from './downloadsSaver'
import type { ScopeWire } from '@bwa/interpreter'
import type { DownloadHooks, PageCaptureOutcome, PageCaptureRequest } from '@bwa/interpreter'

/* ------------------------------------------------------------------ */
/* Typed outcomes                                                      */
/* ------------------------------------------------------------------ */

/** A command that never produced a reply within its own deadline. */
export class AdapterTimeoutError extends Error {
  readonly code = 'adapter-timeout' as const
  constructor(what: string, ms: number) {
    super(`${what} got no reply within ${ms}ms`)
    this.name = 'AdapterTimeoutError'
  }
}

/* ------------------------------------------------------------------ */
/* Injected browser slices                                             */
/* ------------------------------------------------------------------ */

/** The `chrome.tabs` slice the adapter acts through (injected for tests). */
export interface TabsMessagingDep {
  create(createData: { windowId?: number; url?: string; active?: boolean }): Promise<{ id: number }>
  /** `url` is present only for a site the extension may read. */
  get(tabId: number): Promise<{ id: number; url?: string; status?: string }>
  remove(tabId: number): Promise<void>
  /** Loads an address in an open tab. Optional: without it a kept tab is taken up as it is. */
  update?(tabId: number, update: { url?: string; active?: boolean }): Promise<unknown>
  sendMessage(tabId: number, message: unknown, options?: { frameId?: number }): Promise<unknown>
}

/** The `chrome.runtime.onMessage` slice the frame registry feeds on. */
export interface RuntimeEventSlice {
  onMessage: {
    addListener(listener: (message: unknown, sender: unknown) => void): void
  }
}

/** The persisted active run, narrowed to what the pump and correlation need. */
export interface ActiveRunSnapshot {
  runId: string
  status: string
  /** Grows by ≥1 per executed step; the pump's settle marker. */
  logLength: number
  stepIndex: number
  /** When a planned pause of the run ends (ms); absent when none runs. */
  waitsUntil?: number
}

export interface ChromePageAdapterDeps {
  tabs: TabsMessagingDep
  runtime: RuntimeEventSlice
  /**
   * Watchdog-arm tap (`createObservedAlarms`): every `step:<runId>:<stepId>`
   * arm wakes the step pump. Optional so tests can drive steps by hand.
   */
  alarms?: ObservedAlarms
  /** Host-side window/tab management (lazy thunks — the host outlives construction order). */
  automation: {
    openTab(url: string, runId: string, name?: string): Promise<number>
    /** Makes the run's named tab the active one inside the automation window. Best effort. */
    activateTab?(runId: string, name: string): Promise<boolean>
    forgetRun(runId: string): Promise<void>
    ensureAutomationWindow(): Promise<number>
    /** Bring the automation window forward (the window-state fallback). */
    raiseWindow(): Promise<boolean>
    /**
     * Late registration for a tab opened before its run was persisted (the
     * first-navigate gap; see the module docs). Best effort.
     */
    registerTab?(runId: string, tabId: number): Promise<void>
  }
  /** Delivers one step-completed to the active run (`host.advanceActive`). */
  onStepCompleted(): Promise<void>
  /** Narrow read of the persisted active run (the pump's state source). */
  readActiveRun(): Promise<ActiveRunSnapshot | null>
  /** runId + in-flight stepId for content-command correlation (null pre-persist). */
  readRunCorrelation(): Promise<{ runId: string; stepId: string } | null>
  /**
   * Observes every content-script `page-ready-notify` (task 6.4): the
   * sign-in flow maps the announcing tab to WAITING runs of the sign-in
   * flow and resolves their site when the page is back inside the
   * workflow's sites. Optional so plain adapter tests stay silent.
   */
  onPageReady?(tabId: number, url: string): void
  now(): Date
  /** Per-command backstop when the deadline-free calls hang (floor 1000). */
  commandTimeoutMs?: number
  /** openPage's page-ready budget (page loads are slow; default 30s). */
  pageReadyTimeoutMs?: number
  /** Injected sleep for the page-ready retry loop (tests drive the clock). */
  delay?(ms: number): Promise<void>
  /**
   * The device's seen-items store port (add-watch-workflows task 2.1) — the
   * compare executor's read-only view of the watch store. Default: the
   * storage-backed port (`storageSeenItems()`); `null` stages the
   * SEEN_ITEMS_UNAVAILABLE refusal (the same staging the interpreter's fake
   * adapter offers); tests may inject an in-memory port.
   */
  seenItems?: SeenItemsPort | null
  /** The device's memory of items done (loops with `skipKnown`); defaults to the storage-backed one. */
  doneItems?: DoneItemsPort | null
}

/* ------------------------------------------------------------------ */
/* Watchdog arm observation                                            */
/* ------------------------------------------------------------------ */

export interface ObservedAlarms {
  alarms: AlarmsDep
  /**
   * Subscribe to `alarms.create` calls; returns the unsubscribe function.
   * The info is the FULL create info (`when` for one-shots,
   * `periodInMinutes` for the heartbeat's periodic contact alarm).
   */
  onCreated(listener: (name: string, info: { when?: number; periodInMinutes?: number }) => void): () => void
}

/**
 * Wraps an AlarmsDep so the host's watchdog arms are observable. The
 * background passes `observed.alarms` to `createHost` and the observed
 * wrapper to the adapter — the host code is untouched.
 */
export function createObservedAlarms(base: AlarmsDep): ObservedAlarms {
  // The listener sees the FULL create info (the heartbeat's periodic arm
  // carries `periodInMinutes`, not `when` — design decision 1); the pump
  // consumers only react to `when` arms.
  const listeners = new Set<(name: string, info: { when?: number; periodInMinutes?: number }) => void>()
  return {
    alarms: {
      create: (name, info) => {
        const result = base.create(name, info)
        for (const listener of [...listeners]) listener(name, info)
        return result
      },
      clear: (name) => base.clear(name),
      // The heartbeat reads the pending alarm through the SAME dep the host
      // holds (`observed.alarms`), so the wrapper must forward the lookup —
      // a wrapper without `get` would report every schedule missing.
      get: (name) => base.get(name),
    },
    onCreated(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

interface RegisteredFrame {
  frameId: number
  url: string
}

interface OpenSession {
  /** The tab's name in the run; `main` for the first. */
  name: string
  runId: string
  tabId: number
  requestedUrl: string
  session: PageSession
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000
const DEFAULT_PAGE_READY_TIMEOUT_MS = 30_000
const MIN_COMMAND_TIMEOUT_MS = 1_000

const NEXT_PAGE_POLL_MS = 250

function stripFragment(url: string): string {
  const at = url.indexOf('#')
  return at === -1 ? url : url.slice(0, at)
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms)
  })
}

/** The full adapter surface: the PageAdapter port plus the additive probe/download surfaces (tasks 6.1/6.5/7). */
export type ChromePageAdapter = PageAdapter & {
  /** The early check's throwaway-tab probe (task 6.5). */
  probeSignIn(
    url: string,
    expectedTextVisible?: string,
  ): Promise<{
    tabId: number
    url: string
    signal: SignInSignal
    expectedTextVisible: boolean | null
  }>
  closeProbe(tabId: number): Promise<void>
  /**
   * Adopt the run's pending first-navigate tab (fix regression): called by
   * the host's sign-in WAIT finalization — a first-step pause arms no
   * watchdog and no expiry alarm, so the alarm-driven settle can never fire
   * for an on-demand run pausing at its first step.
   */
  settleRunTab(runId: string): Promise<void>
  /** Routes one download content command across the run tab's frames (task 7). */
  downloadCommand(command: DownloadCommand): Promise<DownloadReply | undefined>
  /** The run's current tab id, or null when no session is live (task 7). */
  currentTabId(): Promise<number | null>
  /** One-time wiring of the DownloadHooks implementation (task 7, background). */
  attachDownloads(hooks: DownloadHooks): void
  /** One-time wiring of the save_page file saver (task 7.7, background). */
  attachPageCaptureSaver(save: PageCaptureSaver): void
}

/**
 * Delivers captured page bytes to disk (task 7.7). The background wires the
 * offscreen blob bridge + `chrome.downloads` (`saveCapturedFile`) into this
 * seam; the adapter stays chrome-agnostic. The name is the save name WITHOUT
 * the subfolder — the adapter adds the constant one (same discipline as the
 * download hooks' `fullName`).
 */
export type PageCaptureSaver = (name: string, bytes: Uint8Array, mime: string, options?: { conflictAction?: 'overwrite' | 'uniquify' }) => Promise<SavedFile>

/** True when Chrome reports that no page in the tab listens, or that the page went away before it answered. */
function betweenPages(error: unknown): boolean {
  return error instanceof Error && /Receiving end does not exist|message (port|channel) closed|back\/forward cache/i.test(error.message)
}

/** The tab finished loading a page that cannot be read; `url` is missing for a site the extension may not see. */
export class PageNotReadableError extends Error {
  constructor(
    message: string,
    readonly url?: string,
  ) {
    super(message)
    this.name = PAGE_NOT_READABLE
  }
}

/** How long a wait whose page answered nothing goes on asking the page that replaces it, however short its deadline (ms). */
const PAGE_CHANGE_GRACE_MS = 1_500

/** How long a page that only moves to another "#" address gets to announce a reload instead (ms). */
const IN_PAGE_MOVE_MS = 1_500

export function createChromePageAdapter(deps: ChromePageAdapterDeps): ChromePageAdapter {
  const capabilities: PageAdapterCapabilities = {
    // Plain DOM events only — there is no trusted-input channel (decision 2).
    trustedEventsOnly: false,
    // Arming exists (the saver plumbing of task 4.10); byte capture lands with task group 7.
    downloadHooks: true,
    // `waitFor` is a MutationObserver wait inside the page — never polled.
    observerWaits: true,
  }

  const commandTimeout = () => Math.max(deps.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, MIN_COMMAND_TIMEOUT_MS)
  const delay = deps.delay ?? defaultDelay

  /* ---------------- frame registry (page-ready-notify) ---------------- */

  const frames = new Map<number, RegisteredFrame[]>() // tabId → frames in load order
  const notifiedTabs = new Set<number>()

  deps.runtime.onMessage.addListener((message, sender) => {
    if (typeof message !== 'object' || message === null) return
    const type = (message as { type?: unknown }).type
    if (type !== 'page-ready-notify') return
    const tabId = (sender as { tab?: { id?: number } } | null)?.tab?.id
    const frameId = (sender as { frameId?: number } | null)?.frameId
    if (typeof tabId !== 'number' || typeof frameId !== 'number') return
    const url = (message as { url?: unknown }).url
    const list = frames.get(tabId) ?? []
    const existing = list.find((frame) => frame.frameId === frameId)
    const frameUrl = typeof url === 'string' ? url : ((sender as { url?: string } | null)?.url ?? '')
    if (existing === undefined) list.push({ frameId, url: frameUrl })
    else existing.url = frameUrl
    frames.set(tabId, list)
    notifiedTabs.add(tabId)
    // The sign-in flow observes page loads of WAITING runs through this same
    // spontaneous path (task 6.4). Fire-and-forget: the observer's failures
    // must never break frame registration.
    try {
      deps.onPageReady?.(tabId, frameUrl)
    } catch (error) {
      console.error('[bwa] page-ready observer failed', error)
    }
  })

  function registeredFrames(tabId: number): RegisteredFrame[] {
    return frames.get(tabId) ?? []
  }

  function frameIdForUrl(tabId: number, frameUrl: string | undefined): number | undefined {
    if (frameUrl === undefined) return undefined
    return registeredFrames(tabId).find((frame) => frame.url === frameUrl)?.frameId
  }

  /* ---------------- command plumbing ---------------- */

  /** The frozen adapter command set plus the additive probes (sign-in, download, save_page — tasks 6.1/7/7.7). */
  type AdapterCommand = BackgroundToContent | SignInProbeCommand | DownloadCommand | SavePageCommand | LinkAddressCommand
  type AdapterReply = ContentToBackground | SignInProbeReply | DownloadReply | SavePageReply | LinkAddressReply

  async function sendCommand(
    tabId: number,
    command: AdapterCommand,
    opts: { frameId?: number; timeoutMs: number },
  ): Promise<AdapterReply | undefined> {
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = globalThis.setTimeout(
        () => reject(new AdapterTimeoutError(`command ${command.type}`, opts.timeoutMs)),
        opts.timeoutMs,
      )
    })
    try {
      const reply = (await Promise.race([
        deps.tabs.sendMessage(tabId, command, opts.frameId !== undefined ? { frameId: opts.frameId } : undefined),
        timeout,
      ])) as unknown
      if (typeof reply !== 'object' || reply === null) return undefined
      return reply as AdapterReply
    } finally {
      if (timer !== undefined) globalThis.clearTimeout(timer)
    }
  }

  async function correlation(): Promise<{ runId: string; stepId: string }> {
    return (await deps.readRunCorrelation()) ?? { runId: '', stepId: '' }
  }

  /** Fan a command to every registered frame; replies come back with their frame ids. */
  async function fanOut(
    tabId: number,
    command: AdapterCommand,
    timeoutMs: number,
  ): Promise<Array<{ frame: RegisteredFrame | undefined; reply: AdapterReply }>> {
    const list = registeredFrames(tabId)
    const targets: Array<{ frameId: number | undefined; frame: RegisteredFrame | undefined }> =
      list.length > 0 ? list.map((frame) => ({ frameId: frame.frameId, frame })) : [{ frameId: undefined, frame: undefined }]
    const settled = await Promise.allSettled(
      targets.map((target) => sendCommand(tabId, command, { frameId: target.frameId, timeoutMs })),
    )
    const replies: Array<{ frame: RegisteredFrame | undefined; reply: AdapterReply }> = []
    settled.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled' && outcome.value !== undefined) {
        replies.push({ frame: targets[index]?.frame, reply: outcome.value })
      }
    })
    return replies
  }

  /** Best reply across frames: the top frame's match first, else the first frame that matched. */
  function pickReply(
    replies: Array<{ frame: RegisteredFrame | undefined; reply: AdapterReply }>,
    matched: (reply: AdapterReply) => boolean,
  ): AdapterReply | undefined {
    const top = replies.find((entry) => entry.frame?.frameId === 0 && matched(entry.reply))
    if (top !== undefined) return top.reply
    return replies.find((entry) => matched(entry.reply))?.reply
  }

  /* ---------------- the step pump (adapter ↔ runner contract) ---------------- */

  let pumping = false
  let deliveredLogLength: number | null = null

  async function pump(): Promise<void> {
    if (pumping) return // single flight; the running loop re-reads after each delivery
    pumping = true
    try {
      for (;;) {
        const stored = await deps.readActiveRun()
        if (stored === null || stored.status !== 'running') {
          deliveredLogLength = null // a fresh run starts un-delivered
          return
        }
        // A pause runs: the host arms the next step when it is over, and that arm wakes the pump again.
        if (stored.waitsUntil !== undefined && stored.waitsUntil > deps.now().getTime()) return
        if (deliveredLogLength === stored.logLength) return // the in-flight step has not settled yet
        deliveredLogLength = stored.logLength
        await deps.onStepCompleted()
        // Loop: the settle of the just-executed step armed the next watchdog;
        // if its tap raced ahead, the next iteration delivers that step too.
      }
    } catch (error) {
      console.error('[bwa] adapter step pump failed', error)
    } finally {
      pumping = false
    }
  }

  /* ---------------- pending first-navigate registration ---------------- */

  let pendingTab: { tabId: number; url: string } | undefined

  async function settlePendingRegistration(runId: string): Promise<void> {
    const pending = pendingTab
    if (pending === undefined || runId === '') return
    pendingTab = undefined
    // From here on the tab is THIS run's: only it may take the tab up again.
    for (const entry of sessions) if (entry.tabId === pending.tabId && entry.runId === '') entry.runId = runId
    if (deps.automation.registerTab === undefined) return
    try {
      await deps.automation.registerTab(runId, pending.tabId)
    } catch (error) {
      console.error('[bwa] late tab registration failed', error)
    }
  }

  /* ---------------- sessions ---------------- */

  async function tabAlive(tabId: number): Promise<boolean> {
    try {
      await deps.tabs.get(tabId)
      return true
    } catch {
      return false
    }
  }

  class ChromePageSession implements PageSession {
    constructor(
      readonly runId: string,
      readonly tabId: number,
      private readonly requestedUrl: string,
    ) {}

    /**
     * The `within` scope of the LAST read that resolved one (task 2.3,
     * harden-run-correctness): the fake adapter keeps the resolved container
     * id and re-resolves dispatches inside it — across the JSON messaging
     * boundary the SCOPE SPECIFICATION is carried instead, and the page side
     * re-resolves it (exactly-one-container policy) with every dispatch.
     * Cleared by any unscoped or failed-scope read, exactly like the fake.
     */
    private lastWithin: ScopeWire | undefined = undefined

    async currentUrl(): Promise<string> {
      // Lightweight probe: the content script answers with its own URL (no
      // `tabs` permission anywhere — windowManager.ts does the same dance).
      const corr = await correlation()
      const deadline = deps.now().getTime() + commandTimeout()
      for (;;) {
        try {
          const reply = await sendCommand(
            this.tabId,
            { type: 'page-ready', runId: corr.runId, stepId: corr.stepId },
            { frameId: 0, timeoutMs: commandTimeout() },
          )
          if (reply?.type === 'page-ready-result') return reply.url
          // An empty answer also happens while the page changes: ask again.
          if (deps.now().getTime() >= deadline) throw new AdapterTimeoutError('currentUrl probe', commandTimeout())
        } catch (error) {
          // Between two pages (a click that just changed the page) nobody
          // listens in the tab: the next page answers in a moment.
          if (!betweenPages(error) || deps.now().getTime() >= deadline) throw error
        }
        await delay(100)
      }
    }

    async dispatch(locator: string, event: PlainEvent): Promise<void> {
      // Route to the frame that matched: re-resolve the single locator
      // across frames (inside the last resolved `within` scope, when the
      // read was scoped — the fake adapter's dispatch model), then target
      // the winner.
      const corr = await correlation()
      const resolveReplies = await fanOut(
        this.tabId,
        {
          type: 'resolve-locator',
          runId: corr.runId,
          stepId: corr.stepId,
          locators: [locator],
          ...(this.lastWithin !== undefined ? { within: this.lastWithin } : {}),
        },
        commandTimeout(),
      )
      const matched = pickReply(resolveReplies, (reply) => reply.type === 'resolve-locator-result' && reply.matched)
      if (matched?.type !== 'resolve-locator-result') {
        throw new Error(`dispatch: locator "${locator}" matched no frame`)
      }
      const frameId = frameIdForUrl(this.tabId, matched.frameUrl)
      const reply = await sendCommand(
        this.tabId,
        {
          type: 'dispatch-event',
          runId: corr.runId,
          stepId: corr.stepId,
          locator,
          event,
          ...(this.lastWithin !== undefined ? { within: this.lastWithin } : {}),
        },
        { frameId, timeoutMs: commandTimeout() },
      )
      if (reply?.type === 'dispatch-event-result' && reply.ok) return
      if (reply?.type === 'dispatch-event-result' && reply.paymentButton !== undefined) throw new PaymentButtonError(reply.paymentButton)
      const message = reply?.type === 'dispatch-event-result' ? reply.error : 'no dispatch reply'
      throw new Error(`dispatch failed for locator "${locator}": ${message ?? 'unknown error'}`)
    }

    async readLinkAddress(locator: string): Promise<string | null> {
      // The same routing as `dispatch`: the frame that matches, inside the last resolved scope.
      const corr = await correlation()
      const scoped = this.lastWithin !== undefined ? { within: this.lastWithin } : {}
      const resolveReplies = await fanOut(
        this.tabId,
        { type: 'resolve-locator', runId: corr.runId, stepId: corr.stepId, locators: [locator], ...scoped },
        commandTimeout(),
      )
      const matched = pickReply(resolveReplies, (reply) => reply.type === 'resolve-locator-result' && reply.matched)
      if (matched?.type !== 'resolve-locator-result') return null
      const reply = await sendCommand(
        this.tabId,
        { type: 'link-address', runId: corr.runId, stepId: corr.stepId, locator, ...scoped },
        { frameId: frameIdForUrl(this.tabId, matched.frameUrl), timeoutMs: commandTimeout() },
      )
      return reply?.type === 'link-address-result' ? reply.address : null
    }

    async read(target: { locators: string[]; within?: ScopeWire }): Promise<ReadResult> {
      const corr = await correlation()
      const replies = await fanOut(
        this.tabId,
        {
          type: 'read-page',
          runId: corr.runId,
          stepId: corr.stepId,
          // The full schema Target reaches the page side (its `within`
          // scope included — the page resolves it with the same
          // exactly-one-container policy and reports the outcome).
          target: {
            locators: target.locators,
            ...(target.within !== undefined ? { within: target.within } : {}),
          },
        },
        commandTimeout(),
      )
      const best = pickReply(replies, (reply) => reply.type === 'read-page-result' && reply.result.matched)
      if (best?.type === 'read-page-result') {
        // The reply (parsed JSON) carries the counted match (`matchCount`),
        // any scope outcome, and the matched element's semantic identity
        // (`matchedRole`/`matchedName`, add-repair-flow task 1.1) verbatim —
        // the engine enforces the policy and the run log records the
        // identity. The dispatch scope: remembered only when the read
        // RESOLVED (a scope failure or an unscoped read clears it, like the
        // fake).
        this.lastWithin = target.within !== undefined && best.result.scope === undefined ? target.within : undefined
        return best.result
      }
      this.lastWithin = undefined
      // Nothing matched anywhere. A `within` scope that failed in some frame
      // (ambiguous / not-found) is still the outcome to report — the engine
      // writes the failure NAMING the scope; a plain miss stays a miss.
      const scopedMiss = replies.find(
        (entry) => entry.reply.type === 'read-page-result' && entry.reply.result.scope !== undefined,
      )
      if (scopedMiss !== undefined && scopedMiss.reply.type === 'read-page-result') return scopedMiss.reply.result
      // Nothing matched anywhere: report the miss (the engine turns this
      // into LOCATOR_MISS with the declared locator list).
      return { matched: false, locatorIndex: null, matchedLocator: null, text: '' }
    }

    /**
     * The scoped multiplicity read (add-watch-workflows task 2.2): the same
     * scope resolution and frame fan-out as `read`, but the reply carries
     * EVERY row inside the resolved container — zero rows a valid answer
     * (an empty list, judged against the compare's `allowEmpty`). The scope
     * outcome (`ambiguous`/`not-found`) rides the reply verbatim; the
     * engine turns a not-found scope into the broken-page failure.
     */
    async readRows(
      target: { locators: string[]; within?: ScopeWire },
      columns?: RowColumn[],
    ): Promise<RowsReadResult> {
      const corr = await correlation()
      const replies = await fanOut(
        this.tabId,
        {
          type: 'read-rows',
          runId: corr.runId,
          stepId: corr.stepId,
          target: {
            locators: target.locators,
            ...(target.within !== undefined ? { within: target.within } : {}),
          },
          ...(columns !== undefined ? { columns } : {}),
        },
        commandTimeout(),
      )
      const best = pickReply(replies, (reply) => reply.type === 'read-rows-result' && reply.result.matched)
      if (best?.type === 'read-rows-result') return best.result
      // No frame matched: a `within` scope failure anywhere is the outcome
      // to report (same discipline as `read`); otherwise a plain miss.
      const scopedMiss = replies.find(
        (entry) => entry.reply.type === 'read-rows-result' && entry.reply.result.scope !== undefined,
      )
      if (scopedMiss !== undefined && scopedMiss.reply.type === 'read-rows-result') return scopedMiss.reply.result
      return { matched: false, locatorIndex: null, matchedLocator: null, rows: [] }
    }

    async readItemIdentities(locators: string[]): Promise<ItemIdentityRead> {
      const corr = await correlation()
      const replies = await fanOut(this.tabId, { type: 'item-identities', runId: corr.runId, stepId: corr.stepId, locators }, commandTimeout())
      const best = pickReply(replies, (reply) => reply.type === 'item-identities-result' && reply.matched)
      if (best?.type === 'item-identities-result') return { matched: true, items: best.items }
      return { matched: false, items: [] }
    }

    async probeNextPage(spec: NextPageSpec, currentPage: number): Promise<NextPageProbe> {
      const corr = await correlation()
      const replies = await fanOut(
        this.tabId,
        { type: 'next-page', runId: corr.runId, stepId: corr.stepId, spec, currentPage, act: 'probe' },
        commandTimeout(),
      )
      let pagerSeen = false
      let nextFound = false
      for (const { reply } of replies) {
        if (reply.type !== 'next-page-result') continue
        pagerSeen = pagerSeen || reply.pagerSeen
        nextFound = nextFound || reply.nextFound
      }
      return { pagerSeen, nextFound }
    }

    async openNextPage(spec: NextPageSpec, currentPage: number): Promise<void> {
      const corr = await correlation()
      const replies = await fanOut(
        this.tabId,
        { type: 'next-page', runId: corr.runId, stepId: corr.stepId, spec, currentPage, act: 'probe' },
        commandTimeout(),
      )
      const found = pickReply(replies, (reply) => reply.type === 'next-page-result' && reply.nextFound)
      if (found?.type !== 'next-page-result') throw new Error('openNextPage: no control for the next result page')
      const frameId = frameIdForUrl(this.tabId, found.frameUrl ?? '')
      const before = await this.currentUrl().then(stripFragment, () => undefined)
      const reply = await sendCommand(
        this.tabId,
        { type: 'next-page', runId: corr.runId, stepId: corr.stepId, spec, currentPage, act: 'click' },
        { frameId, timeoutMs: commandTimeout() },
      )
      if (reply?.type === 'next-page-result' && reply.ok === true) {
        // The page's answer comes when the click was dispatched, not when the
        // next page has loaded: wait until the address changed, so the caller
        // does not read page 1's address again. A pager that never changes the
        // address ends the wait at the step's limit and the caller sees it.
        if (before !== undefined) {
          const limit = deps.now().getTime() + commandTimeout()
          for (let polls = 0; polls <= Math.ceil(commandTimeout() / NEXT_PAGE_POLL_MS); polls += 1) {
            const seen: string = await this.currentUrl().then(stripFragment, () => before)
            if (seen !== before || deps.now().getTime() >= limit) break
            await delay(NEXT_PAGE_POLL_MS)
          }
        }
        return
      }
      if (reply?.type === 'next-page-result' && reply.paymentButton !== undefined) throw new PaymentButtonError(reply.paymentButton)
      throw new Error(`openNextPage failed: ${reply?.type === 'next-page-result' ? (reply.error ?? 'the control is gone') : 'no reply'}`)
    }

    async waitFor(check: WaitCheck, deadline: Date): Promise<WaitOutcome> {
      const corr = await correlation()
      const remaining = deadline.getTime() - deps.now().getTime()
      const inPageMs = Math.max(0, remaining)
      // Backstop slightly past the page's own deadline: normally the page
      // answers `{timedOut}` first; the backstop covers a dead frame.
      const backstopMs = Math.max(inPageMs, MIN_COMMAND_TIMEOUT_MS) + 2_000
      const deadlineIso = new Date(deps.now().getTime() + inPageMs).toISOString()
      let replies = await fanOut(
        this.tabId,
        { type: 'wait-for', runId: corr.runId, stepId: corr.stepId, check, deadlineIso },
        backstopMs,
      )
      // A click's page change tears the waiting frame down mid-wait: keep
      // waiting on the page that replaces it, inside the same deadline. A
      // short wait still gets PAGE_CHANGE_GRACE_MS after the first silence:
      // the new page then answers at once (its deadline is past), so a page
      // change reads as "not there yet" rather than as no page at all.
      const askUntil = Math.max(deadline.getTime(), deps.now().getTime() + PAGE_CHANGE_GRACE_MS)
      while (replies.length === 0 && deps.now().getTime() < askUntil) {
        await delay(250)
        const left = Math.max(deadline.getTime() - deps.now().getTime(), MIN_COMMAND_TIMEOUT_MS) + 2_000
        replies = await fanOut(this.tabId, { type: 'wait-for', runId: corr.runId, stepId: corr.stepId, check, deadlineIso }, left)
      }
      const met = replies.find((entry) => entry.reply.type === 'wait-for-result' && entry.reply.result.met)
      if (met !== undefined) {
        const result = (met.reply as { type: 'wait-for-result'; result: WaitOutcome }).result
        return {
          met: true,
          ...(result.observed !== undefined ? { observed: result.observed } : {}),
        }
      }
      if (replies.length > 0) {
        // The page(s) answered: unmet at the deadline is a WaitOutcome, not an error.
        const observed = replies
          .map((entry) => entry.reply)
          .find(
            (reply): reply is Extract<ContentToBackground, { type: 'wait-for-result' }> =>
              reply.type === 'wait-for-result',
          )?.result.observed
        return { met: false, ...(observed !== undefined ? { observed } : {}) }
      }
      throw new AdapterTimeoutError('waitFor', backstopMs)
    }

    async isCaptchaPresent(): Promise<boolean> {
      const corr = await correlation()
      const replies = await fanOut(
        this.tabId,
        { type: 'is-captcha-present', runId: corr.runId, stepId: corr.stepId },
        commandTimeout(),
      )
      // A captcha in ANY frame pauses the run for the user.
      return replies.some((entry) => entry.reply.type === 'captcha-present-result' && entry.reply.present)
    }

    async hasSignInSignal(): Promise<SignInSignal> {
      // Probed like resolve: EVERY frame answers (a sign-in form in any
      // frame counts); the top frame's signal wins when several match so the
      // detail names what the user most plausibly sees.
      const corr = await correlation()
      const replies = await fanOut(
        this.tabId,
        {
          type: 'has-sign-in-signal',
          runId: corr.runId,
          stepId: corr.stepId,
        } satisfies SignInProbeCommand,
        commandTimeout(),
      )
      const signals = replies
        .map((entry) => entry.reply)
        .filter((reply): reply is SignInProbeReply => reply.type === 'sign-in-signal-result')
      // Top frame first (what the user most plausibly sees), else any frame.
      const present =
        signals.find((reply) => reply.present && frameIdForUrl(this.tabId, reply.url) === 0) ??
        signals.find((reply) => reply.present)
      if (present !== undefined) {
        return {
          present: true,
          ...(present.detail !== undefined ? { detail: present.detail } : {}),
        }
      }
      // Every frame answered absent: report absent, with the reason when one
      // was given (probe failures land here too — log-safe detail).
      const withDetail = signals.find((reply) => reply.detail !== undefined)
      return {
        present: false,
        ...(withDetail?.detail !== undefined ? { detail: withDetail.detail } : {}),
      }
    }

    async close(): Promise<void> {
      try {
        await deps.tabs.remove(this.tabId)
      } catch {
        // Already gone (user closed it, navigation removed it) — forgetting
        // the registry entry is still worth doing.
      }
      frames.delete(this.tabId)
      notifiedTabs.delete(this.tabId)
      if (this.runId !== '') await deps.automation.forgetRun(this.runId)
    }

    /**
     * save_page (task 7.7): serialize the TOP frame in its ISOLATED world,
     * then deliver the bytes to disk through the attached saver (the
     * offscreen blob bridge + chrome.downloads, conflictAction overwrite) —
     * a resolved outcome reports a file already on disk, mirroring the
     * download hooks' philosophy. Deadline handling mirrors the download
     * hooks: the capture must finish inside the step's time limit (with a
     * command floor so a huge page can still serialize); a timeout answers
     * `deadline`, saver failures map interrupted (Chrome-side) / cancelled
     * (everything else), and NO failure ever resolves as ok.
     */
    async capturePage(opts: PageCaptureRequest): Promise<PageCaptureOutcome> {
      const save = captureSaverRef.value
      if (save === null) {
        return {
          ok: false,
          reason: 'cancelled',
          message:
            'no page-capture saver is attached (the downloads permission is absent or the background wiring is missing)',
        }
      }
      const corr = await correlation()
      // The serialization budget: the step's remaining time, floored so a
      // large page can always serialize past the command backstop.
      const remaining = opts.deadline !== undefined ? opts.deadline.getTime() - deps.now().getTime() : commandTimeout()
      const budgetMs = Math.max(remaining, MIN_COMMAND_TIMEOUT_MS)
      let reply: AdapterReply | undefined
      try {
        reply = await sendCommand(
          this.tabId,
          {
            type: 'save-page',
            runId: corr.runId,
            stepId: corr.stepId,
            kind: opts.kind,
          } satisfies SavePageCommand,
          { frameId: 0, timeoutMs: budgetMs },
        )
      } catch (error) {
        if (error instanceof AdapterTimeoutError && opts.deadline !== undefined) {
          return {
            ok: false,
            reason: 'deadline',
            message: `the page serialization got no reply within the step's time limit (${budgetMs}ms)`,
          }
        }
        return {
          ok: false,
          reason: 'interrupted',
          message: `the page serialization failed: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      if (reply?.type !== 'save-page-result') {
        return { ok: false, reason: 'interrupted', message: 'no reply from the page serializer' }
      }
      if (!reply.ok) {
        return { ok: false, reason: 'interrupted', message: reply.error }
      }

      const mime = opts.kind === 'html' ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8'
      const text = reply.kind === 'html' ? reply.html : reply.text
      const bytes = new TextEncoder().encode(text)
      try {
        const saved = await save(`${DOWNLOAD_SUBFOLDER}/${opts.filename}`, bytes, mime, ...(opts.keepBoth === true ? [{ conflictAction: 'uniquify' as const }] : []))
        return {
          ok: true,
          metadata: {
            filename: saved.filename,
            mimeType: mime,
            bytes: bytes.length,
            // fix-save-page-visible-text (task 1.3): BOTH kinds now carry
            // stats on the reply — the html counters (stylesheets, images)
            // stay adapter-side, but the exclusion counters the step log
            // explains size drops with ride through as captureStats.
            captureStats: {
              scriptsRemoved: reply.stats.scriptsRemoved,
              hiddenSkipped: reply.stats.hiddenSkipped,
              framesSkipped: reply.stats.framesSkipped,
            },
          },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const interrupted =
          error instanceof Error && 'code' in error && (error as { code?: string }).code === 'download-interrupted'
        return {
          ok: false,
          reason: interrupted ? 'interrupted' : 'cancelled',
          message: `saving the captured page failed: ${message}`,
        }
      }
    }

    /**
     * add-repair-flow (task 1.3): the failure-time repair snapshot's raw
     * material. Unlike `capturePage`, the text RETURNS to the caller (the
     * host masks + stores it device-side) instead of riding the downloads
     * stack to disk. The page side is the SAME serializer the save-page
     * step uses (`serializePageInDocument(doc, 'text')` through the
     * `save-page` command) — no second text extractor exists. Best-effort
     * by contract: any failure answers null and never breaks the wait.
     */
    async capturePageText(): Promise<{ url: string; text: string } | null> {
      const corr = await correlation()
      // The command budget: floored like capturePage's so a large page can
      // still serialize past the command backstop.
      let reply: AdapterReply | undefined
      try {
        reply = await sendCommand(
          this.tabId,
          {
            type: 'save-page',
            runId: corr.runId,
            stepId: corr.stepId,
            kind: 'text',
          } satisfies SavePageCommand,
          { frameId: 0, timeoutMs: Math.max(commandTimeout(), MIN_COMMAND_TIMEOUT_MS) },
        )
      } catch {
        return null // the tab died or the page never answered — no snapshot
      }
      if (reply?.type !== 'save-page-result' || !reply.ok || reply.kind !== 'text') return null
      try {
        const url = await this.currentUrl()
        return { url, text: reply.text }
      } catch {
        // The page text is still useful even when the URL probe failed.
        return { url: '', text: reply.text }
      }
    }
  }

  /* ---------------- the adapter port ---------------- */

  const sessions: OpenSession[] = []
  /** The tab the run works in (`currentSession` follows it). */
  let activeName = 'main'

  /** The download hooks (task group 7): wired by the background AFTER construction (`attachDownloads`). */
  const downloadHooksRef: { value: DownloadHooks | null } = { value: null }

  /** The save_page file saver (task 7.7): wired by the background AFTER construction (`attachPageCaptureSaver`). */
  const captureSaverRef: { value: PageCaptureSaver | null } = { value: null }

  /**
   * The seen-items port slot (add-watch-workflows): defaults to the
   * storage-backed device store; the deps override (or null) wins.
   */
  const seenItemsRef: { value: SeenItemsPort | null } = {
    value: deps.seenItems !== undefined ? deps.seenItems : storageSeenItems(),
  }

  /**
   * Sends one download command into the run's current tab, fanning out
   * across the registered frames and preferring the frame whose reply
   * matches — the same routing discipline as resolve/dispatch. The runId /
   * stepId correlation rides as given (the hooks pass empty strings; the
   * page side ignores the fields).
   */
  async function downloadCommand(command: DownloadCommand): Promise<DownloadReply | undefined> {
    const entry = await latestLiveSession()
    if (entry === undefined) return undefined
    const corr = await correlation()
    const withCorrelation: DownloadCommand = {
      ...command,
      runId: command.runId !== '' ? command.runId : corr.runId,
      stepId: command.stepId !== '' ? command.stepId : corr.stepId,
    }
    const replies = await fanOut(entry.tabId, withCorrelation, commandTimeout())
    const isTargetResult = (reply: AdapterReply): reply is Extract<DownloadReply, { type: 'download-target-result' }> =>
      reply.type === 'download-target-result'
    const isFetchResult = (reply: AdapterReply): reply is Extract<DownloadReply, { type: 'download-fetch-result' }> =>
      reply.type === 'download-fetch-result'
    const isBlobCatchResult = (
      reply: AdapterReply,
    ): reply is Extract<DownloadReply, { type: 'download-blob-catch-result' }> =>
      reply.type === 'download-blob-catch-result'
    // A resolution miss still returns the first target result so the caller
    // sees matched:false; everything else prefers ANY reply of its kind
    // (top frame first, else the frame that answered).
    let matcher: ((reply: AdapterReply) => boolean) | undefined
    let fallback: ((reply: AdapterReply) => boolean) | undefined
    if (command.type === 'resolve-download-target') {
      matcher = (reply) => isTargetResult(reply) && reply.matched
      fallback = isTargetResult
    } else if (command.type === 'fetch-download-url') {
      matcher = isFetchResult
    } else {
      matcher = isBlobCatchResult
    }
    const best = pickReply(replies, (reply) => matcher?.(reply) ?? false)
    if (best !== undefined) return best as DownloadReply
    const flat = replies.map((candidate) => candidate.reply)
    return (flat.find((reply) => (fallback ?? matcher)?.(reply) ?? false) ?? undefined) as DownloadReply | undefined
  }

  async function latestLiveSession(): Promise<OpenSession | undefined> {
    // Downloads, captures and every other step work in the tab the run works in now.
    for (const entry of [...sessions].reverse()) {
      if (entry.name !== activeName) continue
      if (await tabAlive(entry.tabId)) return entry
    }
    return undefined
  }

  const doneItems: DoneItemsPort | null = deps.doneItems !== undefined ? deps.doneItems : storageDoneItems()

  const adapter: PageAdapter = {
    doneItems,
    capabilities,
    // Filled in by the background's attachDownloads (task group 7) — the
    // adapter itself stays chrome-agnostic about the hooks' deps.
    get downloads() {
      return downloadHooksRef.value
    },
    // The device's seen-items store (add-watch-workflows task 3.1): the
    // compare executor's read-only view of the watch store — defaulting to
    // the storage-backed port, overridable (or nullable) per deps.
    get seenItems(): SeenItemsPort | null {
      return seenItemsRef.value
    },

    async openPage(url: string, opts?: OpenPageOptions): Promise<PageSession> {
      const corr = await deps.readRunCorrelation()
      const runId = corr?.runId ?? ''

      // Reuse is for a run taking up its OWN tab again (waiting/resume). A run
      // without a correlation has only just started and owns none: a tab with
      // the same address is an earlier run's, possibly clicked far away from
      // that address since.
      if (opts?.reuseExisting === true && runId !== '') {
        // The run's first tab was opened before the run was persisted: adopt it.
        await settlePendingRegistration(runId)
        for (const entry of [...sessions].reverse()) {
          if (entry.requestedUrl !== url || entry.runId !== runId) continue
          if (!(await tabAlive(entry.tabId))) continue
          if (opts.load === true) {
            // Without a way to load an address in an open tab, open another.
            if (deps.tabs.update === undefined) break
            await loadInTab(entry, url)
            // The page the run is on now: later steps act in this tab.
            sessions.splice(sessions.indexOf(entry), 1)
            sessions.push(entry)
            return entry.session
          }
          await leaveSignInPage(entry, url)
          return entry.session
        }
      }

      let tabId: number
      if (runId !== '') {
        await settlePendingRegistration(runId)
        // A run works in ONE tab: another address loads in the tab it already has.
        if (deps.tabs.update !== undefined) {
          for (const entry of [...sessions].reverse()) {
            if (entry.name !== 'main' || entry.runId !== runId || !(await tabAlive(entry.tabId))) continue
            entry.requestedUrl = url
            await loadInTab(entry, url)
            sessions.splice(sessions.indexOf(entry), 1)
            sessions.push(entry)
            activeName = 'main'
            return entry.session
          }
        }
        tabId = await deps.automation.openTab(url, runId)
      } else {
        // The first navigate of a freshly started run: no correlation exists
        // yet (the entry is dequeued before startRun persists the run — see
        // the module docs). Open the tab in the automation window and
        // register it as soon as the run appears.
        const windowId = await deps.automation.ensureAutomationWindow()
        const created = await deps.tabs.create({ windowId, url, active: false })
        if (created.id === undefined) throw new Error('chrome.tabs.create returned no id')
        tabId = created.id
        pendingTab = { tabId, url }
      }

      await waitForPageReady(tabId)
      const session = new ChromePageSession(runId, tabId, url)
      sessions.push({ name: 'main', runId, tabId, requestedUrl: url, session })
      activeName = 'main'
      return session
    },

    async currentSession(): Promise<PageSession | null> {
      for (const entry of [...sessions].reverse()) {
        if (entry.name !== activeName) continue
        if (await tabAlive(entry.tabId)) return entry.session
      }
      return null
    },

    async openTab(name: string, url: string, opts?: OpenPageOptions): Promise<PageSession> {
      const corr = await deps.readRunCorrelation()
      const runId = corr?.runId ?? ''
      await settlePendingRegistration(runId)
      for (const entry of [...sessions].reverse()) {
        if (entry.name !== name || entry.runId !== runId || !(await tabAlive(entry.tabId))) continue
        // The tab is open: load the address in it, and bring it to the front of the window.
        entry.requestedUrl = url
        if (opts?.load !== false) await loadInTab(entry, url)
        activeName = name
        await deps.automation.activateTab?.(runId, name)
        return entry.session
      }
      const tabId = await deps.automation.openTab(url, runId, name)
      await waitForPageReady(tabId)
      const session = new ChromePageSession(runId, tabId, url)
      sessions.push({ name, runId, tabId, requestedUrl: url, session })
      activeName = name
      await deps.automation.activateTab?.(runId, name)
      return session
    },

    async switchTab(name: string): Promise<PageSession | null> {
      const corr = await deps.readRunCorrelation()
      const runId = corr?.runId ?? ''
      for (const entry of [...sessions].reverse()) {
        if (entry.name !== name || entry.runId !== runId || !(await tabAlive(entry.tabId))) continue
        if (activeName !== name) await deps.automation.activateTab?.(runId, name)
        activeName = name
        return entry.session
      }
      return null
    },

    async openAutomationWindow(): Promise<void> {
      await deps.automation.ensureAutomationWindow()
    },

    async windowStateFallback(): Promise<void> {
      // Pages that draw content only when visible: bring the window forward;
      // the run log records the fallback through the step's own checks.
      try {
        await deps.automation.raiseWindow()
      } catch {
        // No window to raise — the step's expected-result check will fail loudly.
      }
    },
  }

  /**
   * The EARLY-CHECK page probe (task 6.5): opens a THROWAWAY tab in the
   * automation window — deliberately NOT registered as a run tab (probe
   * tabs are not run tabs, so the registry stays honest and a closed probe
   * never interrupts a run) — and reports the page's sign-in signal plus,
   * when the caller passes an expected text, whether that text is visible
   * right now (an instant check, no wait). The caller closes the tab via
   * `closeProbe`.
   */
  async function probeSignIn(
    url: string,
    expectedTextVisible?: string,
  ): Promise<{ tabId: number; url: string; signal: SignInSignal; expectedTextVisible: boolean | null }> {
    const windowId = await deps.automation.ensureAutomationWindow()
    const created = await deps.tabs.create({ windowId, url, active: false })
    if (created.id === undefined) throw new Error('chrome.tabs.create returned no id')
    const tabId = created.id
    try {
      await waitForPageReady(tabId)
    } catch (error) {
      // The probe never got a page: close the throwaway tab before failing —
      // a dead probe must not leak tabs in the automation window.
      await closeProbe(tabId)
      throw error
    }

    const corr = await correlation() // likely empty outside a run — the probe commands carry no run identity
    const replies = await fanOut(
      tabId,
      {
        type: 'has-sign-in-signal',
        runId: corr.runId,
        stepId: corr.stepId,
      } satisfies SignInProbeCommand,
      commandTimeout(),
    )
    const signals = replies
      .map((entry) => entry.reply)
      .filter((reply): reply is SignInProbeReply => reply.type === 'sign-in-signal-result')
    const present = signals.find((reply) => reply.present && frameIdForUrl(tabId, reply.url) === 0) ?? signals.find((reply) => reply.present)
    const signal: SignInSignal =
      present !== undefined
        ? { present: true, ...(present.detail !== undefined ? { detail: present.detail } : {}) }
        : { present: false }

    let expected: boolean | null = null
    if (expectedTextVisible !== undefined) {
      // Instant check: a non-positive deadline evaluates once and answers.
      const textReplies = await fanOut(
        tabId,
        {
          type: 'wait-for',
          runId: corr.runId,
          stepId: corr.stepId,
          check: { textVisible: expectedTextVisible },
          deadlineIso: new Date(deps.now().getTime() - 1).toISOString(),
        },
        commandTimeout(),
      )
      const met = textReplies.some((entry) => entry.reply.type === 'wait-for-result' && entry.reply.result.met)
      expected = met
    }

    // The final URL: the top frame's reply when it answered, else any.
    const urls = signals.map((reply) => reply.url).filter((value) => value !== '')
    const topUrl = signals.find((reply) => frameIdForUrl(tabId, reply.url) === 0)?.url
    const finalUrl = topUrl ?? urls[0] ?? url

    return { tabId, url: finalUrl, signal, expectedTextVisible: expected }
  }

  async function closeProbe(tabId: number): Promise<void> {
    try {
      await deps.tabs.remove(tabId)
    } catch {
      // Already gone — nothing to clean up beyond the frame registry.
    }
    frames.delete(tabId)
    notifiedTabs.delete(tabId)
  }

  /**
   * A resumed run's tab can still show the sign-in page although the user
   * has signed in — in another run's tab (one sign-in resumes every run
   * waiting for the site). Loads the wanted page; a tab past its sign-in
   * stays untouched.
   */
  async function leaveSignInPage(entry: OpenSession, url: string): Promise<void> {
    if (deps.tabs.update === undefined) return
    const signal = await entry.session.hasSignInSignal().catch(() => null)
    if (signal?.present !== true) return
    await loadInTab(entry, url)
  }

  /** Loads the address in the entry's tab and waits for the page there. */
  async function loadInTab(entry: OpenSession, url: string): Promise<void> {
    if (deps.tabs.update === undefined) return
    const movesInPage = url.includes('#') && (await entry.session.currentUrl().catch(() => '')).split('#')[0] === url.split('#')[0]
    notifiedTabs.delete(entry.tabId)
    await deps.tabs.update(entry.tabId, { url })
    // Only the NEW page's own announcement counts: the old one still answers.
    const timeoutMs = deps.pageReadyTimeoutMs ?? DEFAULT_PAGE_READY_TIMEOUT_MS
    const deadline = deps.now().getTime() + timeoutMs
    const movedBy = deps.now().getTime() + IN_PAGE_MOVE_MS
    while (!notifiedTabs.has(entry.tabId)) {
      // An address that differs only after "#" may load nothing: the page
      // itself moves there, and never announces itself again.
      if (movesInPage && deps.now().getTime() >= movedBy) {
        notifiedTabs.add(entry.tabId)
        return
      }
      if (deps.now().getTime() >= deadline) await noPage(entry.tabId, timeoutMs)
      await delay(100)
    }
  }

  /**
   * No page answered. A tab that has finished loading holds one the run's
   * script is not in: its address says whether the site sent it elsewhere.
   */
  async function noPage(tabId: number, timeoutMs: number): Promise<never> {
    const timedOut = new AdapterTimeoutError(`page-ready for tab ${tabId}`, timeoutMs)
    const tab = await deps.tabs.get(tabId).catch(() => null)
    if (tab?.status === 'complete') throw new PageNotReadableError(timedOut.message, tab.url)
    throw timedOut
  }

  async function waitForPageReady(tabId: number): Promise<void> {
    const timeoutMs = deps.pageReadyTimeoutMs ?? DEFAULT_PAGE_READY_TIMEOUT_MS
    const deadline = deps.now().getTime() + timeoutMs
    const corr = await correlation()
    for (;;) {
      if (notifiedTabs.has(tabId)) return
      try {
        const reply = await sendCommand(
          tabId,
          { type: 'page-ready', runId: corr.runId, stepId: corr.stepId },
          { frameId: 0, timeoutMs: MIN_COMMAND_TIMEOUT_MS },
        )
        if (reply?.type === 'page-ready-result' && reply.ready) return
      } catch {
        // No receiving end yet (the registered script runs at document_idle):
        // retry until the deadline.
      }
      const remaining = deadline - deps.now().getTime()
      if (remaining <= 0) await noPage(tabId, timeoutMs)
      await delay(Math.min(remaining, 250))
    }
  }

  if (deps.alarms !== undefined) {
    deps.alarms.onCreated((name) => {
      // DEFECT FIX (group 6.6 e2e): a run that pauses `sign-in-requested` at
      // its FIRST step never armed a step watchdog (waiting settles arm
      // nothing), so the pending first-navigate registration below never
      // settled and the automation tab never reached the run-tab registry —
      // the task-6.4 page-ready observation maps tabs to runs THROUGH that
      // registry, so the sign-in could never be observed and the run sat
      // waiting until its late-window expiry. The `signin-expire:<runId>`
      // arm (finalizeWaiting, task 6.4) is the host's wait-time signal this
      // module already observes: settling the SAME pending registration on
      // it gives first-step sign-in pauses their tab registration too.
      const step = parseStepAlarmName(name)
      if (step !== null) {
        void settlePendingRegistration(step.runId)
        void pump()
        return
      }
      const expired = parseSignInExpireAlarmName(name)
      if (expired !== null) void settlePendingRegistration(expired)
    })
  }

  // The PageAdapter port plus the sign-in flow's additive surfaces (task
  // 6.1/6.5): the session probe rides the frozen command set's plumbing, the
  // early-check probe and closer are consumed by the background's wiring.
  // `settleRunTab` (fix regression): the host's sign-in WAIT finalization
  // adopts the pending first-navigate tab — an on-demand first-step pause
  // arms no expiry alarm, so the alarm-driven settle path below can never
  // fire for it (the step watchdog arms nothing on a waiting settle too).
  // The download surfaces (task group 7): `downloadCommand` routes the
  // hooks' content commands across frames, `currentTabId` feeds the hooks'
  // per-site logic, and `attachDownloads` is the background's one-time
  // wiring call (the port field stays a getter over the single slot).
  return Object.assign(adapter, {
    probeSignIn,
    closeProbe,
    settleRunTab: (runId: string): Promise<void> => settlePendingRegistration(runId),
    downloadCommand,
    currentTabId: async (): Promise<number | null> => {
      const entry = await latestLiveSession()
      return entry?.tabId ?? null
    },
    attachDownloads(hooks: DownloadHooks): void {
      downloadHooksRef.value = hooks
    },
    attachPageCaptureSaver(save: PageCaptureSaver): void {
      captureSaverRef.value = save
    },
  })
}
