/**
 * Data-sent detection (task 2.5, design decision 5).
 *
 * A MAIN-world helper observes the page's outgoing activity DURING
 * RECORDING ONLY — `fetch`, `XMLHttpRequest` (`open`/`send`), `navigator`
 * `.sendBeacon`, and form `submit` events — and reports every occurrence to
 * the ISOLATED capture script via `window.postMessage`
 * (`{ source: 'bwa-recorder-observe', kind, url, at }`; plain string
 * fields only, so the payload crosses the world boundary cleanly). The
 * capture script windows the feed against each action and sets the step's
 * `dataSent` flag.
 *
 * The flag INFORMS, it never decides (design 5): the effect question the
 * user answers classifies the step. The windowing helper
 * (`isDataSendWithin`) is pure and unit-tested here; the patching code is
 * exercised through injectable scopes (a small jsdom smoke test drives
 * fetch/XHR/beacon/submit through a fake window slice).
 *
 * Patching rules (page-safety): the installer patches the page's APIs ONLY
 * where the recording session asked for it (the script is registered
 * dynamically with `world: 'MAIN'`, like `blob-catch`), wraps WITHOUT
 * altering behaviour (originals are always called, arguments pass through,
 * return values are returned), NEVER restores, and guards against
 * double-patching with a marker on the window holder. A submit listener is
 * attached CAPTURE-phase and PASSIVE — it never calls `preventDefault`, so
 * submissions behave exactly as without the observer.
 */

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

/** The observation window the capture holds each finished action open (ms). */
export const DATA_SENT_WINDOW_MS = 1200

/** The `source` marker on every observer message (the capture script filters on it). */
export const OBSERVE_MESSAGE_SOURCE = 'bwa-recorder-observe'

export type DataSentKind = 'fetch' | 'xhr' | 'beacon' | 'form-submit'

/** One observed outgoing activity, as it arrives in the capture script's feed. */
export interface DataSentFeedEvent {
  kind: DataSentKind
  /** The request URL (or the submitted form's action / the document URL); may be absent when unknowable. */
  url?: string
  /** ISO moment the page initiated the activity. */
  at: string
}

/**
 * The `source` marker on "the page opened a new tab" messages (window.open
 * or a link with a new-tab target). Kept apart from the data-sent feed: an
 * opened tab is not data sent. The guided builder uses the address to follow
 * a tab whose own address the extension may not read yet (no site access).
 */
export const OPEN_MESSAGE_SOURCE = 'bwa-open-observe'

/** One "the page opened a new tab at this address" event. */
export interface OpenedUrlEvent {
  url: string
  at: string
}

/** The frame's guard for opened-tab messages: right source, a web address, a parseable moment. */
export function parseOpenedUrlMessage(data: unknown): OpenedUrlEvent | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as { source?: unknown; url?: unknown; at?: unknown }
  if (record.source !== OPEN_MESSAGE_SOURCE) return null
  if (typeof record.url !== 'string' || !/^https?:\/\//i.test(record.url)) return null
  if (typeof record.at !== 'string' || Number.isNaN(Date.parse(record.at))) return null
  return { url: record.url, at: record.at }
}

/** The addresses the page opened in new tabs at or after `sinceIso`, oldest first. */
export function openedUrlsSince(feed: readonly OpenedUrlEvent[], sinceIso: string): string[] {
  const since = Date.parse(sinceIso)
  if (Number.isNaN(since)) return []
  return feed.filter((event) => Date.parse(event.at) >= since).map((event) => event.url)
}

/** The window holder key guarding against double installation. */
export const DATA_SENT_MARKER = '__bwaDataSentObserverInstalled'

/**
 * True when at least one feed event happened within the observation window
 * AFTER the action was performed: `[action.at, action.at + windowMs]`.
 * Unparseable timestamps never count (an honest empty answer, not a guess).
 *
 * Known, accepted limitation: an action's `at` is when the interaction
 * finished, so data sent WHILE the user was still typing (search-as-you-
 * type) can fall before the window. The flag informs only — the user's
 * effect answer decides.
 */
export function isDataSendWithin(feed: readonly DataSentFeedEvent[], actionAtIso: string, windowMs: number = DATA_SENT_WINDOW_MS): boolean {
  const actionAt = Date.parse(actionAtIso)
  if (Number.isNaN(actionAt)) return false
  for (const event of feed) {
    const at = Date.parse(event.at)
    if (Number.isNaN(at)) continue
    if (at >= actionAt && at <= actionAt + windowMs) return true
  }
  return false
}

/**
 * The capture script's message guard: accepts only well-formed observer
 * messages (right `source`, known `kind`, parseable `at`). Anything else —
 * other pages' messages, other extensions' noise, malformed entries — is
 * ignored, never counted.
 */
export function parseDataSentMessage(data: unknown): DataSentFeedEvent | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as { source?: unknown; kind?: unknown; url?: unknown; at?: unknown }
  if (record.source !== OBSERVE_MESSAGE_SOURCE) return null
  if (record.kind !== 'fetch' && record.kind !== 'xhr' && record.kind !== 'beacon' && record.kind !== 'form-submit') return null
  if (typeof record.at !== 'string' || Number.isNaN(Date.parse(record.at))) return null
  return {
    kind: record.kind,
    ...(typeof record.url === 'string' && record.url !== '' ? { url: record.url } : {}),
    at: record.at,
  }
}

/* ------------------------------------------------------------------ */
/* The MAIN-world installer                                            */
/* ------------------------------------------------------------------ */

/** The `this` shape the XHR wrapper uses to remember the open URL. */
export interface DataSentXhr {
  __bwaXhrUrl?: string
  [key: string]: unknown
}

/** The XMLHttpRequest.prototype slice the installer patches (injectable for tests). */
export interface XMLHttpRequestSlice {
  open(this: DataSentXhr, method: string, url: string, ...rest: unknown[]): unknown
  send(this: DataSentXhr, body?: unknown): unknown
}

/**
 * Everything the installer touches, injectable so tests drive it without a
 * real main world. In production the WXT entrypoint passes the real
 * `window`, `XMLHttpRequest.prototype` and `document`.
 */
export interface DataSentScope {
  win: {
    postMessage(message: unknown, targetOrigin: string): void
    fetch?(input: unknown, init?: unknown): Promise<unknown>
    open?(url?: string | URL, target?: string, features?: string): unknown
    navigator?: { sendBeacon?(url: string | URL, data?: unknown): boolean }
  }
  xhrPrototype?: XMLHttpRequestSlice
  /** HTMLAnchorElement.prototype (links clicked by script). */
  anchorPrototype?: { click(this: HTMLAnchorElement): void }
  doc?: Document
  /** Holds the installed marker (the real window in production). */
  markerHolder?: Record<string, unknown>
}

/** Best-effort string form of a fetch input (string, URL, or Request). */
function describeFetchInput(input: unknown): string | undefined {
  try {
    if (typeof input === 'string') return input
    if (input instanceof URL) return input.href
    const request = input as { url?: unknown } | null
    if (request !== null && typeof request === 'object' && typeof request.url === 'string') return request.url
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Installs the observer. Idempotent: a second installation (a re-injected
 * script) is a no-op returning false. There is NO uninstall — the patches
 * live for the page's lifetime, which is exactly the recording's lifetime
 * (the session stops registering the script when the recording ends).
 * Returns whether THIS call installed anything.
 */
export function installDataSentObserver(scope: DataSentScope): boolean {
  const holder = scope.markerHolder ?? (scope.win as unknown as Record<string, unknown>)
  if (holder[DATA_SENT_MARKER] === true) return false
  holder[DATA_SENT_MARKER] = true

  const post = (kind: DataSentKind, url?: string): void => {
    scope.win.postMessage(
      { source: OBSERVE_MESSAGE_SOURCE, kind, ...(url !== undefined && url !== '' ? { url } : {}), at: new Date().toISOString() },
      '*',
    )
  }

  // fetch: report, then call through untouched.
  const originalFetch = scope.win.fetch
  if (typeof originalFetch === 'function') {
    scope.win.fetch = (input: unknown, init?: unknown): Promise<unknown> => {
      post('fetch', describeFetchInput(input))
      return originalFetch.call(scope.win, input, init)
    }
  }

  // XHR: `open` remembers the URL on the instance; `send` reports it.
  const xhrPrototype = scope.xhrPrototype
  if (xhrPrototype !== undefined) {
    const originalOpen = xhrPrototype.open
    const originalSend = xhrPrototype.send
    xhrPrototype.open = function (this: DataSentXhr, method: string, url: string, ...rest: unknown[]): unknown {
      try {
        this.__bwaXhrUrl = String(url)
      } catch {
        // An exotic `this`: the request still goes out, only unreported.
      }
      return originalOpen.apply(this, [method, url, ...rest])
    }
    xhrPrototype.send = function (this: DataSentXhr, body?: unknown): unknown {
      post('xhr', typeof this?.__bwaXhrUrl === 'string' ? this.__bwaXhrUrl : undefined)
      return originalSend.call(this, body)
    }
  }

  // sendBeacon: report, then call through.
  const navigator_ = scope.win.navigator
  const originalBeacon = navigator_?.sendBeacon
  if (navigator_ !== undefined && typeof originalBeacon === 'function') {
    navigator_.sendBeacon = (url: string | URL, data?: unknown): boolean => {
      post('beacon', String(url))
      return originalBeacon.call(navigator_, url, data)
    }
  }

  // New tabs: window.open and new-tab links report the address they open
  // (resolved against the page), then behave exactly as before.
  const postOpened = (raw: unknown): void => {
    try {
      if (raw === undefined || raw === null || String(raw) === '') return
      const base = scope.doc?.baseURI ?? scope.doc?.location?.href
      const url = base !== undefined ? new URL(String(raw), base).href : new URL(String(raw)).href
      if (!/^https?:\/\//i.test(url)) return
      scope.win.postMessage({ source: OPEN_MESSAGE_SOURCE, url, at: new Date().toISOString() }, '*')
    } catch {
      // An unparseable address: the tab still opens, only unreported.
    }
  }
  const originalOpen = scope.win.open
  if (typeof originalOpen === 'function') {
    scope.win.open = (url?: string | URL, target?: string, features?: string): unknown => {
      postOpened(url)
      return originalOpen.call(scope.win, url, target, features)
    }
  }
  // A link made by script and clicked without ever joining the page: its
  // click event never reaches the document, so the method itself reports.
  const anchorPrototype = scope.anchorPrototype
  if (anchorPrototype !== undefined) {
    const originalClick = anchorPrototype.click
    anchorPrototype.click = function (this: HTMLAnchorElement): void {
      const target = (this.getAttribute('target') ?? '').toLowerCase()
      if (!this.isConnected && !['', '_self', '_top', '_parent'].includes(target)) postOpened(this.getAttribute('href'))
      originalClick.call(this)
    }
  }
  scope.doc?.addEventListener('click', (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
    for (const node of path) {
      if (typeof Element === 'undefined' || !(node instanceof Element) || node.tagName.toLowerCase() !== 'a') continue
      const target = (node.getAttribute('target') ?? '').toLowerCase()
      if (target !== '' && target !== '_self' && target !== '_top' && target !== '_parent') postOpened(node.getAttribute('href'))
      return
    }
  }, { capture: true, passive: true })

  // Form submissions: capture-phase, PASSIVE — never prevents the submission.
  scope.doc?.addEventListener('submit', (event) => {
    const target = event.target
    const action = target instanceof Element ? target.getAttribute('action') : null
    const docUrl = scope.doc?.location?.href
    post('form-submit', action ?? (typeof docUrl === 'string' ? docUrl : undefined))
  }, { capture: true, passive: true })

  return true
}
