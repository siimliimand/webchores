/**
 * In-memory `PageAdapter` implementation for engine tests (task 3.1).
 *
 * Pages are scripted as `FakePageScript`s matched by URL prefix (longest
 * prefix wins). Scripting vocabulary:
 * - `elements` — fake elements; `matchLocatorIndex: 0` means "this element
 *   answers locators[0]" (index-scripted resolution, honouring the locator's
 *   declared match), `locators` lists exact locator strings the element
 *   answers for `dispatch` and `elementPresent` waits.
 * - reactions — an element's `onEvent` fires when an event is dispatched
 *   onto it: `goto` moves the page (URL change), `reveal` makes text visible,
 *   `setField` sets the field value, `showCaptcha` arms the captcha probe.
 * - injections — `redirectsTo` (openPage lands elsewhere, for off-site
 *   tests), `captcha` (probe true), `waitFor` (canned wait outcome),
 *   `stall` (the named call never resolves — watchdog territory; use
 *   `releaseStalls()` to unblock), and `elements: []` (matchesNothing:
 *   every locator fails).
 *
 * The fake never lets time pass: `waitFor` answers immediately from its
 * script. Waiting and deadlines are the host's concern (watchdog alarms);
 * tests inject a `FakeClock` for timestamps and drive events themselves.
 */

import type {
  ArmToken,
  DownloadHooks,
  DownloadMethod,
  DownloadOutcome,
  OpenPageOptions,
  PageAdapter,
  PageAdapterCapabilities,
  PageSession,
  PlainEvent,
  ReadResult,
  WaitCheck,
  WaitOutcome,
} from './adapter'

/** Injectable clock: the engine sees only `now()`. */
export class FakeClock {
  private ms: number

  constructor(at?: string | number) {
    this.ms = typeof at === 'string' ? new Date(at).getTime() : (at ?? 0)
  }

  now(): Date {
    return new Date(this.ms)
  }

  /** Move the clock forward; returns the new time for convenience. */
  advance(ms: number): Date {
    this.ms += ms
    return this.now()
  }

  set(at: string | number): void {
    this.ms = typeof at === 'string' ? new Date(at).getTime() : at
  }
}

/** What an element does when an event is dispatched onto it. */
export interface FakeReaction {
  /** Navigate the page to this URL. */
  goto?: string
  /** Text that becomes visible afterwards (satisfies `textVisible`). */
  reveal?: string
  /** Field value set afterwards (satisfies `fieldEquals`). */
  setField?: string
  /** A captcha appears afterwards. */
  showCaptcha?: boolean
}

export interface FakeElement {
  /** 0-based index into a target's `locators` this element answers in `read()`. */
  matchLocatorIndex?: number
  /** Exact locator strings this element answers in `dispatch()` / `elementPresent`. */
  locators?: string[]
  text?: string
  tag?: string
  fieldValue?: string
  onEvent?: FakeReaction
}

export type StallPoint = 'openPage' | 'waitFor' | 'dispatch' | 'read' | 'captchaProbe'

export interface FakePageScript {
  /** Matched as a URL prefix against the requested URL; longest match wins. */
  urlPrefix: string
  elements?: FakeElement[]
  /** Captcha probe answers true. */
  captcha?: boolean
  /** `openPage` lands on this URL instead of the requested one (redirect). */
  redirectsTo?: string
  /** Canned `waitFor` outcome; when omitted the fake derives it from elements. */
  waitFor?: { met: boolean; observed?: string }
  /** Page-level field value used by `fieldEquals` when no element declares one. */
  fieldValue?: string
  /** The named call never resolves until `releaseStalls()`; true stalls everything. */
  stall?: StallPoint | true
}

/** Convenience: a page where every locator fails (the matchesNothing injection). */
export function matchesNothingPage(urlPrefix: string): FakePageScript {
  return { urlPrefix, elements: [] }
}

interface LiveSessionState {
  requestedUrl: string
  url: string
  script: FakePageScript
  revealed: string[]
  fieldValue: string | undefined
  captcha: boolean
  closed: boolean
}

class FakePageSession implements PageSession {
  readonly state: LiveSessionState
  private readonly adapter: FakePageAdapter

  constructor(adapter: FakePageAdapter, state: LiveSessionState) {
    this.adapter = adapter
    this.state = state
  }

  async currentUrl(): Promise<string> {
    return this.state.url
  }

  async dispatch(locator: string, event: PlainEvent): Promise<void> {
    await this.adapter.gate('dispatch', this.state.script)
    const element = this.findElementByLocator(locator)
    if (element === undefined) {
      throw new Error(`FakePageSession: no scripted element answers locator "${locator}"`)
    }
    if (element.onEvent === undefined) return
    const reaction = element.onEvent
    if (reaction.goto !== undefined) this.state.url = reaction.goto
    if (reaction.reveal !== undefined) this.state.revealed.push(reaction.reveal)
    if (reaction.setField !== undefined) this.state.fieldValue = reaction.setField
    if (reaction.showCaptcha === true) this.state.captcha = true
    void event
  }

  async read(target: { locators: string[] }): Promise<ReadResult> {
    await this.adapter.gate('read', this.state.script)
    // Index-scripted resolution: element A answers locators[0], element B
    // locators[1], as the test declared.
    for (let index = 0; index < target.locators.length; index++) {
      const locator = target.locators[index]
      const element = this.state.script.elements?.find((el) => el.matchLocatorIndex === index)
      if (element !== undefined) {
        return {
          matched: true,
          locatorIndex: index,
          matchedLocator: locator ?? null,
          text: element.text ?? '',
          tag: element.tag,
          fieldValue: element.fieldValue,
        }
      }
    }
    return { matched: false, locatorIndex: null, matchedLocator: null, text: '' }
  }

  async waitFor(check: WaitCheck, deadline: Date): Promise<WaitOutcome> {
    await this.adapter.gate('waitFor', this.state.script)
    const canned = this.state.script.waitFor
    if (canned !== undefined) return { met: canned.met, observed: canned.observed }

    if (this.deriveMet(check)) return { met: true, observed: this.state.fieldValue }
    // The fake never lets time pass: an unmet condition answers immediately
    // (met: false). The deadline is the host's watchdog business; adapters
    // must return promptly once it is past.
    void deadline
    return { met: false, observed: this.state.fieldValue }
  }

  private deriveMet(check: WaitCheck): boolean {
    const results: boolean[] = []
    if (check.textVisible !== undefined) {
      const wanted = check.textVisible
      const inElements = (this.state.script.elements ?? []).some((el) => (el.text ?? '').includes(wanted))
      const revealed = this.state.revealed.some((text) => text.includes(wanted))
      results.push(inElements || revealed)
    }
    if (check.fieldEquals !== undefined) {
      const value =
        this.state.fieldValue ??
        (this.state.script.elements ?? []).find((el) => el.fieldValue !== undefined)?.fieldValue
      results.push(value === check.fieldEquals)
    }
    if (check.elementPresent !== undefined) {
      results.push(this.findElementByLocator(check.elementPresent) !== undefined)
    }
    return results.every((met) => met)
  }

  private findElementByLocator(locator: string): FakeElement | undefined {
    return (this.state.script.elements ?? []).find((el) => el.locators?.includes(locator) === true)
  }

  async isCaptchaPresent(): Promise<boolean> {
    await this.adapter.gate('captchaProbe', this.state.script)
    return this.state.captcha
  }

  async close(): Promise<void> {
    this.state.closed = true
  }
}

export interface FakePageAdapterOptions {
  clock?: FakeClock
  pages?: FakePageScript[]
  downloads?: DownloadHooks | null
}

/**
 * The fake adapter. Records what the engine triggered (`openedUrls`,
 * `automationWindowOpened`, `windowStateFallbackCalled`) so tests can assert
 * on port usage without a real browser.
 */
export class FakePageAdapter implements PageAdapter {
  readonly capabilities: PageAdapterCapabilities
  readonly clock: FakeClock
  readonly pages: FakePageScript[]
  downloads: DownloadHooks | null

  readonly openedUrls: string[] = []
  automationWindowOpened = false
  windowStateFallbackCalled = false
  private readonly sessions: LiveSessionState[] = []
  private pendingStalls: Array<() => void> = []

  constructor(opts: FakePageAdapterOptions = {}) {
    this.clock = opts.clock ?? new FakeClock()
    this.pages = opts.pages ?? []
    this.downloads = opts.downloads ?? null
    this.capabilities = {
      trustedEventsOnly: false,
      downloadHooks: this.downloads !== null,
      observerWaits: true,
    }
  }

  /** Add or replace a page script mid-test (e.g. captcha solved, page drifted). */
  addPage(script: FakePageScript): void {
    this.pages.push(script)
  }

  async openPage(url: string, opts?: OpenPageOptions): Promise<PageSession> {
    this.openedUrls.push(url)
    if (opts?.reuseExisting === true) {
      const existing = this.sessions.find((s) => !s.closed && s.requestedUrl === url)
      if (existing !== undefined) return new FakePageSession(this, existing)
    }
    const script = this.scriptFor(url)
    await this.gate('openPage', script)
    const state: LiveSessionState = {
      requestedUrl: url,
      url: script.redirectsTo ?? url,
      script,
      revealed: [],
      fieldValue: script.fieldValue,
      captcha: script.captcha ?? false,
      closed: false,
    }
    this.sessions.push(state)
    return new FakePageSession(this, state)
  }

  async currentSession(): Promise<PageSession | null> {
    const live = this.sessions.filter((s) => !s.closed)
    const last = live[live.length - 1]
    return last === undefined ? null : new FakePageSession(this, last)
  }

  async openAutomationWindow(): Promise<void> {
    this.automationWindowOpened = true
  }

  async windowStateFallback(): Promise<void> {
    this.windowStateFallbackCalled = true
  }

  /** Resolve every stalled call; the calls then complete normally. */
  releaseStalls(): void {
    for (const release of this.pendingStalls) release()
    this.pendingStalls = []
  }

  /** All live (unclosed) session URLs, for boundary/redirect assertions. */
  liveSessionUrls(): string[] {
    return this.sessions.filter((s) => !s.closed).map((s) => s.url)
  }

  /** The user solved every captcha on live sessions; a resumed run passes the probe. */
  solveCaptcha(): void {
    for (const session of this.sessions) session.captcha = false
  }

  private scriptFor(url: string): FakePageScript {
    let best: FakePageScript | undefined
    for (const page of this.pages) {
      if (!url.startsWith(page.urlPrefix)) continue
      if (best === undefined || page.urlPrefix.length > best.urlPrefix.length) best = page
    }
    // Default: a blank page with no elements — every locator and every
    // derived wait fails on it.
    return best ?? { urlPrefix: '', elements: [] }
  }

  /**
   * Resolves immediately unless the script injects a stall for this point.
   * Internal: the session objects call back into it.
   */
  async gate(point: StallPoint, script: FakePageScript): Promise<void> {
    const stalled = script.stall === true || script.stall === point
    if (!stalled) return
    await new Promise<void>((resolve) => {
      this.pendingStalls.push(resolve)
    })
  }
}

/** Scripted arm/await pair recording the requested methods, for download-step tests (task 7). */
export function fakeDownloadHooks(outcome: DownloadOutcome): DownloadHooks & {
  armedMethods: DownloadMethod[][]
} {
  const armedMethods: DownloadMethod[][] = []
  return {
    armedMethods,
    armDownload: async (requested: readonly DownloadMethod[]): Promise<ArmToken> => {
      armedMethods.push([...requested])
      return { id: 'arm-1' }
    },
    awaitDownload: async (): Promise<DownloadOutcome> => outcome,
  }
}
