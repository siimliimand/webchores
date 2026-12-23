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
 * - user activation (add-readiness-check task 2.3): `userActivated: true`
 *   marks the element the "user" clicked in the automation window during a
 *   `several: "ask"` pause; `dispatch` prefers it when several elements
 *   answer the same locator (see `PageSession.dispatch`).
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

import { PaymentButtonError } from './adapter'
import type {
  ArmToken,
  ItemIdentityRead,
  DownloadHooks,
  DownloadMethod,
  DownloadOutcome,
  OpenPageOptions,
  PageAdapter,
  PageAdapterCapabilities,
  PageCaptureOutcome,
  PageCaptureRequest,
  NextPageProbe,
  NextPageSpec,
  PageSession,
  PlainEvent,
  ReadResult,
  RowColumn,
  RowRead,
  RowsReadResult,
  SeenItemCopy,
  SeenItemsPort,
  DoneItemsPort,
  SeenItemsSnapshot,
  SignInSignal,
  WaitCheck,
  WaitOutcome,
} from './adapter'
import { isItemScope, MATCHED_NAME_MAX_LENGTH, MATCHED_NAME_ROLES, type ScopeWire } from './locators'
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
  /** After `goto`, the session shows the page script that matches the new address (result pages). */
  switchPage?: boolean
}

export interface FakeElement {
  /** 0-based index into a target's `locators` this element answers in `read()`. */
  matchLocatorIndex?: number
  /** Exact locator strings this element answers in `dispatch()` / `elementPresent`. */
  locators?: string[]
  text?: string
  tag?: string
  fieldValue?: string
  /** The element's link address; an element that goes somewhere (`onEvent.goto`) has that one by default. */
  href?: string
  onEvent?: FakeReaction
  /** The page side takes it for a clear payment button of this name: a click is refused, as in the real page. */
  paymentButton?: string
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
   * add-repair-flow (task 1.1): the element's accessible name, reported
   * with `role` as `ReadResult.matchedRole`/`matchedName` — the semantic
   * identity the run log records (never page content). When absent, the
   * read derives BOTH from the matched locator's `role=…[name="…"]`
   * pattern, so fixture pages that declare role+name locators produce
   * role/name log entries without scripting changes. Regression-2 fix: the
   * NAME is reported only for control-ish roles (`MATCHED_NAME_ROLES`,
   * capped at `MATCHED_NAME_MAX_LENGTH`) — a row/list names as its whole
   * text, which is page content the step log must never carry — while the
   * role always rides.
   */
  name?: string
  /**
   * The `id` of the container element this element sits inside. When a
   * target declares `within`, only elements inside the ONE resolved
   * container answer its locators, and the session's dispatch re-resolves
   * inside that same container (what the real in-page side must do too).
   */
  inside?: string
  /**
   * add-readiness-check (task 2.3): the element the USER activated in the
   * automation window (a real isTrusted click) while the run was paused on
   * the item step's `several: "ask"` question. The session's dispatch
   * prefers it over the other elements answering the same locator — the
   * fake's model of the real in-page side's user-activation tracking (see
   * `PageSession.dispatch`).
   */
  userActivated?: boolean
  /** A disabled control (`disabled` / `aria-disabled="true"`): not a way to the next result page. */
  disabled?: boolean
  /**
   * add-watch-workflows (task 2.1): a table row's cells by column-header
   * name — what `readRows` reports as `RowRead.fields` for TABLE sources,
   * so a compare's `key` can select named fields. A list row scripts no
   * `fields`; its item is its whole text.
   */
  fields?: Record<string, string>
  /**
   * add-workflow-memory (task 2.1): elements INSIDE this row, as a collect
   * column's locators see them: each answers one exact `locator` string with
   * its `text` and, for a link, its `link` address. Two entries answering the
   * same locator are an ambiguity in that row (the fake's model of several
   * matching elements inside one card).
   */
  rowCells?: Array<{ locator: string; text?: string; link?: string }>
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
  /** The first this many `waitFor` calls on the page throw, as when the page is being replaced and nothing answers. */
  waitForUnanswered?: number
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
  /** The run's tab this page lives in (`main` unless a `tab` step opened it). */
  tab: string
  /** How many times an address was loaded in it. */
  loads: number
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
    const candidates = this.presentElements().filter(
      (el) =>
        el.locators?.includes(locator) === true &&
        (scoped === undefined || el.inside === scoped || el.id === scoped),
    )
    // add-readiness-check (task 2.3): when several elements answer, the one
    // THE USER ACTIVATED wins (the fake models the real in-page side's
    // isTrusted-click tracking); otherwise the first candidate, as before.
    const element = candidates.find((el) => el.userActivated === true) ?? candidates[0]
    if (element === undefined) {
      throw new Error(`FakePageSession: no scripted element answers locator "${locator}"`)
    }
    if (event.kind === 'click' && element.paymentButton !== undefined) throw new PaymentButtonError(element.paymentButton)
    // Plain events have plain effects: typing and change events land in the
    // field value, which is what `fieldEquals` checks observe.
    if (event.kind === 'input') this.state.fieldValue = event.text
    if (event.kind === 'change') this.state.fieldValue = event.value
    this.react(element)
  }

  /** The element `dispatch` would act on, inside the last resolved scope. */
  async readLinkAddress(locator: string): Promise<string | null> {
    await this.adapter.gate('read', this.state.script)
    const scoped = this.state.scopedContainerId
    const element = this.presentElements().find(
      (el) => el.locators?.includes(locator) === true && (scoped === undefined || el.inside === scoped || el.id === scoped),
    )
    return element?.href ?? element?.onEvent?.goto ?? null
  }

  private react(element: FakeElement): void {
    if (element.onEvent === undefined) return
    const reaction = element.onEvent
    if (reaction.goto !== undefined) {
      this.state.url = reaction.goto
      if (reaction.switchPage === true) {
        this.state.script = this.adapter.scriptForUrl(reaction.goto)
        this.state.scopedContainerId = undefined
      }
    }
    if (reaction.reveal !== undefined) this.state.revealed.push(reaction.reveal)
    if (reaction.setField !== undefined) this.state.fieldValue = reaction.setField
    if (reaction.showCaptcha === true) this.state.captcha = true
  }

  private nextPageControl(spec: NextPageSpec, currentPage: number): { pagerSeen: boolean; control: FakeElement | undefined } {
    const present = this.presentElements()
    const answering = (el: FakeElement): boolean => spec.target.some((locator) => el.locators?.includes(locator) === true)
    if (spec.by === 'link') {
      const control = present.find((el) => answering(el) && el.disabled !== true)
      return { pagerSeen: control !== undefined, control }
    }
    const container = present.find(answering)
    if (container === undefined || container.id === undefined) return { pagerSeen: container !== undefined, control: undefined }
    const control = present.find((el) => el.inside === container.id && (el.text ?? '').trim() === String(currentPage + 1) && el.disabled !== true)
    return { pagerSeen: true, control }
  }

  async probeNextPage(spec: NextPageSpec, currentPage: number): Promise<NextPageProbe> {
    await this.adapter.gate('read', this.state.script)
    const { pagerSeen, control } = this.nextPageControl(spec, currentPage)
    return { pagerSeen, nextFound: control !== undefined }
  }

  async openNextPage(spec: NextPageSpec, currentPage: number): Promise<void> {
    await this.adapter.gate('dispatch', this.state.script)
    const { control } = this.nextPageControl(spec, currentPage)
    if (control === undefined) throw new Error('FakePageSession: no next-page control to open')
    if (control.paymentButton !== undefined) throw new PaymentButtonError(control.paymentButton)
    this.react(control)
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

  /**
   * The `within` scope resolution shared by `read` and `readRows` (task 2.3):
   * exactly ONE container — a present element with the scope's role whose
   * text contains the (engine-interpolated) containsText — or the failure
   * outcome the engine writes. The elements inside the resolved container
   * are the only locator candidates afterwards; the resolved container id
   * also becomes the dispatch scope (the fake's model of the real adapter's
   * in-page dispatch).
   */
  private resolveScope(
    present: FakeElement[],
    within: ScopeWire | undefined,
  ): { ok: true; scopedId: string | undefined } | { ok: false; scope: { kind: 'ambiguous' | 'not-found'; count: number } } {
    if (within === undefined) {
      this.state.scopedContainerId = undefined
      return { ok: true, scopedId: undefined }
    }
    // An item scope: the n-th element answering the list's first answering
    // locator (the fake's model of the page-side `resolveWithin`).
    let containers: FakeElement[]
    if (isItemScope(within)) {
      containers = []
      for (let index = 0; index < within.items.length; index++) {
        const list = present.filter((el) => this.answers(el, index, within.items[index] ?? ''))
        if (list.length === 0) continue
        const one = list[within.position - 1]
        containers = one === undefined ? [] : [one]
        break
      }
    } else {
      containers = present.filter(
        (el) => el.role === within.role && (el.text ?? '').includes(within.containsText),
      )
    }
    if (containers.length !== 1) {
      this.state.scopedContainerId = undefined
      return {
        ok: false,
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
      return { ok: false, scope: { kind: 'not-found', count: 0 } }
    }
    this.state.scopedContainerId = container.id
    return { ok: true, scopedId: container.id }
  }

  /**
   * add-repair-flow (task 1.1): the matched element's role + accessible
   * name for the run log — `el.role`/`el.name` when scripted, else derived
   * from the matched locator's `role=…[name="…"]` pattern (so existing
   * fixture pages produce role/name entries without edits). Regression-2
   * fix (the task's privacy rule, shared with the real in-page side via
   * `MATCHED_NAME_ROLES`): the NAME rides ONLY for control-ish roles and
   * capped at `MATCHED_NAME_MAX_LENGTH` — a matched row/list/cell names as
   * its whole text, which is page content the step log must never carry —
   * while the ROLE rides for every element that has one. Undefined only
   * when the element has no role at all (non-role sources).
   */
  private static matchedIdentity(el: FakeElement, locator: string): { role: string; name?: string } | undefined {
    let role = el.role
    let rawName = el.name
    if (role === undefined && rawName === undefined) {
      const match = /^role=([a-z]+)(?:\[name=([^\]]*)\])?$/.exec(locator)
      if (match === null) return undefined
      role = match[1] ?? ''
      rawName = (match[2] ?? '').replace(/^"(.*)"$/, '$1').replace(/\s+/g, ' ').trim()
    }
    if (role === undefined || role === '') return undefined
    const name =
      rawName !== undefined && rawName !== '' && MATCHED_NAME_ROLES.has(role) ? rawName.slice(0, MATCHED_NAME_MAX_LENGTH) : undefined
    return { role, ...(name !== undefined ? { name } : {}) }
  }

  async readItemIdentities(locators: string[]): Promise<ItemIdentityRead> {
    await this.adapter.gate('read', this.state.script)
    const present = this.presentElements()
    for (let index = 0; index < locators.length; index++) {
      const locator = locators[index]
      if (locator === undefined) continue
      const answering = present.filter((el) => this.answers(el, index, locator))
      if (answering.length === 0) continue
      return {
        matched: true,
        items: answering.map((el) => {
          const link = el.href ?? el.onEvent?.goto
          return { ...(link !== undefined ? { link } : {}), text: el.text ?? '' }
        }),
      }
    }
    return { matched: false, items: [] }
  }

  async read(target: { locators: string[]; within?: ScopeWire }): Promise<ReadResult> {
    await this.adapter.gate('read', this.state.script)
    const present = this.presentElements()
    const miss: ReadResult = { matched: false, locatorIndex: null, matchedLocator: null, text: '' }

    const resolved = this.resolveScope(present, target.within)
    if (!resolved.ok) return { ...miss, scope: resolved.scope }
    const scoped = resolved.scopedId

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
      const identity = FakePageSession.matchedIdentity(element, locator)
      return {
        matched: true,
        locatorIndex: index,
        matchedLocator: locator,
        text: element.text ?? '',
        tag: element.tag,
        fieldValue: element.fieldValue,
        matchCount: answering.length,
        ...(identity?.role !== undefined ? { matchedRole: identity.role } : {}),
        ...(identity?.name !== undefined ? { matchedName: identity.name } : {}),
      }
    }
    return miss
  }

  /**
   * The scoped multiplicity read (add-watch-workflows task 2.2): the same
   * scope resolution as `read`, then EVERY element inside the resolved
   * container answering the first locator with any answers — page order,
   * zero rows a valid answer (an empty list). Table rows carry their
   * scripted `fields`.
   */
  async readRows(target: { locators: string[]; within?: Within }, columns?: RowColumn[]): Promise<RowsReadResult> {
    await this.adapter.gate('read', this.state.script)
    const present = this.presentElements()
    const miss: RowsReadResult = { matched: false, locatorIndex: null, matchedLocator: null, rows: [] }

    const resolved = this.resolveScope(present, target.within)
    if (!resolved.ok) return { ...miss, scope: resolved.scope }
    const scoped = resolved.scopedId

    for (let index = 0; index < target.locators.length; index++) {
      const locator = target.locators[index]
      if (locator === undefined) continue
      const answering = present.filter(
        (el) => this.answers(el, index, locator) && (scoped === undefined || el.inside === scoped),
      )
      if (answering.length === 0) continue
      return {
        matched: true,
        locatorIndex: index,
        matchedLocator: locator,
        rows: answering.map((el) => {
          const row: RowRead = { text: el.text ?? '' }
          if (el.fields !== undefined) row.fields = el.fields
          if (columns !== undefined) {
            const { cells, ambiguous } = FakePageSession.readCells(el, columns)
            row.cells = cells
            if (ambiguous.length > 0) row.ambiguous = ambiguous
          }
          return row
        }),
      }
    }
    return miss
  }

  /**
   * The cells of the requested locator columns inside one row (add-workflow-
   * memory task 2.1): the first locator of a column with any answer wins, as
   * for other targets; several answers to it mark the column ambiguous.
   */
  private static readCells(el: FakeElement, columns: RowColumn[]): { cells: Record<string, string>; ambiguous: string[] } {
    const cells: Record<string, string> = {}
    const ambiguous: string[] = []
    for (const column of columns) {
      if (column.locators === undefined) continue
      for (const locator of column.locators) {
        const answering = (el.rowCells ?? []).filter((cell) => cell.locator === locator)
        if (answering.length === 0) continue
        if (answering.length > 1) ambiguous.push(column.name)
        const first = answering[0]
        const value = column.read === 'link' ? first?.link : first?.text
        if (value !== undefined) cells[column.name] = value
        break
      }
    }
    return { cells, ambiguous }
  }

  async waitFor(check: WaitCheck, deadline: Date): Promise<WaitOutcome> {
    await this.adapter.gate('waitFor', this.state.script)
    const script = this.state.script
    if ((script.waitForUnanswered ?? 0) > 0) {
      script.waitForUnanswered = (script.waitForUnanswered ?? 0) - 1
      throw new Error('waitFor got no reply')
    }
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

  /**
   * add-repair-flow (task 1.3): the failure-time repair snapshot's raw
   * material — the page's visible text, built from the present elements
   * (the same content `waitFor`'s checks see). Deliberately UNMASKED: the
   * masking is the host's move (the recorder's mapping), the adapter only
   * reports the page. An empty page yields empty text (never null — the
   * url still rides).
   *
   * fix-save-page-visible-text: one non-empty whitespace-collapsed line per
   * present element — the same line rules the page-side visible-text walker
   * uses (visible-only, collapsed lines, empty lines dropped), so the fake's
   * text semantics stay honest against the real capture.
   */
  async capturePageText(): Promise<{ url: string; text: string } | null> {
    const present = this.presentElements()
    const parts = present
      .map((el) => el.text ?? '')
      .filter((text) => text !== '')
      .map((text) => text.replace(/\s+/g, ' ').trim())
    return { url: this.state.url, text: parts.join('\n') }
  }

  async close(): Promise<void> {
    this.state.closed = true
  }
}

export interface FakePageAdapterOptions {
  clock?: FakeClock
  pages?: FakePageScript[]
  downloads?: DownloadHooks | null
  /**
   * add-watch-workflows (task 2.1): the seen-items store. Absent → a fresh,
   * empty `FakeSeenItems` (the extension always has the device store); pass
   * `null` to stage the SEEN_ITEMS_UNAVAILABLE refusal.
   */
  seenItems?: SeenItemsPort | null
  /** The memory of items done; absent → a fresh, empty `FakeDoneItems`, `null` stages the refusal. */
  doneItems?: DoneItemsPort | null
}

/** In-memory `DoneItemsPort`: `add` is what the host does with `donePending` after a succeeded run. */
export class FakeDoneItems implements DoneItemsPort {
  private readonly stores = new Map<string, Set<string>>()
  /** Every `load` call, in order. */
  readonly loadCalls: string[] = []

  add(workflowId: string, ids: readonly string[]): void {
    const store = this.stores.get(workflowId) ?? new Set<string>()
    for (const id of ids) store.add(id)
    this.stores.set(workflowId, store)
  }

  async load(workflowId: string): Promise<ReadonlySet<string>> {
    this.loadCalls.push(workflowId)
    return new Set(this.stores.get(workflowId) ?? [])
  }
}

/* ------------------------------------------------------------------ */
/* Seen items (add-watch-workflows task 2.1)                            */
/* ------------------------------------------------------------------ */

/** What `FakeSeenItems.seed` puts in a workflow's store. */
export interface FakeSeenItemsSeed {
  /** The stored fingerprint; omit for "no baseline yet" (null). */
  fingerprint?: string | null
  /** The saved copy (design decision 1: item text, + fields for a table). */
  items?: SeenItemCopy[]
  /** The seen keys (SHA-256 hex). */
  seen?: readonly string[]
}

/**
 * In-memory `SeenItemsPort` for engine tests: per-workflow fingerprint,
 * saved copy and seen keys. Strictly read-only through the PORT — `seed`
 * (test setup) and `snapshot` (assertions) are the test-side surface. The
 * port has no write method at all, which is the point: the compare executor
 * CANNOT write the store (design decision 2) — the extension host commits
 * the run state's `watchCommit` itself.
 */
export class FakeSeenItems implements SeenItemsPort {
  private readonly stores = new Map<string, { fingerprint: string | null; items: SeenItemCopy[]; seen: Set<string> }>()
  /** Every `load` call, in order (test assertions: the store is only read). */
  readonly loadCalls: string[] = []
  /** Every `lookup` call with the keys asked, in order (test assertions). */
  readonly lookupCalls: Array<{ workflowId: string; keys: string[] }> = []

  /** Seed (or replace) one workflow's store. */
  seed(workflowId: string, seed: FakeSeenItemsSeed = {}): void {
    this.stores.set(workflowId, {
      fingerprint: seed.fingerprint ?? null,
      items: seed.items ?? [],
      seen: new Set(seed.seen ?? []),
    })
  }

  /** The raw store state for assertions: what a run left untouched. */
  snapshot(workflowId: string): { fingerprint: string | null; items: SeenItemCopy[]; seen: string[] } {
    const store = this.stores.get(workflowId)
    if (store === undefined) return { fingerprint: null, items: [], seen: [] }
    return { fingerprint: store.fingerprint, items: store.items, seen: [...store.seen] }
  }

  async load(workflowId: string): Promise<SeenItemsSnapshot> {
    this.loadCalls.push(workflowId)
    const store = this.stores.get(workflowId)
    return { fingerprint: store?.fingerprint ?? null, items: store?.items ?? [] }
  }

  async lookup(workflowId: string, keys: readonly string[]): Promise<ReadonlySet<string>> {
    this.lookupCalls.push({ workflowId, keys: [...keys] })
    const store = this.stores.get(workflowId)
    return new Set(keys.filter((key) => store?.seen.has(key) ?? false))
  }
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
  /** Mutable for tests (like `downloads`); the PORT type keeps it readonly. */
  seenItems: SeenItemsPort | null
  doneItems: DoneItemsPort | null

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
    // The device store exists on every real install (watchStore.ts): the
    // fake defaults to an empty in-memory one. `null` stages the refusal.
    this.seenItems = opts.seenItems !== undefined ? opts.seenItems : new FakeSeenItems()
    this.doneItems = opts.doneItems !== undefined ? opts.doneItems : new FakeDoneItems()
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
    if (opts?.reuseExisting === true && opts.load !== true) {
      const existing = this.sessions.find((s) => !s.closed && s.requestedUrl === url)
      if (existing !== undefined) return new FakePageSession(this, existing)
    }
    const script = this.scriptFor(url)
    await this.gate('openPage', script)
    this.active = 'main'
    const state: LiveSessionState = {
      tab: 'main',
      loads: 1,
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
    const live = this.sessions.filter((s) => !s.closed && s.tab === this.active)
    const last = live[live.length - 1]
    return last === undefined ? null : new FakePageSession(this, last)
  }

  /** The tab the run works in now. */
  active = 'main'

  async openTab(name: string, url: string, opts?: OpenPageOptions): Promise<PageSession> {
    void opts
    this.openedUrls.push(url)
    const script = this.scriptFor(url)
    await this.gate('openPage', script)
    const open = this.sessions.find((s) => !s.closed && s.tab === name)
    this.active = name
    if (open !== undefined) {
      open.requestedUrl = url
      open.url = script.redirectsTo ?? url
      open.script = script
      open.revealed = []
      open.fieldValue = script.fieldValue
      open.captcha = script.captcha ?? false
      open.loads += 1
      return new FakePageSession(this, open)
    }
    const state: LiveSessionState = {
      tab: name,
      loads: 1,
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

  async switchTab(name: string): Promise<PageSession | null> {
    const open = this.sessions.find((s) => !s.closed && s.tab === name)
    if (open === undefined) return null
    this.active = name
    return new FakePageSession(this, open)
  }

  /** How many times an address was loaded in each open tab (a switch adds none). */
  tabLoads(): Record<string, number> {
    return Object.fromEntries(this.sessions.filter((s) => !s.closed).map((s) => [s.tab, s.loads]))
  }

  /** The user (or a crash) closed a tab. */
  closeTab(name: string): void {
    for (const session of this.sessions) if (session.tab === name) session.closed = true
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

  scriptForUrl(url: string): FakePageScript {
    return this.scriptFor(url)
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
  /** Arms let go of without a download. */
  cancelled: string[]
} {
  const cancelled: string[] = []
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
    cancelled,
    cancelDownload: async (token) => {
      cancelled.push(token.id)
    },
  }
}
