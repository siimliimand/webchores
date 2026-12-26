/**
 * The builder session's frame controller (add-guided-builder wiring; the
 * content-script half of tasks 3.1–3.6). ONE instance per frame, created by
 * the dynamically registered entrypoint (`entrypoints/builder-frame.ts`,
 * ISOLATED world, `allFrames: true`). It owns:
 *
 * - THE OVERLAY (exactly one per frame — `createOverlay` throws on a second
 *   host, and this module is its only owner): pick hover, proposal, and
 *   several-matches states (design decision 5).
 * - THE OUTLINE INDEX: `buildOutline` runs here; the id → element map stays
 *   in the frame and the masking mappings are returned to the background
 *   EXACTLY ONCE per build (they are never serialized with the outline).
 * - PICK MODE: armed by command; the confirmed pick is reported
 *   spontaneously with its outline entry — or `entry: null` when the user
 *   pointed outside the outline ("say so", the wiring task's wording).
 * - STEP EXECUTION (decision 1: the extension acts, as a one-step run): the
 *   same DOM semantics as the run adapter's inpage side (resolve → plain
 *   event → observer wait), via `inpageCore`'s pure helpers, plus `expect`
 *   evaluation with the interpreter's assertion logic (decision 3's first
 *   check produces CheckResults-shaped data).
 * - THE DATA-SENT FEED: the MAIN-world recorder observer
 *   (`recorder-observe.js`) reports through `window.postMessage`; this frame
 *   windows it per step (`isDataSendWithin`) and answers
 *   `builder-data-sent-since` (decision 2's hold).
 *
 * Chrome-free by contract: everything browser-side arrives through deps
 * (`postBackground`, timers), so vitest drives it in jsdom like
 * `inpageCore`.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { resolveLocatorCandidates, resolveWithin, type WaitCheck } from '@bwa/interpreter'
import type { BuilderContentReply, BuilderGroupInfo, BuilderGroupReport, BuilderPickCancelledReport, BuilderPickedReport, BuilderToContent } from '../lib/protocol'
import { buildOutline, entryForPick, buildOutlineMore, buildOutlineRegion, visibleElements, type OutlineBuild, type PageOutline } from './outline'
import { createOverlay, type Overlay } from './overlay'
import { startPickMode, type PickModeHandle } from './pickMode'
import { applyEvent, findNextPageControl, pagerOfControl, waitForInDocument } from './inpageCore'
import { isDataSendWithin, openedUrlsSince, parseDataSentMessage, parseOpenedUrlMessage, type DataSentFeedEvent, type OpenedUrlEvent } from '../recorder/dataSent'
import { computeLocatorCandidates } from '../recorder/locators'
import { allLinked, findGroup, findListAgain, itemAddress, type Group } from './similarItems'
import { captionOfValue, captionsAround, isMainHeading, pageFields } from './captions'
import { rowAround } from './rows'
import { wholeFieldOf } from './wholeField'
import { isWebLink, paymentButtonName, pressLabel } from './paymentButton'

/** The step-execution request the `builder-run-step` command carries. */
interface RunStepPayload {
  step: number
  kind: 'click' | 'type' | 'select' | 'check' | 'extract' | 'wait_for' | 'download' | 'save_page'
  locators: string[]
  within?: { role: string; containsText: string }
  inRow?: { items: string[]; position: number }
  value?: string
  extractName?: string
  expect?: { textVisible?: string; fieldEquals?: string; elementPresent?: string; timeoutMs?: number }
  /** The user said yes to this one payment: the button's words as they were then. */
  payment?: string
}

export interface BuilderFrameDeps {
  /** The document this frame controls (default: the global `document`). */
  doc?: Document
  /** The spontaneous channel to the background (the pick report). */
  postBackground?(message: BuilderPickedReport | BuilderGroupReport | BuilderPickCancelledReport): void
  /** Milliseconds one step's `expect` wait may take (default 15s, the schema default). */
  defaultExpectTimeoutMs?: number
  /** Injectable overlay factory (tests); default `createOverlay`. */
  createOverlayInstance?(doc: Document): Overlay
  /** Injectable wait (tests drive deadlines); default `waitForInDocument`. */
  waitFor?(doc: Document, check: WaitCheck, deadlineMs: number): Promise<{ met: boolean; observed?: string }>
  /** Injectable timer seam for the wait deadline. */
  timer?: { setTimeout(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
}

export interface BuilderFrameController {
  /** Answers one background command (the entrypoint's runtime listener calls this). */
  handleCommand(command: BuilderToContent): Promise<BuilderContentReply>
  /** Stops pick mode, removes the overlay. Idempotent. */
  destroy(): void
  /** Test seam: the outline build this frame holds, if any. */
  currentOutline(): PageOutline | null
}

export function createBuilderFrame(deps: BuilderFrameDeps = {}): BuilderFrameController {
  const doc = deps.doc ?? document
  const defaultTimeoutMs = deps.defaultExpectTimeoutMs ?? 15_000
  const timer = deps.timer ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clear: (handle) => globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]),
  }
  const waitFor = deps.waitFor ?? ((d, check, deadlineMs) => waitForInDocument(d, check, deadlineMs, timer))

  let overlay: Overlay | null = null
  function overlayOf(): Overlay {
    if (overlay === null) {
      overlay = deps.createOverlayInstance !== undefined ? deps.createOverlayInstance(doc) : createOverlay({ doc })
    }
    return overlay
  }

  let outlineBuild: OutlineBuild | null = null
  let pick: PickModeHandle | null = null
  let pickSessionId: string | null = null
  /** The MAIN-world observer's feed, oldest first (the data-sent windows). */
  const dataSentFeed: DataSentFeedEvent[] = []
  /** Whether outlines carry list and pager marks, as the last outline command asked. */
  let marks = false
  /** What was on the page at the last `builder-mark-seen`; a new document has a new controller and no mark. */
  let seen: WeakSet<Element> | null = null
  const freshOutline = (since: WeakSet<Element> | null = null): OutlineBuild => buildOutline(doc, { marks, ...(since !== null ? { seen: since } : {}) })

  /** The addresses the page opened in new tabs (the observer's open feed), oldest first. */
  const openedFeed: OpenedUrlEvent[] = []

  /**
   * The frame's outline index, rebuilt TRANSPARENTLY when every id has gone
   * stale (the page navigated since the build — resolve() answers null for
   * all of them). `rebuilt` tells the caller to attach the fresh masking
   * mappings to its reply; the outline ids the model holds are dead either
   * way, and the refreshed window is the honest answer to a follow-up.
   */
  function ensureFreshIndex(): { build: OutlineBuild; rebuilt: boolean } | null {
    if (outlineBuild === null) return null
    // Not an entry that had just appeared: an opened panel closing again does not make the rest of the ids stale.
    const pairs = outlineBuild.index.pairs()
    const first = pairs[outlineBuild.appeared?.entries ?? 0] ?? pairs[0]
    if (first !== undefined && outlineBuild.index.resolve(first.entry.id) === null) {
      outlineBuild = freshOutline()
      return { build: outlineBuild, rebuilt: true }
    }
    return { build: outlineBuild, rebuilt: false }
  }

  // The observer crosses the world boundary via window.postMessage — the
  // only channel (the same feed the recorder capture script consumes).
  const onWindowMessage = (event: MessageEvent): void => {
    const observed = parseDataSentMessage(event.data)
    if (observed !== null) {
      dataSentFeed.push(observed)
      if (dataSentFeed.length > 200) dataSentFeed.splice(0, dataSentFeed.length - 200)
    }
    const opened = parseOpenedUrlMessage(event.data)
    if (opened !== null) {
      openedFeed.push(opened)
      if (openedFeed.length > 50) openedFeed.splice(0, openedFeed.length - 50)
    }
  }
  doc.defaultView?.addEventListener('message', onWindowMessage)

  /* ---------------- pick mode ---------------- */

  /**
   * The group being chosen while pointing (add-point-first-building design
   * decision 1): the picked element, the elements the user added or took out,
   * and the rule that fits all clicks. Lives with pick mode; "Point again"
   * starts a new one.
   */
  interface Pointed {
    picked: Element
    included: Element[]
    excluded: Element[]
    found: Group | null
  }
  let pointed: Pointed | null = null
  let pickMode: 'only' | 'all' = 'only'
  /** What was pointed at when pointing last ended, so a refused group step can go on from there. */
  let lastPointed: Pointed | null = null
  /** The smaller elements "Larger area" went past, the last one first ("Smaller area" goes back through them). */
  let smaller: Element[] = []

  const infoOf = (group: Group | null): BuilderGroupInfo | null => (group === null ? null : { locator: group.locator, count: group.count, names: group.names, paymentButtons: group.paymentButtons })

  /** The overlay as pick mode sees it: hover goes on top of the group's outlines instead of replacing them. */
  function pickOverlay(): { setPickHover(element: Element | null): void; clear(): void } {
    return {
      setPickHover: (element) => {
        if (pointed !== null && pointed.found !== null) {
          overlayOf().setGroup(pointed.picked, pointed.found.elements.filter((other) => other !== pointed?.picked), element)
        } else overlayOf().setPickHover(element)
      },
      clear: () => overlayOf().clear(),
    }
  }

  function showGroup(): void {
    if (pointed === null) return
    if (pointed.found !== null) {
      overlayOf().setGroup(pointed.picked, pointed.found.elements.filter((other) => other !== pointed?.picked))
    } else overlayOf().setPickHover(pointed.picked)
  }

  /**
   * The link a box consists of, when there is nothing else in the box. A card is often a link inside an
   * `<article>`: both look the same on the page, but only a click on the link opens the item.
   */
  function onlyLinkIn(element: Element): Element | null {
    if (element.closest('a[href], button, [role="button"]') !== null) return null
    const controls = element.querySelectorAll('a[href], button, input, select, textarea, [role="button"]')
    const link = controls[0]
    if (link === undefined || !link.matches('a[href]') || [...controls].some((control) => !link.contains(control))) return null
    const textOf = (node: Element): string => (node.textContent ?? '').replace(/\s+/g, ' ').trim()
    const text = textOf(link)
    return text !== '' && text === textOf(element) ? link : null
  }

  /** What the click landed on, as the outline's own element (the control around a label, the cell, …). */
  function canonicalOf(clicked: Element): { element: Element; entry: ReturnType<typeof entryForPick> } | null {
    if (outlineBuild === null) return null
    const element = onlyLinkIn(clicked) ?? clicked
    const entry = entryForPick(outlineBuild, element)
    if (entry === null) return null
    return { element: outlineBuild.index.resolve(entry.id) ?? element, entry }
  }

  /**
   * The picked element's surroundings, or back again: the panel's way to mean
   * the whole box instead of one line in it. Steps to the next parent that is
   * another element for the outline; false when there is none.
   */
  function resizePick(direction: 'larger' | 'smaller'): boolean {
    if (pick === null || pointed === null) return false
    const from = pointed.picked
    if (direction === 'smaller') {
      const back = smaller.shift()
      if (back === undefined) return false
      pickOne(back)
      return true
    }
    let parent = from.parentElement
    while (parent !== null && parent !== doc.body && parent !== doc.documentElement) {
      const target = canonicalOf(parent)
      if (target !== null && target.element !== from && target.element.contains(from)) {
        const walked = [from, ...smaller]
        pickOne(target.element)
        smaller = walked
        return true
      }
      parent = parent.parentElement
    }
    return false
  }

  /** Picks exactly this element, as a click on it would. */
  function pickOne(element: Element): void {
    const rest = smaller
    pickMode = 'only'
    onPointed(pickSessionId ?? '', element)
    smaller = rest
  }

  function onPointed(sessionId: string, clicked: Element): void {
    smaller = []
    const target = canonicalOf(clicked)
    // Only a password field (or no outline at all): keep pointing.
    if (target === null) return
    const { element, entry } = target
    const previous = pointed
    if (previous === null || pickMode === 'only') {
      const found = findGroup(doc, { include: [element] })
      pointed = { picked: element, included: [element], excluded: [], found }
      showGroup()
      deps.postBackground?.({ type: 'builder-picked', sessionId: pickSessionId ?? sessionId, entry, group: infoOf(found) })
      return
    }
    const report = (change: BuilderGroupReport['change']): void =>
      deps.postBackground?.({ type: 'builder-group', sessionId: pickSessionId ?? sessionId, change, entry, group: infoOf(previous.found) })
    if (element === previous.picked) return report('unchanged')
    // Inside the shown group: taken out; outside it: added.
    const inside = previous.found?.elements.includes(element) === true
    const include = inside ? previous.included.filter((other) => other !== element) : [...previous.included, element]
    const exclude = inside ? [...previous.excluded, element] : previous.excluded.filter((other) => other !== element)
    const found = findGroup(doc, { include, exclude, ...(previous.found !== null ? { previous: previous.found.elements } : {}) })
    if (found === null) return report('no-rule') // the click is undone: the shown group stays
    pointed = { picked: previous.picked, included: include, excluded: exclude, found }
    showGroup()
    deps.postBackground?.({ type: 'builder-group', sessionId: pickSessionId ?? sessionId, change: inside ? 'removed' : 'added', entry, group: infoOf(found) })
  }

  function startPick(sessionId: string): void {
    pickSessionId = sessionId
    pick?.stop()
    pointed = null
    pickMode = 'only'
    pick = startPickMode({
      overlay: pickOverlay(),
      doc,
      onPointed: (element) => onPointed(sessionId, element),
      onPick: (element) => {
        // Enter: the selected element is the last one pointed at, and the pointing is over.
        pick = null
        onPointed(sessionId, element)
        overlayOf().clear()
      },
      onCancel: () => {
        pick = null
        pointed = null
        overlayOf().clear()
        deps.postBackground?.({ type: 'builder-pick-cancelled', sessionId: pickSessionId ?? sessionId })
      },
    })
  }

  /** Goes on with the group chosen before, so that a click takes an element out of it; null when it is gone. */
  function resumePick(): { entry: NonNullable<ReturnType<typeof entryForPick>>; group: BuilderGroupInfo } | null {
    const before = lastPointed
    if (before === null || before.found === null || !before.picked.isConnected || outlineBuild === null) return null
    const entry = entryForPick(outlineBuild, before.picked)
    const found = findGroup(doc, { include: before.included, exclude: before.excluded, previous: before.found.elements })
    if (entry === null || found === null) return null
    pointed = { ...before, found }
    pickMode = 'all'
    showGroup()
    return { entry, group: infoOf(found) as BuilderGroupInfo }
  }

  function stopPick(): void {
    pick?.stop()
    pick = null
    if (pointed !== null) lastPointed = pointed
    pointed = null
    overlay?.clear()
  }

  /* ---------------- step execution (decision 1) ---------------- */

  function fieldsOf(): Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement> {
    const fields: Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement> = []
    for (const el of doc.querySelectorAll('input, textarea, select')) {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) fields.push(el)
    }
    return fields
  }

  /** Textual-field boxes in viewport coordinates (the screenshot mask's blanks). */
  function fieldRects(): Array<{ x: number; y: number; width: number; height: number }> {
    const rects: Array<{ x: number; y: number; width: number; height: number }> = []
    for (const field of fieldsOf()) {
      const type = field instanceof HTMLInputElement ? (field.getAttribute('type') ?? 'text').toLowerCase() : 'field'
      if (type === 'hidden' || type === 'password') continue
      const rect = field.getBoundingClientRect?.()
      if (rect === undefined) continue
      if (rect.width === 0 && rect.height === 0) continue
      rects.push({ x: rect.left, y: rect.top, width: rect.width, height: rect.height })
      if (rects.length >= 40) break
    }
    return rects
  }

  /**
   * Resolves the locators IN DECLARED ORDER with the recorder locator
   * machinery (first locator with any visible match wins — the run
   * resolver's exact semantics), returning the acted element, the matched
   * locator string and the visible match count.
   */
  function resolveFor(locators: string[], root: ParentNode = doc): { element?: Element; matchedLocator: string | null; matchCount: number } {
    for (const locator of locators) {
      const candidates = resolveLocatorCandidates(locator, root)
      if (candidates.length > 0) {
        return { element: candidates[0], matchedLocator: locator, matchCount: candidates.length }
      }
    }
    return { matchedLocator: null, matchCount: 0 }
  }

  /** Evaluates the step's expect with the interpreter's assertion logic (decision 3, check 1). */
  async function evaluateExpect(expect: RunStepPayload['expect']): Promise<Array<{ check: string; passed: boolean; expected?: string }>> {
    if (expect === undefined) return []
    const results: Array<{ check: string; passed: boolean; expected?: string }> = []
    const deadlineMs = expect.timeoutMs ?? defaultTimeoutMs
    if (expect.textVisible !== undefined) {
      const outcome = await waitFor(doc, { textVisible: expect.textVisible }, deadlineMs)
      results.push({ check: 'textVisible', passed: outcome.met, expected: expect.textVisible })
    }
    if (expect.fieldEquals !== undefined) {
      const outcome = await waitFor(doc, { fieldEquals: expect.fieldEquals }, deadlineMs)
      results.push({ check: 'fieldEquals', passed: outcome.met, expected: expect.fieldEquals })
    }
    if (expect.elementPresent !== undefined) {
      const outcome = await waitFor(doc, { elementPresent: expect.elementPresent }, deadlineMs)
      results.push({ check: 'elementPresent', passed: outcome.met, expected: expect.elementPresent })
    }
    return results
  }

  function currentUrl(): string {
    return doc.defaultView?.location.href ?? doc.URL ?? ''
  }

  async function runStep(payload: RunStepPayload): Promise<BuilderContentReply> {
    let root: ParentNode = doc
    if (payload.inRow !== undefined) {
      const scope = resolveWithin(payload.inRow, doc)
      if (!scope.ok) return { type: 'builder-run-step-result', ok: false, notPressed: true, error: 'not-found' }
      root = scope.container
    }
    const resolved = resolveFor(payload.locators, root)
    const acted = resolved.element
    if (acted === undefined) {
      return { type: 'builder-run-step-result', ok: false, notPressed: true, error: 'not-found' }
    }
    // Checked again here: the field may have become a password field since the step was chosen.
    if ((payload.kind === 'type' || payload.kind === 'select' || payload.kind === 'check') && acted instanceof HTMLInputElement && acted.type.toLowerCase() === 'password') {
      return { type: 'builder-run-step-result', ok: false, notPressed: true, error: 'that is a password field: nothing is ever typed into it' }
    }

    switch (payload.kind) {
      case 'extract': {
        // The acted element's value (a field's value or its own text) —
        // device-side page data; the reply carries it once, the LOG stores
        // only the step (never the value).
        const value =
          acted instanceof HTMLInputElement || acted instanceof HTMLTextAreaElement || acted instanceof HTMLSelectElement
            ? acted.value
            : (acted.textContent ?? '').replace(/\s+/g, ' ').trim()
        const checks = await evaluateExpect(payload.expect)
        return {
          type: 'builder-run-step-result',
          ok: true,
          matchedLocator: resolved.matchedLocator,
          matchCount: resolved.matchCount,
          url: currentUrl(),
          checks,
          extracted: payload.extractName !== undefined && value !== '' ? [{ name: payload.extractName, value }] : [],
        }
      }
      default: {
        // click / type / select / check / download / save_page / wait_for:
        // resolve → plain event (the run adapter's exact DOM semantics),
        // then the expect wait. download dispatches the target's click (the
        // browser starts the transfer); the cold replay verifies the file for
        // real through the download hooks. wait_for and save_page press
        // nothing, as in a run.
        const applied =
          payload.kind === 'type'
            ? applyEvent(acted, { kind: 'input', text: payload.value ?? '' })
            : payload.kind === 'select' || payload.kind === 'check'
              ? applyEvent(acted, { kind: 'change', value: payload.value ?? '' })
              : payload.kind === 'wait_for' || payload.kind === 'save_page'
                ? { ok: true as const }
                : applyEvent(acted, { kind: 'click' }, payload.payment !== undefined ? { payment: payload.payment } : {})
        if (!applied.ok) {
          return { type: 'builder-run-step-result', ok: false, notPressed: true, error: applied.error ?? 'the action could not be applied', ...(applied.paymentButton !== undefined ? { paymentButton: applied.paymentButton, paymentLabel: applied.paymentLabel ?? '' } : {}) }
        }
        const checks = await evaluateExpect(payload.expect)
        const failed = checks.find((result) => !result.passed)
        return {
          type: 'builder-run-step-result',
          ok: failed === undefined,
          ...(failed !== undefined ? { error: `the expected result was not met (${failed.check})` } : {}),
          matchedLocator: resolved.matchedLocator,
          matchCount: resolved.matchCount,
          url: currentUrl(),
          checks,
        }
      }
    }
  }

  /* ---------------- the command surface ---------------- */

  async function handleCommand(command: BuilderToContent): Promise<BuilderContentReply> {
    switch (command.type) {
      case 'builder-outline': {
        // The picked element keeps its place in the new outline, under a new id.
        const keep = command.keep !== undefined ? (outlineBuild?.index.resolve(command.keep) ?? null) : null
        marks = command.marks === true
        const built = freshOutline(marks ? seen : null)
        outlineBuild = built
        overlayOf().clear()
        return {
          type: 'builder-outline-result',
          ...(command.keep !== undefined ? { kept: keep !== null ? entryForPick(built, keep) : null } : {}),
          outline: built.outline,
          masking: built.masking,
          url: currentUrl(),
          ...(built.appeared !== undefined ? { appeared: built.appeared } : {}),
        }
      }
      case 'builder-mark-seen': {
        seen = visibleElements(doc)
        return { type: 'builder-mark-seen-result', ok: true }
      }
      case 'builder-item-link': {
        const element = resolveLocatorCandidates(command.locator, doc)[0]
        const href = element !== undefined ? itemAddress(element) : null
        return { type: 'builder-item-link-result', ok: href !== null, ...(href !== null ? { href } : {}) }
      }
      case 'builder-outline-more': {
        const indexed = ensureFreshIndex()
        if (indexed === null) return null
        return {
          type: 'builder-outline-more-result',
          outline: buildOutlineMore(indexed.build.index, command.near),
          ...(indexed.rebuilt ? { masking: indexed.build.masking } : {}),
        }
      }
      case 'builder-outline-region': {
        const indexed = ensureFreshIndex()
        if (indexed === null) return null
        return {
          type: 'builder-outline-region-result',
          outline: buildOutlineRegion(indexed.build.index, command.landmark),
          ...(indexed.rebuilt ? { masking: indexed.build.masking } : {}),
        }
      }
      case 'builder-highlight-proposal': {
        if (outlineBuild === null) return { type: 'builder-highlight-proposal-result', ok: false, reason: 'no-outline' }
        const named = outlineBuild.index.resolve(command.id)
        if (named === null) {
          return { type: 'builder-highlight-proposal-result', ok: false, reason: 'unknown-id' }
        }
        const entry = outlineBuild.index.entryFor(named)
        const element = command.whole === true && entry?.role !== 'caption' ? wholeFieldOf(named) : named
        overlayOf().setProposal(element, { step: command.step, kind: command.kind })
        const scope = element.ownerDocument ?? doc
        // A caption entry stands for the value beside it: the ad's fields are
        // optional, so the caption (never a position) is what finds it again.
        const captionLocator = entry !== null && entry.role === 'caption' && entry.name !== '' ? `beside=${entry.name}` : null
        let candidates =
          captionLocator !== null
            ? [{ locator: captionLocator, matches: resolveLocatorCandidates(captionLocator, scope).length, within: undefined as string | undefined }]
            : computeLocatorCandidates(scope, element)
        // A value that is read: its caption finds it on the other items, its text and position may not.
        const readCaption = captionLocator === null && command.kind === 'extract' ? captionOfValue(scope, element) : null
        // A whole section or list is found by its place: its own words are this one item's.
        if (element !== named) candidates = candidates.filter((candidate) => candidate.locator.startsWith('css='))
        // Locators must stay in the schema's order (role first, css and position last), so those that would stand
        // before it go: they name this one item by its own words anyway.
        if (readCaption !== null) {
          candidates = [{ locator: `beside=${readCaption}`, matches: 1, within: undefined }, ...candidates.filter((candidate) => !candidate.locator.startsWith('role='))]
        } else if (captionLocator === null && command.kind === 'extract' && isMainHeading(scope, element)) {
          candidates = [{ locator: 'css=h1', matches: 1, within: undefined }, ...candidates.filter((candidate) => /^(css|pos)=/.test(candidate.locator) && candidate.locator !== 'css=h1')]
        }
        // A navigate runs from the target's address.
        const href = itemAddress(element)
        const group = command.kind === 'click' || command.kind === 'download' ? findGroup(doc, { include: [element], skipOdd: true }) : null
        const similar = infoOf(group)
        if (group !== null && similar !== null && allLinked(group.elements, currentUrl())) similar.linked = true
        return {
          type: 'builder-highlight-proposal-result',
          ok: true,
          ...(entry !== null ? { entry } : {}),
          locators: candidates.map((candidate) => ({
            locator: candidate.locator,
            matches: candidate.matches,
            ...(candidate.within !== undefined ? { within: candidate.within } : {}),
          })),
          ...(href !== null ? { href } : {}),
          // A password is never typed by the AI.
          ...(element instanceof HTMLInputElement && element.type.toLowerCase() === 'password' ? { password: true as const } : {}),
          webLink: isWebLink(element),
          paymentName: paymentButtonName(element),
          pressLabel: pressLabel(element),
          ...(similar !== null ? { similar } : {}),
        }
      }
      case 'builder-highlight-locator': {
        const matches = resolveLocatorCandidates(command.locator, doc)
        overlayOf().setMultipleMatches(matches.slice(0, 8))
        return { type: 'builder-highlight-locator-result', matched: matches.length > 0, matches: matches.length }
      }
      case 'builder-find-element': {
        // In the rows of a list the field is looked for row by row: the first row that has it.
        const roots: ParentNode[] = command.rows === undefined ? [doc] : resolveLocatorCandidates(command.rows, doc)
        let found: Element | undefined
        for (const root of roots) {
          found = resolveFor(command.locators, root).element
          if (found !== undefined) break
        }
        if (command.mark === true) overlayOf().setOld(found ?? null)
        return { type: 'builder-find-element-result', found: found !== undefined }
      }
      case 'builder-find-list': {
        const list = findListAgain(doc, command.itemLocators)
        return { type: 'builder-find-list-result', ...(list !== null ? { list: { locator: list.locator, count: list.count } } : {}) }
      }
      case 'builder-pager': {
        if (outlineBuild === null) return { type: 'builder-pager-result', ok: false, reason: 'no-outline' }
        const element = outlineBuild.index.resolve(command.id)
        if (element === null) return { type: 'builder-pager-result', ok: false, reason: 'unknown-id' }
        const pager = pagerOfControl(element)
        if (pager === null) return { type: 'builder-pager-result', ok: false, reason: 'no-pager' }
        const scope = element.ownerDocument ?? doc
        // Only what finds exactly this control again on another page: no positions.
        const target = computeLocatorCandidates(scope, pager.element)
          .filter((candidate) => candidate.matches === 1 && !candidate.locator.startsWith('pos='))
          .map((candidate) => candidate.locator)
        if (target.length === 0) return { type: 'builder-pager-result', ok: false, reason: 'no-locator' }
        return { type: 'builder-pager-result', ok: true, by: pager.by, target }
      }
      case 'builder-next-page': {
        const found = findNextPageControl(doc, command.spec, command.currentPage)
        // A payment button is no way to the next page, whatever the pager says.
        const control = found.control !== null && paymentButtonName(found.control) === null ? found.control : null
        if (command.act === 'open' && control !== null) {
          // After the answer has left: the click may take the page away.
          setTimeout(() => applyEvent(control, { kind: 'click' }), 50)
        }
        return { type: 'builder-next-page-result', pagerSeen: found.pagerSeen, nextFound: control !== null }
      }
      case 'builder-clear-highlight': {
        overlay?.clear()
        return { type: 'builder-clear-highlight-result' }
      }
      case 'builder-pick-start': {
        // The pick reports an OUTLINE entry, so the frame needs a live index:
        // build one when this frame has none (it was injected after the
        // session's first outline) or rebuild a stale one, and hand the
        // fresh outline + masking back for the session to adopt.
        let fresh: OutlineBuild | null = null
        if (outlineBuild === null) {
          outlineBuild = freshOutline()
          fresh = outlineBuild
        } else {
          const indexed = ensureFreshIndex()
          if (indexed !== null && indexed.rebuilt) fresh = indexed.build
        }
        startPick(command.sessionId)
        const resumed = command.resume === true ? resumePick() : null
        return {
          type: 'builder-pick-start-result',
          ok: true,
          ...(fresh !== null ? { outline: fresh.outline, masking: fresh.masking } : {}),
          ...(resumed !== null ? { resumed } : {}),
        }
      }
      case 'builder-pick-stop': {
        stopPick()
        return { type: 'builder-pick-stop-result' }
      }
      case 'builder-row': {
        if (outlineBuild === null) return { type: 'builder-row-result', ok: false, reason: 'no-outline' }
        const element = outlineBuild.index.resolve(command.id)
        if (element === null) return { type: 'builder-row-result', ok: false, reason: 'unknown-id' }
        const found = rowAround(doc, element, command.rows)
        return { type: 'builder-row-result', ...found }
      }
      case 'builder-captions': {
        if (outlineBuild === null) return { type: 'builder-captions-result', ok: false, others: [] }
        const element = outlineBuild.index.resolve(command.id)
        if (element === null) return { type: 'builder-captions-result', ok: false, others: [] }
        return { type: 'builder-captions-result', ok: true, ...captionsAround(doc, element) }
      }
      case 'builder-fields':
        return { type: 'builder-fields-result', ...pageFields(doc, command.words) }
      case 'builder-caption-entry': {
        if (outlineBuild === null) return { type: 'builder-caption-entry-result', ok: false }
        const wanted = command.caption.replace(/\s+/g, ' ').trim().toLowerCase()
        const found = outlineBuild.index.pairs().find((pair) => pair.entry.role === 'caption' && pair.entry.name.toLowerCase() === wanted)
        return found === undefined ? { type: 'builder-caption-entry-result', ok: false } : { type: 'builder-caption-entry-result', ok: true, entry: found.entry }
      }
      case 'builder-pick-mode': {
        pickMode = command.mode
        return { type: 'builder-pick-mode-result', ok: pick !== null }
      }
      case 'builder-pick-resize':
        return { type: 'builder-pick-resize-result', ok: resizePick(command.direction) }
      case 'builder-run-step':
        return runStep(command)
      case 'builder-check-expect': {
        const checks = await evaluateExpect(command.expect)
        return { type: 'builder-check-expect-result', checks, url: currentUrl() }
      }
      case 'builder-data-sent-since': {
        return { type: 'builder-data-sent-since-result', sent: isDataSendWithin(dataSentFeed, command.sinceIso) }
      }
      case 'builder-opened-urls-since': {
        return { type: 'builder-opened-urls-since-result', urls: openedUrlsSince(openedFeed, command.sinceIso) }
      }
      case 'builder-field-rects': {
        return { type: 'builder-field-rects-result', rects: fieldRects() }
      }
      case 'builder-page-status': {
        const view = doc.defaultView
        const ready = view !== null && (view.document.readyState === 'complete' || view.document.readyState === 'interactive')
        return { type: 'builder-page-status-result', url: currentUrl(), ready, picking: pick !== null }
      }
      default:
        // Exhaustiveness guard: an unknown builder command never answers.
        return { type: 'builder-clear-highlight-result' }
    }
  }

  return {
    handleCommand,
    destroy(): void {
      stopPick()
      overlay?.destroy()
      overlay = null
      outlineBuild = null
      doc.defaultView?.removeEventListener('message', onWindowMessage)
    },
    currentOutline: () => (outlineBuild !== null ? outlineBuild.outline : null),
  }
}
