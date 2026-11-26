/**
 * The `PageAdapter` port (design.md decision 2).
 *
 * The interpreter is a pure core: it knows nothing about `chrome.*`, the DOM
 * or real time sources. Everything it needs from the browser is expressed
 * here, and the extension supplies the implementation (task 4.7). The core is
 * tested against `fakeAdapter.ts`.
 *
 * Contract notes the port carries:
 * - Plain DOM events only. There is no trusted-input channel anywhere in this
 *   port — no `chrome.debugger`, no CDP. A site that ignores plain events
 *   surfaces as a failed expected-result check, never as a silent pass.
 * - Waiting happens in the page. `waitFor` is observer-based inside the
 *   adapter; the engine never polls and never sets timers.
 * - Window management stays host-side (`openAutomationWindow` /
 *   `windowStateFallback` exist so the run can record the fallback), but the
 *   port exposes capability flags so the core can refuse an adapter that
 *   would break its contract.
 */

import type { Expectations, Target } from '@bwa/workflow-schema'

/**
 * A locator string in the v1 locator syntax (`role=…`, `label=…`, `attr:x=…`,
 * `text=…`, `css=…`, `pos=x,y`); `parseLocator` in the schema package gives
 * its class and rank. Locators are tried in the target's declared order.
 */
export type Locator = string

/**
 * The expected-result declaration of a step. Shapes coincide with the
 * schema package's `Expectations`; `mime` / `minBytes` / `maxBytes` apply to
 * download steps only (task group 7) and are ignored by page-step checks.
 */
export type Expectation = Expectations

/** The page-level subset of `Expectations` an in-page observer can wait for. */
export type WaitCheck = Pick<Expectations, 'textVisible' | 'fieldEquals' | 'elementPresent'>

/** Outcome of an observer wait: met, or the deadline passed first. */
export interface WaitOutcome {
  met: boolean
  /** The observed field value for `fieldEquals` checks (page content — never log it). */
  observed?: string
}

/**
 * An event dispatched through ordinary DOM APIs. The union is deliberately
 * closed: the port's contract states no trusted-input channels, so there is
 * nothing here a real user event could do that this union cannot express.
 */
export type PlainEvent =
  | { kind: 'click' }
  | { kind: 'input'; text: string }
  | { kind: 'change'; value: string }
  | { kind: 'submit' }

/**
 * Whether the page currently shows a sign-in signal (task 6.1, design.md
 * decision 10): a sign-in form (password field, or a username field with
 * sign-in autocomplete hints), tuned on the soak sites. JSON-friendly so it
 * can ride messages and logs; `detail` is log-safe (what matched, never
 * page content).
 */
export interface SignInSignal {
  present: boolean
  /** What matched, or why the probe answered absent (log-safe). */
  detail?: string
}

/** What `read` learned about a target, for ranked-locator logging (task 3.4). */
export interface ReadResult {
  matched: boolean
  /** 0-based index into `target.locators` that matched; null when nothing matched. */
  locatorIndex: number | null
  /** The locator string that matched; null when nothing matched. */
  matchedLocator: string | null
  /** Nearby text of the matched element (page content — never log it). */
  text: string
  tag?: string
  /** The element's field value, when it is a field (for `fieldEquals`). */
  fieldValue?: string
}

/** One open page the run acts in. The engine holds no DOM references. */
export interface PageSession {
  /** The page's current URL (after any redirect). */
  currentUrl(): Promise<string>
  /**
   * Dispatch a plain DOM event onto the element the locator matches. The
   * contract states no trusted-input channels: a site that ignores the event
   * simply fails its step's expected result later.
   */
  dispatch(locator: Locator, event: PlainEvent): Promise<void>
  /**
   * Resolve a target by trying its locators in declared order. Returns which
   * locator index matched so the run log can record fallback matches.
   */
  read(target: Target): Promise<ReadResult>
  /**
   * Wait in the page, observer-based, until every declared condition holds or
   * the deadline passes. NEVER polls from the engine; adapters must return
   * promptly when the deadline is already past.
   */
  waitFor(check: WaitCheck, deadline: Date): Promise<WaitOutcome>
  /** Captcha probe (task 3.10): true means the run must pause for the user. */
  isCaptchaPresent(): Promise<boolean>
  /**
   * Sign-in signal probe (task 6.1, design.md decision 10): does the page
   * show a sign-in form? An honest heuristic (password field, username field
   * with sign-in autocomplete hints, sign-in-shaped form); the ENGINE gates
   * `onFail: request_sign_in` on it — absent signal + expected page missing
   * means a broken page report, not a sign-in request. The "tab left the
   * workflow's sites" signal is computed ENGINE-side from `currentUrl()`,
   * not here.
   */
  hasSignInSignal(): Promise<SignInSignal>
  close(): Promise<void>
}

/** Methods of design decision 11, in per-step preference order. */
export type DownloadMethod = 'fetch' | 'blob-catch' | 'watch'

/** Opaque handle returned by `armDownload`. */
export interface ArmToken {
  readonly id: string
}

/** Download metadata, for the watch method where bytes are unavailable. */
export interface DownloadMetadata {
  readonly filename?: string
  readonly mimeType?: string
  readonly bytes?: number
}

/** What a download produced: captured bytes or watched metadata, plus the method that worked. */
export type DownloadOutcome =
  | {
      ok: true
      method: DownloadMethod
      /** Captured bytes (fetch / blob-catch); absent for the watch method. */
      bytes?: Uint8Array
      metadata?: DownloadMetadata
    }
  | { ok: false; reason: 'deadline' | 'interrupted' | 'cancelled'; message?: string }

/**
 * Arming and capturing for download steps (design decision 11): arm the
 * chosen methods, act on the page, then await whichever fires. Split into two
 * calls so the acting (the click) happens between arm and await.
 */
export interface DownloadHooks {
  armDownload(methods: readonly DownloadMethod[]): Promise<ArmToken>
  awaitDownload(token: ArmToken, deadline: Date): Promise<DownloadOutcome>
}

/**
 * Capability flags an adapter reports about itself. The core refuses an
 * adapter whose flags would break the v1 contract (see `startRun`).
 */
export interface PageAdapterCapabilities {
  /**
   * true when the adapter could only deliver TRUSTED input (debugger/CDP).
   * The v1 interpreter refuses such adapters: it must act through plain DOM
   * events, so honest adapters report false.
   */
  trustedEventsOnly: boolean
  /** true when `downloads` is non-null and download steps can arm/capture. */
  downloadHooks: boolean
  /** true when `waitFor` is observer-based in the page, not engine polling. */
  observerWaits: boolean
}

export interface OpenPageOptions {
  /**
   * Reuse the adapter's live session for this exact URL instead of opening
   * another tab — e.g. a navigate step re-running after a captcha pause.
   * Adapters decide what "reuse" means for their window management.
   */
  reuseExisting?: boolean
}

/**
 * The port the engine talks to. The adapter is stateful on purpose: acting
 * steps (task 3.5) reach the run's current page through `currentSession()`,
 * while a navigate step creates its session via `openPage`.
 */
export interface PageAdapter {
  readonly capabilities: PageAdapterCapabilities
  /**
   * Open (or reuse) the run's own page for a URL. The site boundary is
   * enforced by the engine BEFORE this call (resolved URL) and again AFTER it
   * (the session's current URL, in case the page redirected) — the adapter
   * must not inject anything into tabs it did not open.
   */
  openPage(url: string, opts?: OpenPageOptions): Promise<PageSession>
  /** The run's current live page session, or null when none is open. */
  currentSession(): Promise<PageSession | null>
  /**
   * Open the run's own automation window (host-side window management; the
   * engine only triggers it at run start / restart).
   */
  openAutomationWindow(): Promise<void>
  /**
   * The window-state fallback for pages that draw content only when visible.
   * The run log must record it (baseline requirement "own windows only").
   */
  windowStateFallback(): Promise<void>
  /** Download hooks, or null when the optional `downloads` permission is absent. */
  readonly downloads: DownloadHooks | null
}
