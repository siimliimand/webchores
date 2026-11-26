/**
 * The in-page half of the real PageAdapter (task 4.7).
 *
 * Framework-free and `chrome.*`-free so it is testable in jsdom: the content
 * script (`content/inpage.ts`) receives `BackgroundToContent` commands and
 * answers them by calling into this module. It runs in the page's ISOLATED
 * world, one instance per frame, and never touches extension storage.
 *
 * Contract notes:
 * - Resolution uses the interpreter's locator library DIRECTLY (same ranking,
 *   same open-shadow-root piercing, same visibility rules as the engine
 *   tests' fake — engine tests and reality agree by construction).
 * - Events are UNTRUSTED synthetic events BY DESIGN (decision-log 001: ship
 *   without `debugger`). A site that ignores plain events fails its step's
 *   expected-result check later — the fixture portal's /trusted page
 *   documents that failure path.
 * - Waiting happens in the page with ONE MutationObserver; this module never
 *   polls in a loop and answers immediately when the deadline has already
 *   passed. The timer is injectable so tests can drive the clock.
 * - The captcha probe is an honest heuristic and reports WHAT matched (for
 *   the run log); it never solves anything (task 3.10).
 */

import { deepQueryAll, isElementVisible, resolveLocator } from '@bwa/interpreter'
import type { PlainEvent, WaitCheck } from '@bwa/interpreter'

/* ------------------------------------------------------------------ */
/* Resolution                                                          */
/* ------------------------------------------------------------------ */

export interface ResolveOk {
  ok: true
  matchedLocator: string
  /** 0-based index into the target's declared locator list. */
  locatorIndex: number
  /** Nearby text of the matched element (page content — never logged). */
  text: string
  tag: string
  /** The element's field value when it is a field (for `fieldEquals`). */
  value?: string
  /** This frame's own URL — the adapter maps it to a frame id. */
  frameUrl: string
}

export interface ResolveMiss {
  ok: false
  frameUrl: string
}

export type ResolveReply = ResolveOk | ResolveMiss

/** Field elements whose `.value` a read reports and a type/select sets. */
function isField(el: Element): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
}

function visibleText(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Tries the target's locators IN DECLARED ORDER against one frame's document
 * and reports the first match. `frameUrl` rides every reply so the adapter
 * can route a follow-up dispatch into exactly this frame.
 */
export function resolveInDocument(doc: Document, locators: readonly string[]): ResolveReply {
  const frameUrl = doc.defaultView?.location.href ?? ''
  for (let index = 0; index < locators.length; index++) {
    const locator = locators[index] ?? ''
    const match = resolveLocator(locator, doc)
    if (match === null) continue
    const value = isField(match.element) ? match.element.value : undefined
    return {
      ok: true,
      matchedLocator: match.matchedVia,
      locatorIndex: index,
      text: visibleText(match.element),
      tag: match.element.tagName.toLowerCase(),
      ...(value !== undefined ? { value } : {}),
      frameUrl,
    }
  }
  return { ok: false, frameUrl }
}

/* ------------------------------------------------------------------ */
/* Event application                                                   */
/* ------------------------------------------------------------------ */

export interface EventApplied {
  ok: boolean
  error?: string
}

function dispatch(el: Element, event: Event): void {
  el.dispatchEvent(event)
}

/**
 * Applies one plain DOM event to the resolved element. Semantics mirror the
 * engine's fake adapter so engine tests and this page side agree:
 * - `click` → `el.click()` (an untrusted but otherwise ordinary click).
 * - `input` → focus, set the value, dispatch `input` (what a keystroke leaves behind).
 * - `change` → set the value (or the checked state for checkbox/radio, where
 *   the page's "field value" IS the checked state), then dispatch `change`.
 * - `submit` → `form.requestSubmit()` when the element belongs to a form,
 *   else a bare `submit` event.
 */
export function applyEvent(el: Element, event: PlainEvent): EventApplied {
  try {
    switch (event.kind) {
      case 'click': {
        if (el instanceof HTMLElement) {
          el.click()
        } else {
          dispatch(el, new MouseEvent('click', { bubbles: true, cancelable: true }))
        }
        return { ok: true }
      }
      case 'input': {
        if (el instanceof HTMLElement) el.focus()
        if (isField(el)) el.value = event.text
        dispatch(el, new Event('input', { bubbles: true }))
        return { ok: true }
      }
      case 'change': {
        if (el instanceof HTMLInputElement && (el.type.toLowerCase() === 'checkbox' || el.type.toLowerCase() === 'radio')) {
          // A checkbox's page value is its checked state; the fake adapter
          // lands the plain event's value in the field value either way.
          el.checked = event.value !== '' && event.value !== 'false' && event.value !== '0'
        } else if (isField(el)) {
          el.value = event.value
        }
        dispatch(el, new Event('change', { bubbles: true }))
        return { ok: true }
      }
      case 'submit': {
        const form = el.closest('form')
        if (form !== null && typeof form.requestSubmit === 'function') {
          form.requestSubmit()
          return { ok: true }
        }
        dispatch(form ?? el, new Event('submit', { bubbles: true, cancelable: true }))
        return { ok: true }
      }
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/* ------------------------------------------------------------------ */
/* Waiting                                                             */
/* ------------------------------------------------------------------ */

/** Injectable timer so tests drive the deadline (jsdom has a real one too). */
export interface InpageTimer {
  setTimeout(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const globalTimer: InpageTimer = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clear: (handle) => globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]),
}

export interface InpageWaitResult {
  met: boolean
  /** Only on a deadline timeout: the page never satisfied the checks. */
  timedOut?: boolean
  /** The observed field value for `fieldEquals` checks (page content — never logged). */
  observed?: string
}

function firstFieldValue(doc: Document): string | undefined {
  for (const el of deepQueryAll(doc, 'input, select, textarea')) {
    if (isField(el) && isElementVisible(el)) return el.value
  }
  return undefined
}

/** Evaluates every declared check against the CURRENT document state. */
function evaluateCheck(doc: Document, check: WaitCheck): InpageWaitResult {
  if (check.textVisible !== undefined) {
    const wanted = check.textVisible
    let found = false
    for (const el of deepQueryAll(doc, '*')) {
      if (!isElementVisible(el)) continue
      if ((el.textContent ?? '').includes(wanted)) {
        found = true
        break
      }
    }
    if (!found) return { met: false }
  }
  if (check.fieldEquals !== undefined) {
    // Page-level check: SOME visible field carries the expected value.
    let matched: string | undefined
    let any: string | undefined
    for (const el of deepQueryAll(doc, 'input, select, textarea')) {
      if (!isField(el) || !isElementVisible(el)) continue
      any ??= el.value
      if (el.value === check.fieldEquals) {
        matched = el.value
        break
      }
    }
    if (matched === undefined) return { met: false, ...(any !== undefined ? { observed: any } : {}) }
    return { met: true, observed: matched }
  }
  if (check.elementPresent !== undefined) {
    // Existence-style: hidden elements count (the locator library's opt-out).
    if (resolveLocator(check.elementPresent, doc, { includeHidden: true }) === null) return { met: false }
  }
  return { met: true, ...(check.fieldEquals !== undefined ? { observed: firstFieldValue(doc) } : {}) }
}

/**
 * Waits IN THE PAGE until every declared condition holds or `deadlineMs`
 * passes: evaluate immediately, then re-evaluate on MutationObserver
 * notifications. NEVER polls; resolves `{met:false, timedOut:true}` at the
 * deadline. A non-positive deadline evaluates once and answers at once.
 */
export function waitForInDocument(
  doc: Document,
  check: WaitCheck,
  deadlineMs: number,
  timer: InpageTimer = globalTimer,
): Promise<InpageWaitResult> {
  const first = evaluateCheck(doc, check)
  if (first.met || deadlineMs <= 0) {
    return Promise.resolve(first.met ? first : { met: false, timedOut: true, ...(first.observed !== undefined ? { observed: first.observed } : {}) })
  }
  return new Promise<InpageWaitResult>((resolve) => {
    let settled = false
    const finish = (result: InpageWaitResult): void => {
      if (settled) return
      settled = true
      observer.disconnect()
      timer.clear(handle)
      resolve(result)
    }
    const observer = new MutationObserver(() => {
      const result = evaluateCheck(doc, check)
      if (result.met) finish(result)
    })
    observer.observe(doc, { childList: true, subtree: true, attributes: true, characterData: true })
    const handle = timer.setTimeout(() => {
      const result = evaluateCheck(doc, check)
      finish(result.met ? result : { met: false, timedOut: true, ...(result.observed !== undefined ? { observed: result.observed } : {}) })
    }, deadlineMs)
  })
}

/* ------------------------------------------------------------------ */
/* Sign-in signal heuristic (task 6.1)                                 */
/* ------------------------------------------------------------------ */

/**
 * The wire shapes for the sign-in signal probe. They live here (not in
 * lib/protocol.ts) because the probe is an ADDITIVE command of the sign-in
 * flow, not part of the frozen adapter command set; the chrome adapter and
 * the content script import the types from this module.
 */
export interface SignInSignalProbe {
  present: boolean
  /** What matched (selectors/attributes — log-safe, never page content). */
  detail?: string
}

export type SignInProbeCommand = { type: 'has-sign-in-signal'; runId: string; stepId: string }

export type SignInProbeReply = {
  type: 'sign-in-signal-result'
  /** The replying frame's own URL (the adapter prefers the top frame's). */
  url: string
} & SignInSignalProbe

export function isSignInProbeCommand(value: unknown): value is SignInProbeCommand {
  if (typeof value !== 'object' || value === null) return false
  return (value as { type?: unknown }).type === 'has-sign-in-signal'
}

/** A visible password input is the strongest sign-in-form signal. */
function visiblePasswordField(doc: Document): Element | null {
  for (const el of deepQueryAll(doc, 'input[type="password"]')) {
    if (isElementVisible(el)) return el
  }
  return null
}

const SIGN_IN_AUTOCOMPLETE_HINTS = ['current-password', 'username', 'email'] as const
const SIGN_IN_FORM_NAME_RE = /login|signin|sign-in|log-in|logon|auth/i

/**
 * Does a form on the page LOOK like a sign-in form? Honest heuristic:
 * - a visible `input[type=password]`, or
 * - a visible username/email-ish field with a sign-in `autocomplete` hint
 *   (`current-password`, `username`, `email`), or
 * - any form whose action/id/name suggests sign-in (`login|signin|sign-in|auth`).
 *
 * Deliberately coarse — the design tunes it on the soak sites (decision 10).
 * A false signal costs one needless sign-in request; a missed signal fails
 * the run loudly with a broken-page report, so the bias is towards matching.
 */
export function hasSignInSignalInDocument(doc: Document): SignInSignalProbe {
  const password = visiblePasswordField(doc)
  if (password !== null) {
    return { present: true, detail: 'visible input[type=password]' }
  }

  for (const el of deepQueryAll(doc, 'input, textarea')) {
    if (!isElementVisible(el)) continue
    const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase()
    if (autocomplete === '' || autocomplete === 'off') continue
    if ((SIGN_IN_AUTOCOMPLETE_HINTS as readonly string[]).some((hint) => autocomplete.includes(hint))) {
      return { present: true, detail: `field with autocomplete="${autocomplete}"` }
    }
  }

  for (const form of deepQueryAll(doc, 'form')) {
    const action = form.getAttribute('action') ?? ''
    const id = form.getAttribute('id') ?? ''
    const name = form.getAttribute('name') ?? ''
    for (const [attr, value] of [
      ['action', action],
      ['id', id],
      ['name', name],
    ] as const) {
      if (value !== '' && SIGN_IN_FORM_NAME_RE.test(value)) {
        return { present: true, detail: `form ${attr} suggests sign-in` }
      }
    }
  }

  return { present: false }
}

/* ------------------------------------------------------------------ */
/* Captcha heuristic                                                   */
/* ------------------------------------------------------------------ */

export interface CaptchaProbe {
  present: boolean
  /** What matched (selectors/labels — safe for the run log). */
  matched: string[]
}

const CAPTCHA_SCRIPT_PATTERNS: ReadonlyArray<{ pattern: string; label: string }> = [
  { pattern: 'recaptcha', label: 'script[src*="recaptcha"] / iframe[src*="recaptcha"]' },
  { pattern: 'hcaptcha.com', label: 'script[src*="hcaptcha.com"] / iframe[src*="hcaptcha.com"]' },
  { pattern: 'challenges.cloudflare.com/turnstile', label: 'turnstile script/iframe' },
]

function attributeMentionsCaptcha(el: Element): string | null {
  const id = el.getAttribute('id') ?? ''
  if (id.toLowerCase().includes('captcha')) return `[id*="captcha"] → #${id}`
  const classNames = el.getAttribute('class') ?? ''
  for (const cls of classNames.split(/\s+/)) {
    if (cls.toLowerCase().includes('captcha')) return `[class*="captcha"] → .${cls}`
  }
  const label = el.getAttribute('aria-label') ?? ''
  if (label.toLowerCase().includes('captcha')) return `[aria-label*="captcha"]`
  const testId = el.getAttribute('data-testid') ?? ''
  if (testId.toLowerCase().includes('captcha')) return `[data-testid*="captcha"]`
  return null
}

function visibleRobotText(doc: Document): string | null {
  for (const el of deepQueryAll(doc, '*')) {
    if (!isElementVisible(el)) continue
    const text = (el.textContent ?? '').toLowerCase()
    if (text.includes("i'm not a robot") || text.includes('i’m not a robot')) {
      return 'text: "I\'m not a robot"'
    }
  }
  return null
}

/**
 * Honest captcha probe (task 3.10): provider script/iframe sources, elements
 * with `captcha` in id/class/aria-label/data-testid, or a visible
 * "I'm not a robot" label. Returns what matched so the run log can record
 * the reason; never solves or interacts with the challenge.
 */
export function isCaptchaPresentInDocument(doc: Document): CaptchaProbe {
  const matched: string[] = []
  for (const el of deepQueryAll(doc, 'script[src], iframe[src]')) {
    const src = el.getAttribute('src') ?? ''
    for (const { pattern, label } of CAPTCHA_SCRIPT_PATTERNS) {
      if (src.toLowerCase().includes(pattern) && !matched.includes(label)) matched.push(label)
    }
  }
  for (const el of deepQueryAll(doc, '[id], [class], [aria-label], [data-testid]')) {
    const hit = attributeMentionsCaptcha(el)
    if (hit !== null && !matched.includes(hit)) matched.push(hit)
  }
  const robot = visibleRobotText(doc)
  if (robot !== null) matched.push(robot)
  return { present: matched.length > 0, matched }
}
