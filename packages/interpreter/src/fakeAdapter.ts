/**
 * In-memory `PageAdapter` implementation for engine tests (task 3.1).
 *
 * Pages are scripted as `FakePageScript`s matched by URL prefix (longest
 * prefix wins). Scripting vocabulary:
 * - `elements` — fake elements; `matchLocatorIndex: 0` means "this element
 *   answers locators[0]" (index-scripted resolution, honouring the locator's
 *   declared match; when such an element also declares `locators`, it only
 *   answers strings consistent with that index), `locators` lists exact
 *   locator strings an element WITHOUT a `matchLocatorIndex` answers for
 *   `read`, `dispatch` and `elementPresent` waits.
 * - counting (task 2.1): `read` reports HOW MANY elements answer the first
 *   matching locator (`matchCount`); script SEVERAL elements answering the
 *   same locator to stage an ambiguity — the engine turns that into
 *   AMBIGUOUS_MATCH for uniqueness-bound steps.
 * - `within` scopes (task 2.3): elements declare `role` (scope candidates,
 *   matched against the scope's role + contained text) and `inside` (the
 *   `id` of the container they sit in). A target with `within` resolves to
 *   exactly one container first; only elements inside it answer the target's
 *   locators, and the session's `dispatch` re-resolves inside that container
 *   — the real in-page side must do the same.
 * - reactions — an element's `onEvent` fires when an event is dispatched
 *   onto it: `goto` moves the page (URL change), `reveal` makes text visible,
 *   `setField` sets the field value, `showCaptcha` arms the captcha probe.
 * - injections — `redirectsTo` (openPage lands elsewhere, for off-site
 *   tests), `captcha` (probe true), `waitFor` (canned wait outcome),
 *   `stall` (the named call never resolves — watchdog territory; use
 *   `releaseStalls()` to unblock), and `elements: []` (matchesNothing:
 *   every locator fails).
 *
 * Event kinds and fields:
 * - `input` and `change` events set the session's field value (the plain
 *   event's observable effect on a field), on top of the element's
 *   reactions; `click` / `submit` fire reactions only.
 * - `appearsAfterMs` on an element makes it ABSENT until that many ms after
 *   the session opened — deferred content for `wait_for` tests. On such
 *   pages `waitFor` emulates an in-page observer: it re-checks on every
 *   injected-clock advance and answers `met: false` once the deadline has
 *   passed. Pages without deferred elements answer immediately (the
 *   original behaviour), which keeps the older tests synchronous.
 *
 * The fake never advances time itself: tests drive the injected `FakeClock`
 * and the deferred waits wake on each advance. Waiting and deadlines are
 * the host's concern (watchdog alarms); tests inject a `FakeClock` for
 * timestamps and drive events themselves.
 */

import type {
  ArmToken,
  DownloadHooks,
  DownloadMethod,
  DownloadOutcome,
  OpenPageOptions,
  PageAdapter,
  PageAdapterCapabilities,
  PageCaptureOutcome,
  PageCaptureRequest,
  PageSession,
  PlainEvent,
  ReadResult,
  SignInSignal,
  WaitCheck,
  WaitOutcome,
} from './adapter'
import type { Within } from '@bwa/workflow-schema'

/** Injectable clock: the engine sees only `now()`. */
export class FakeClock {
  private ms: number
  private readonly listeners: Array<() => void> = []

  constructor(at?: string | number) {
    this.ms = typeof at === 'string' ? new Date(at).getTime() : (at ?? 0)
  }

  now(): Date {
    return new Date(this.ms)
  }

  /** Move the clock forward; returns the new time for convenience. */
  advance(ms: number): Date {
    this.ms += ms
    this.notify()
    return this.now()
  }

  set(at: string | number): void {
    this.ms = typeof at === 'string' ? new Date(at).getTime() : at
    this.notify()
  }

  /** Subscribes to clock movement (fake observer waits wake on advances). */
  onAdvance(listener: () => void): () => void {
    this.listeners.push(listener)
    return () => {
      const index = this.listeners.indexOf(listener)
      if (index >= 0) this.listeners.splice(index, 1)
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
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
  /**
   * The element is absent until this many ms after the session opened
   * (deferred content): `read` does not match it and waits do not see it
   * until the injected clock has moved that far.
   */
  appearsAfterMs?: number
  /**
   * Element id, referenced by other elements' `inside` — the scripting
   * vocabulary for `within` scopes (task 2.3).
   */
  id?: string
  /**
   * The element's role for `within` scope resolution: a present element
   * whose `role` equals the scope's role and whose `text` contains the
   * scope's (engine-interpolated) `containsText` is a container candidate.
   */
  role?: string
  /**
   * The `id` of the container element this element sits inside. When a
   * target declares `within`, only elements inside the ONE resolved
   * container answer its locators, and the session's dispatch re-resolves
   * inside that same container (what the real in-page side must do too).
   */
  inside?: string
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
  /**
   * The page shows a sign-in form (task 6.1): `true` → present with the
   * default detail; a string → present with that detail. Absent → the
   * default `{ present: false }`. `FakePageAdapter.armSignInSignal`
   * overrides every script (the "arm it" test helper).
   */
  signInSignal?: boolean | string
  /** Page-level field value used by `fieldEquals` when no element declares one. */
  fieldValue?: string
  /** The named call never resolves until `releaseStalls()`; true stalls everything. */
  stall?: StallPoint | true
  /**
   * Canned `capturePage` outcome for save_page steps (task 7.7). Absent → the
   * adapter-wide arming (`armCaptureOutcome`) applies, else the happy
   * default (the requested file saved, mime derived from the kind).
   */
  capturePage?: PageCaptureOutcome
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
  /** The clock time at which the session opened (`appearsAfterMs` measures from here). */
  openedAtMs: number
  /**
   * The container the LAST scoped `read` resolved (its element `id`), or
   * undefined after an unscoped read. Dispatch re-resolves inside it —
   * the fake's model of the real adapter's in-page dispatch, which must
   * also stay inside the scope the engine resolved.
   */
  scopedContainerId: string | undefined
}

class FakePageSession implements PageSession {
  readonly state: LiveSessionState
  private readonly adapter: FakePageAdapter

  constructor(adapter: FakePageAdapter, state: LiveSessionState) {
    this.adapter = adapter
    this.state = state
  }

  /** Elements whose `appearsAfterMs` has not elapsed yet are not on the page. */
  private presentElements(): FakeElement[] {
    const elapsed = this.adapter.clock.now().getTime() - this.state.openedAtMs
    return (this.state.script.elements ?? []).filter(
      (el) => el.appearsAfterMs === undefined || el.appearsAfterMs <= elapsed,
    )
  }

  private hasDeferredElements(): boolean {
    return (this.state.script.elements ?? []).some((el) => el.appearsAfterMs !== undefined)
  }

  async currentUrl(): Promise<string> {
    return this.state.url
  }

  async dispatch(locator: string, event: PlainEvent): Promise<void> {
    await this.adapter.gate('dispatch', this.state.script)
    const scoped = this.state.scopedContainerId
    const element = this.presentElements().find(
      (el) =>
        el.locators?.includes(locator) === true &&
        (scoped === undefined || el.inside === scoped || el.id === scoped),
    )
    if (element === undefined) {
      throw new Error(`FakePageSession: no scripted element answers locator "${locator}"`)
    }
    // Plain events have plain effects: typing and change events land in the
    // field value, which is what `fieldEquals` checks observe.
    if (event.kind === 'input') this.state.fieldValue = event.text
    if (event.kind === 'change') this.state.fieldValue = event.value
    if (element.onEvent === undefined) return
    const reaction = element.onEvent
    if (reaction.goto !== undefined) this.state.url = reaction.goto
    if (reaction.reveal !== undefined) this.state.revealed.push(reaction.reveal)
    if (reaction.setField !== undefined) this.state.fieldValue = reaction.setField
    if (reaction.showCaptcha === true) this.state.captcha = true
  }

  /**
   * Which scripting mechanism answers a locator for an element: an element
   * declaring `matchLocatorIndex` answers positionally — locators[index] —
   * and, when it also declares `locators`, only for strings consistent with
   * that index (a mirrored target list must not make the element answer a
   * locator it only carries for `dispatch`). An element with only `locators`
   * answers those exact strings — the way several elements stage an
   * ambiguity for the counting (task 2.1).
   */
  private answers(el: FakeElement, index: number, locator: string): boolean {
    if (el.matchLocatorIndex !== undefined) {
      if (el.matchLocatorIndex !== index) return false
      return el.locators === undefined || el.locators.includes(locator)
    }
    return el.locators?.includes(locator) === true
  }

  async read(target: { locators: string[]; within?: Within }): Promise<ReadResult> {
    await this.adapter.gate('read', this.state.script)
    const present = this.presentElements()
    const miss: ReadResult = { matched: false, locatorIndex: null, matchedLocator: null, text: '' }

    // `within` scope first (task 2.3): exactly ONE container — a present
    // element with the scope's role whose text contains the (engine-
    // interpolated) containsText — or the read reports the scope outcome
    // and the engine writes the failure. The elements inside the resolved
    // container are the only locator candidates afterwards.
    if (target.within !== undefined) {
      const scope = target.within
      const containers = present.filter(
        (el) => el.role === scope.role && (el.text ?? '').includes(scope.containsText),
      )
      if (containers.length !== 1) {
        this.state.scopedContainerId = undefined
        return {
          ...miss,
          scope:
            containers.length === 0
              ? { kind: 'not-found', count: 0 }
              : { kind: 'ambiguous', count: containers.length },
        }
      }
      const container = containers[0]
      if (container === undefined || container.id === undefined) {
        // A scope container without an id cannot be referenced by `inside`;
        // treat it as not found (a scripting gap, reported loudly).
        this.state.scopedContainerId = undefined
        return { ...miss, scope: { kind: 'not-found', count: 0 } }
      }
      this.state.scopedContainerId = container.id
    } else {
      this.state.scopedContainerId = undefined
    }
    const scoped = this.state.scopedContainerId

    // Ranked resolution (task 3.4) with counting (task 2.1): the FIRST
    // locator with any answering element wins — zero answers fall through
    // to the next locator — and the answer count rides the result so the
    // engine can enforce uniqueness (design decision 2). Several answers
    // are NOT resolved here: picking among them is the engine's call.
    for (let index = 0; index < target.locators.length; index++) {
      const locator = target.locators[index]
      if (locator === undefined) continue
      const answering = present.filter(
        (el) => this.answers(el, index, locator) && (scoped === undefined || el.inside === scoped),
      )
      if (answering.length === 0) continue
      const element = answering[0]
      if (element === undefined) continue
      return {
        matched: true,
        locatorIndex: index,
        matchedLocator: locator,
        text: element.text ?? '',
        tag: element.tag,
        fieldValue: element.fieldValue,
        matchCount: answering.length,
      }
    }
    return miss
  }

  async waitFor(check: WaitCheck, deadline: Date): Promise<WaitOutcome> {
    await this.adapter.gate('waitFor', this.state.script)
    const canned = this.state.script.waitFor
    if (canned !== undefined) return { met: canned.met, observed: canned.observed }

    if (!this.hasDeferredElements()) {
      // No deferred content: answer immediately (the fake never lets time
      // pass; deadlines are the host watchdog's business).
      if (this.deriveMet(check)) return { met: true, observed: this.state.fieldValue }
      void deadline
      return { met: false, observed: this.state.fieldValue }
    }

    // Deferred content: emulate the in-page observer. Re-check on every
    // injected-clock advance; once the deadline is past, answer unmet.
    for (;;) {
      if (this.deriveMet(check)) return { met: true, observed: this.state.fieldValue }
      if (this.adapter.clock.now().getTime() >= deadline.getTime()) {
        return { met: false, observed: this.state.fieldValue }
      }
      await this.adapter.waitForTick()
    }
  }

  private deriveMet(check: WaitCheck): boolean {
    const present = this.presentElements()
    const results: boolean[] = []
    if (check.textVisible !== undefined) {
      const wanted = check.textVisible
      const inElements = present.some((el) => (el.text ?? '').includes(wanted))
      const revealed = this.state.revealed.some((text) => text.includes(wanted))
      results.push(inElements || revealed)
    }
    if (check.fieldEquals !== undefined) {
      const value =
        this.state.fieldValue ??
        present.find((el) => el.fieldValue !== undefined)?.fieldValue
      results.push(value === check.fieldEquals)
    }
    if (check.elementPresent !== undefined) {
      const wanted = check.elementPresent
      results.push(present.find((el) => el.locators?.includes(wanted) === true) !== undefined)
    }
    return results.every((met) => met)
  }

  async isCaptchaPresent(): Promise<boolean> {
    await this.adapter.gate('captchaProbe', this.state.script)
    return this.state.captcha
  }

  /**
   * The sign-in signal probe (task 6.1): the adapter-wide arming wins, then
   * the page script's declaration, then the default `{ present: false }`.
   */
  async hasSignInSignal(): Promise<SignInSignal> {
    const armed = this.adapter.armedReader()
    if (armed !== undefined) return { present: true, detail: armed }
    const scripted = this.state.script.signInSignal
    if (scripted === true) return { present: true, detail: 'sign-in form present' }
    if (typeof scripted === 'string') return { present: true, detail: scripted }
    return { present: false }
  }

  /**
   * The save_page capture (task 7.7): records the request, then the
   * adapter-wide arming wins, then the page script's canned outcome, then
   * the happy default (the requested file saved; mime derived from the
   * kind, 1 KiB of bytes — the fake never holds the real serialization).
   */
  async capturePage(opts: PageCaptureRequest): Promise<PageCaptureOutcome> {
    this.adapter.captureRequests.push({ kind: opts.kind, filename: opts.filename })
    const armed = this.adapter.armedCapture
    if (armed !== undefined) return armed
    const scripted = this.state.script.capturePage
    if (scripted !== undefined) return scripted
    return {
      ok: true,
      metadata: {
        filename: opts.filename,
        mimeType: opts.kind === 'html' ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8',
        bytes: 1024,
      },
    }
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
  /** Adapter-wide sign-in signal arming (see `armSignInSignal`); undefined = off. */
  private armedSignal?: { detail: string }
  /** The sessions read the arming through this accessor (private field). */
  armedReader(): string | undefined {
    return this.armedSignal?.detail
  }
  /**
   * Adapter-wide capture arming for save_page tests (see `armCaptureOutcome`);
   * undefined = the per-script declarations / the happy default apply.
   */
  private armedCaptureOutcome?: PageCaptureOutcome
  /** The sessions read the capture arming through this accessor. */
  get armedCapture(): PageCaptureOutcome | undefined {
    return this.armedCaptureOutcome
  }
  /** Every `capturePage` request the engine made, in order (test assertions). */
  readonly captureRequests: PageCaptureRequest[] = []
  private readonly sessions: LiveSessionState[] = []
  private readonly tickWaiters: Array<() => void> = []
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
    // Deferred waits wake whenever the injected clock moves.
    this.clock.onAdvance(() => {
      for (const wake of this.tickWaiters.splice(0)) wake()
    })
  }

  /** Add or replace a page script mid-test (e.g. captcha solved, page drifted). */
  addPage(script: FakePageScript): void {
    this.pages.push(script)
  }

  /**
   * Arm the sign-in signal for EVERY session (existing and future) — the
   * test helper for the sign-in gate (task 6.1). `disarmSignInSignal`
   * returns to the per-script declarations / the absent default.
   */
  armSignInSignal(detail = 'sign-in form present'): void {
    this.armedSignal = { detail }
  }

  disarmSignInSignal(): void {
    this.armedSignal = undefined
  }

  /**
   * Arm the capture outcome for EVERY session (existing and future) — the
   * test helper for save_page failure paths (task 7.7), mirroring
   * `armSignInSignal`. `disarmCaptureOutcome` returns to the per-script
   * declarations / the happy default.
   */
  armCaptureOutcome(outcome: PageCaptureOutcome): void {
    this.armedCaptureOutcome = outcome
  }

  disarmCaptureOutcome(): void {
    this.armedCaptureOutcome = undefined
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
      openedAtMs: this.clock.now().getTime(),
      scopedContainerId: undefined,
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

  /**
   * Resolves on the next injected-clock advance — the wake-up primitive for
   * the fake's deferred (observer-style) waits.
   */
  waitForTick(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.tickWaiters.push(resolve)
    })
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
export function fakeDownloadHooks(
  outcome: DownloadOutcome,
): DownloadHooks & {
  armedMethods: DownloadMethod[][]
  armedOptions: (import('./adapter').DownloadArmOptions | undefined)[]
} {
  const armedMethods: DownloadMethod[][] = []
  const armedOptions: (import('./adapter').DownloadArmOptions | undefined)[] = []
  return {
    armedMethods,
    armedOptions,
    armDownload: async (requested: readonly DownloadMethod[], opts?: import('./adapter').DownloadArmOptions): Promise<ArmToken> => {
      armedMethods.push([...requested])
      armedOptions.push(opts)
      return { id: 'arm-1' }
    },
    awaitDownload: async (): Promise<DownloadOutcome> => outcome,
  }
}
