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
  /**
   * How many VISIBLE elements the matched locator saw (task 2.1,
   * harden-run-correctness). Resolution stops at the FIRST locator with any
   * visible match — a locator with zero matches falls through to the next
   * one, as before — and this count tells the engine 1 from N: the ENGINE
   * enforces the no-fall-through uniqueness policy per step type (design
   * decision 2), failing uniqueness-bound steps with `AMBIGUOUS_MATCH`
   * instead of guessing among the candidates. A scoped list `extract` is
   * the one step that EXPECTS the multiplicity (its rows).
   */
  matchCount?: number
  /**
   * The `within` scope did not resolve to exactly one visible container
   * (task 2.3): `matched` is false and this carries the outcome —
   * `ambiguous` for several candidates (count ≥ 2), `not-found` for none.
   * The engine reports the failure naming the scope.
   */
  scope?: { kind: 'ambiguous' | 'not-found'; count: number }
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
   * locator index matched so the run log can record fallback matches. The
   * read STOPS at the first locator with any visible match and reports its
   * visible candidate count (`matchCount`) plus the `within` scope outcome
   * (`scope`) — deciding what the counts mean is the ENGINE's policy
   * (uniqueness vs. expected multiplicity, design decision 2).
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
  /**
   * Serialize the current page and put it on disk (save_page, task 7.7).
   * The adapter owns capture AND delivery: the serialization runs in the
   * page (ISOLATED world), the bytes are saved through the same
   * `chrome.downloads` stack as the download hooks, and the outcome resolves
   * only once the file is settled on disk — a resolved ok outcome never
   * reports a missing or partial file. The engine never sees the bytes.
   */
  capturePage(opts: PageCaptureRequest): Promise<PageCaptureOutcome>
  close(): Promise<void>
}

/** Methods of design decision 11, in per-step preference order. */
export type DownloadMethod = 'fetch' | 'blob-catch' | 'watch'

/**
 * Opaque handle returned by `armDownload`. The optional `requiresClick` flag
 * is the adapter's arm-time verdict reaching the engine (task group 7): the
 * fetch method transfers the resolved href ITSELF, so the engine must NOT
 * click the target (a click on a plain link would start a second, unmanaged
 * Chrome download). Absent/true means the engine dispatches the click
 * between arm and await — the blob-catch/watch shape of design decision 11.
 */
export interface ArmToken {
  readonly id: string
  /** false → do not click; the armed method transfers the file without a page action. */
  readonly requiresClick?: boolean
}

/**
 * Arm-time context the download executor passes into `armDownload` (task
 * groups 7.4/7.5). Additive optional parameter on the port: the ENGINE owns
 * interpolation and site/target identity; the HOOK owns method selection,
 * the per-site table and delivery to disk.
 */
export interface DownloadArmOptions {
  /**
   * The final save name (the step's `saveAs` interpolated with the run's
   * vars+inputs at executor time), WITHOUT the constant Downloads subfolder —
   * the hook owns the subfolder. Absent → the hook derives a name from what
   * the arm learned (href basename, the site's suggested filename, or a
   * timestamped default) and documents the choice.
   */
  saveName?: string
  /**
   * The site key (the workflow's declared domain the run's page is on) for
   * the per-site method table. Empty when unknown — the table is then
   * neither read nor written.
   */
  siteKey?: string
  /** Stable target digest keying the per-site method table (normalized primary locator). */
  targetSignature?: string
  /** The step's declared locators, for content-side target resolution (plain-link detection, href capture). */
  targetLocators?: readonly string[]
  /**
   * add-email-file-attachments (task 3.1): set by the download executor when
   * an `email_notice` output names THIS step in its `attach` — the hook then
   * keeps the captured bytes (byte methods, ≤10 MB) in the offscreen
   * attachment store so the run result's delivery can upload them. The
   * ENGINE derives this from the document it already holds; the hook never
   * sees the doc. Absent → byte-identical behaviour to before the field.
   */
  attach?: { stepId: string }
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
 *
 * `methods` is the ALLOWED preference order — the hook narrows it at arm
 * time (plain-link detection content-side, the per-site method table) and
 * records which method worked. The hook also owns delivery to disk: for the
 * byte-capturing methods the bytes are saved through `chrome.downloads`
 * BEFORE `awaitDownload` resolves, so a resolved outcome reports a file that
 * is already on disk (design decision 11); `awaitDownload` never resolves a
 * partial or interrupted download as ok.
 */
export interface DownloadHooks {
  armDownload(methods: readonly DownloadMethod[], opts?: DownloadArmOptions): Promise<ArmToken>
  awaitDownload(token: ArmToken, deadline: Date): Promise<DownloadOutcome>
}

/* ------------------------------------------------------------------ */
/* Page capture (save_page, task 7.7)                                  */
/* ------------------------------------------------------------------ */

/** What `save_page` serializes: `html` (styled snapshot) or `text` (plain text). Schema default: `html`. */
export type PageCaptureKind = 'html' | 'text'

/**
 * One save_page request. `filename` is the FINAL save name WITHOUT the
 * Downloads subfolder (the executor interpolates/derives it; the adapter
 * owns the constant subfolder, mirroring `DownloadArmOptions.saveName`).
 * `deadline` is the step's time limit — the adapter mirrors the download
 * hooks' deadline handling and answers `reason: 'deadline'` when the
 * capture + save cannot finish inside it.
 */
export interface PageCaptureRequest {
  kind: PageCaptureKind
  filename: string
  deadline?: Date
}

/**
 * What a page capture produced. The download outcome's philosophy (decision
 * 11): a resolved ok outcome reports a file ALREADY ON DISK — the adapter
 * owns capture AND delivery to disk, and the engine never sees the bytes.
 */
export type PageCaptureOutcome =
  | { ok: true; metadata: { filename: string; mimeType: string; bytes: number } }
  | { ok: false; reason: 'deadline' | 'interrupted' | 'cancelled'; message?: string }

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
