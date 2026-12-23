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
import type { ScopeWire } from './locators'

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

/**
 * One row of a scoped list/table read (`readRows`, add-watch-workflows task
 * 2.2). `text` is the row's whole visible text — the item of a LIST source
 * and the key material when no `key` is declared. `fields` (table mode: the
 * container is a `table`/`grid`) carries the row's cells keyed by their
 * column-header name — the named fields a compare's `key` can select.
 */
export interface RowRead {
  text: string
  fields?: Record<string, string>
  /**
   * add-workflow-memory (task 2.1): the cells of the requested `columns` read
   * with locators INSIDE this row, by column name. A column whose element was
   * not found in this row has NO key here (a missing cell is empty; missing
   * in every row means the page changed). Only set when columns were asked.
   */
  cells?: Record<string, string>
  /** Names of requested columns that matched SEVERAL elements in this row (the ambiguity rule of other targets). */
  ambiguous?: string[]
}

/**
 * A column a `collect` step asks `readRows` to read inside each row
 * (add-workflow-memory task 2.1). `locators` resolve inside one row and take
 * the element's text or, with `read: 'link'`, its link address; `field`
 * names a table header and is answered from `RowRead.fields`.
 */
export interface RowColumn {
  name: string
  field?: string
  locators?: string[]
  read?: 'text' | 'link'
}

/**
 * What a scoped multiplicity read (`readRows`) learned: the same scope
 * outcome shape as `ReadResult` (`scope` set means the container did not
 * resolve to exactly one element), plus ALL the rows inside it — a scoped
 * list/table extract is the one target whose multiplicity is expected, so
 * ZERO rows is a valid answer (an empty list), not a miss.
 */
export interface RowsReadResult {
  matched: boolean
  /** 0-based index into `target.locators` that matched; null when nothing matched. */
  locatorIndex: number | null
  /** The locator string that matched; null when nothing matched. */
  matchedLocator: string | null
  /** Set when the `within` scope failed (same shape as `ReadResult.scope`). */
  scope?: { kind: 'ambiguous' | 'not-found'; count: number }
  /** The rows, in page order. Empty when no locator matched (an empty list). */
  rows: RowRead[]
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
  /**
   * The matched element's computed role and accessible name — semantic
   * identity only, never page content (the same privacy discipline as
   * `matchedLocator`); the run log records both and the repair flow's
   * self-apply compares them (add-repair-flow task 1.1). Regression-2 fix:
   * each field rides INDEPENDENTLY when the adapter could compute it —
   * `matchedName` is logged only for control-ish roles (`MATCHED_NAME_ROLES`,
   * capped at `MATCHED_NAME_MAX_LENGTH`; a row/cell/list names as its whole
   * text, which is page content), while `matchedRole` rides for every
   * element with a computed role.
   */
  matchedRole?: string
  matchedName?: string
}

/**
 * How a repeat reaches its next result page (`loop.pages`): `link` — `target`
 * is the next link or button; `number` — `target` is the pager's container and
 * the control is the one whose whole text is the current page number plus one.
 */
export interface NextPageSpec {
  by: 'link' | 'number'
  target: string[]
}

/** What the page shows about its next result page. Never page content. */
export interface NextPageProbe {
  /** The pager's container is on the page (`number` form only; a `link` cannot tell). */
  pagerSeen: boolean
  /** A usable control for the next page exists: visible and not disabled / `aria-disabled`. */
  nextFound: boolean
}

/**
 * What tells one item of a list from another (add-builder-conditions-and-paging
 * 9.1): its link address when it has one, else its text. Read for the whole
 * page at once, in page order; never sent anywhere.
 */
export interface ItemIdentityRead {
  matched: boolean
  items: Array<{ link?: string; text: string }>
}

/**
 * Thrown by `dispatch` and `openNextPage` when the element is a clear payment
 * button: the page side checks its name right before the click and did not
 * click (add-ai-judged-steps design decision 4).
 */
export class PaymentButtonError extends Error {
  constructor(readonly buttonName: string) {
    super(`“${buttonName}” is a payment button, so it was not pressed.`)
    this.name = 'PaymentButtonError'
  }
}

/** One open page the run acts in. The engine holds no DOM references. */
export interface PageSession {
  /** Every item the locators match, as what identifies it: one call for the whole page. */
  readItemIdentities(locators: string[]): Promise<ItemIdentityRead>
  /** The page's current URL (after any redirect). */
  currentUrl(): Promise<string>
  /**
   * Look for the control that leads to the next result page, only through
   * what is visible: the head's `rel="next"` is never used. `currentPage`
   * counts from 1.
   */
  probeNextPage(spec: NextPageSpec, currentPage: number): Promise<NextPageProbe>
  /** Click that control; like any click that navigates, the page has answered when this returns. */
  openNextPage(spec: NextPageSpec, currentPage: number): Promise<void>
  /**
   * Dispatch a plain DOM event onto the element the locator matches. The
   * contract states no trusted-input channels: a site that ignores the event
   * simply fails its step's expected result later.
   *
   * add-readiness-check (task 2.3, design decision 3): when SEVERAL visible
   * elements answer the locator, the adapter acts on the element THE USER
   * ACTIVATED — a real (isTrusted) click they made in the automation window
   * while the run was paused on the item step's `several: "ask"` question —
   * when there is one among the answers; the first match otherwise. That
   * user activation is how a user interaction is reported back to the run:
   * the engine never re-queries after the ask, it dispatches and lets the
   * in-page side resolve the user's element.
   */
  dispatch(locator: Locator, event: PlainEvent): Promise<void>
  /**
   * The address of the link the element is in (its closest `a[href]`), else of
   * the only `a[href]` inside it, for a click step with `open: "address"`. The
   * element is found exactly as `dispatch` finds it (inside the scope the last
   * `read` resolved). Null when it has none: several links inside, or only one
   * that loads no web page (`#`, `javascript:`, `mailto:`). Nothing is clicked.
   */
  readLinkAddress(locator: Locator): Promise<string | null>
  /**
   * Resolve a target by trying its locators in declared order. Returns which
   * locator index matched so the run log can record fallback matches. The
   * read STOPS at the first locator with any visible match and reports its
   * visible candidate count (`matchCount`) plus the `within` scope outcome
   * (`scope`) — deciding what the counts mean is the ENGINE's policy
   * (uniqueness vs. expected multiplicity, design decision 2).
   */
  read(target: ScopedTarget): Promise<ReadResult>
  /**
   * Wait in the page, observer-based, until every declared condition holds or
   * the deadline passes. NEVER polls from the engine; adapters must return
   * promptly when the deadline is already past.
   */
  waitFor(check: WaitCheck, deadline: Date): Promise<WaitOutcome>
  /**
   * Read EVERY row of a scoped list/table target (add-watch-workflows task
   * 2.2): the same `within` scope resolution as `read` (exactly one visible
   * container, or `scope` names the failure), then all visible elements
   * inside it that answer the FIRST locator with any visible match — the
   * rows keep page order and ZERO rows is a valid answer (an empty list,
   * which the compare executor judges against `allowEmpty`). Table rows
   * carry their cells by column-header name (`RowRead.fields`). The compare
   * executor calls this at its own point in the run with the source
   * extract's target — the real in-page side re-resolves the scope the same
   * way `read` does. With `columns` (add-workflow-memory), each row also
   * carries those columns' cells, read with locators inside the row.
   */
  readRows(target: Target, columns?: RowColumn[]): Promise<RowsReadResult>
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
  /**
   * add-repair-flow (task 1.3): serialize the CURRENT page as plain text and
   * RETURN it, so the host can mask and store the failure-time repair
   * snapshot device-side. Unlike `capturePage` (which owns capture AND
   * delivery to disk, and never shows the engine the bytes), this hands the
   * text BACK — the host applies the recorder's masking before storing.
   * OPTIONAL: adapters without it simply produce no repair snapshot (the
   * capture is best-effort by contract and must never break the wait).
   * The text is page content — never logged, never sent to the backend.
   */
  capturePageText?(): Promise<{ url: string; text: string } | null>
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
  /** A repeated step: each turn's file is kept (a same-named one gets a number) instead of replacing the one before. */
  keepBoth?: true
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
  /** Lets go of an arm whose download never began (the click was refused or failed), so the next one can be armed. */
  cancelDownload?(token: ArmToken): Promise<void>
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
  /** See `DownloadArmOptions.keepBoth`. */
  keepBoth?: true
}

/**
 * Log-safe exclusion counters a page capture reports (fix-save-page-visible-text,
 * design decision 4): how many script/style elements were left out, how many
 * not-rendered elements were skipped, how many cross-origin frames were
 * skipped. Numbers only — never page content.
 */
export interface PageCaptureStats {
  /**
   * Script/style elements left out. ONE log wording for both capture kinds:
   * a `text` save counts script + style + noscript + template elements, an
   * `html` save counts scripts only (the snapshot already drops them).
   */
  scriptsRemoved?: number
  /** Elements skipped because they are not rendered (hidden, display none, visibility hidden). */
  hiddenSkipped?: number
  /** Cross-origin frames the capture could not enter. */
  framesSkipped?: number
}

/**
 * What a page capture produced. The download outcome's philosophy (decision
 * 11): a resolved ok outcome reports a file ALREADY ON DISK — the adapter
 * owns capture AND delivery to disk, and the engine never sees the bytes.
 * A resolved ok outcome MAY carry the capture's exclusion counters
 * (`captureStats`, fix-save-page-visible-text design decision 4) so the step
 * log can explain a size drop (file-capture spec: "A text copy reports what
 * it left out").
 */
export type PageCaptureOutcome =
  | { ok: true; metadata: { filename: string; mimeType: string; bytes: number; captureStats?: PageCaptureStats } }
  | { ok: false; reason: 'deadline' | 'interrupted' | 'cancelled'; message?: string }

/**
 * Capability flags an adapter reports about itself. The core refuses an
 * adapter whose flags would break the v1 contract (see `startRun`).
 */
/**
 * A target as the adapter reads it: the engine has turned `item` (inside the
 * current item of a loop) into a container scope, so the adapter and the page
 * know containers only.
 */
export type ScopedTarget = Omit<Target, 'within' | 'item'> & { within?: ScopeWire }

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
  /**
   * The run did something else since it last opened this address (it clicked
   * through to another page, for one): a reused tab must LOAD the address
   * again, not be taken up wherever it stands now.
   */
  load?: boolean
}

/* ------------------------------------------------------------------ */
/* Seen items (add-watch-workflows tasks 2.1–2.2, design decisions      */
/* 1, 2 and 4)                                                          */
/* ------------------------------------------------------------------ */

/**
 * One item of the saved copy (design decision 1: item TEXT, on the device
 * only — the seen KEYS are hashes, so the copy is what gives a removed item
 * its text back). `text` is the item's whole text; `fields` carries a table
 * row's cells by field name, so the interpreter can recompute the item's key
 * the same way it keys the page's rows.
 */
export interface SeenItemCopy {
  text: string
  fields?: Record<string, string>
}

/**
 * What the device's seen-items store holds for one workflow: the stored
 * fingerprint (`compareFingerprint` of the approved document — design
 * decision 4; null when no baseline exists yet) and the saved copy of the
 * last committed check's items.
 */
export interface SeenItemsSnapshot {
  fingerprint: string | null
  items: SeenItemCopy[]
}

/**
 * The seen-items store port (task 2.1). The interpreter is a pure core: it
 * NEVER touches `chrome.storage.local` — the extension supplies this port,
 * and it is strictly READ-ONLY here. Design decision 2: the compare executor
 * computes against the store but never writes it; the host commits the run
 * state's watch commit payload (keys, saved copy, fingerprint) in the same
 * storage write as the `succeeded` terminal record. All methods take the
 * workflow id — the store is per-workflow (design decision 3's cap).
 */
export interface SeenItemsPort {
  /**
   * The workflow's stored snapshot: fingerprint and saved copy. An empty
   * store answers `{ fingerprint: null, items: [] }` — a first check, hence
   * a baseline.
   */
  load(workflowId: string): Promise<SeenItemsSnapshot>
  /**
   * Which of `keys` (SHA-256 hex, as the compare executor computes them) are
   * already seen for this workflow. Answers the SUBSET seen; a key the store
   * does not hold is simply absent from the result (an added item).
   */
  lookup(workflowId: string, keys: readonly string[]): Promise<ReadonlySet<string>>
}

/**
 * The device's memory of the items that earlier successful runs did, for loops
 * with `skipKnown`. Read-only for the engine, like `SeenItemsPort`: the host
 * commits `RunState.donePending` together with the `succeeded` record.
 */
export interface DoneItemsPort {
  /** The hashed identities of the workflow's remembered items. */
  load(workflowId: string): Promise<ReadonlySet<string>>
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
   * Opens the named tab in the automation window, or loads `url` in it when it
   * is open (design decision 7 of add-condition-paths-tabs-and-google-files),
   * and makes it the run's active tab. The window is not brought to the front.
   */
  openTab(name: string, url: string, opts?: OpenPageOptions): Promise<PageSession>
  /**
   * Makes an open tab the run's active tab without loading anything; `null`
   * when the run has no such tab (lost or never opened). Cheap when it is
   * already the active one.
   */
  switchTab(name: string): Promise<PageSession | null>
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
  /**
   * The device's seen-items store (task 2.1), or null when the host supplies
   * none — a watch workflow cannot compare without it and fails with
   * SEEN_ITEMS_UNAVAILABLE, the same named-refusal shape as
   * DOWNLOADS_UNAVAILABLE. The port is read-only (design decision 2).
   */
  readonly seenItems: SeenItemsPort | null
  /** The memory of items done; absent or null, a loop with `skipKnown` fails with SEEN_ITEMS_UNAVAILABLE. */
  readonly doneItems?: DoneItemsPort | null
}
