/**
 * Keeps a RUN in its own tab (MAIN world). A run drives exactly one tab, and
 * Chrome's popup blocker stops `window.open` after a scripted click when
 * nobody is at the computer. So for a short while after a run's click, a page
 * that opens a new tab — `window.open(url)`, a blank window whose address it
 * fills in later (an invoice link made per click), a script-clicked new-tab
 * link — navigates THIS tab instead. Outside that window everything behaves
 * as the page wrote it: the script sits on every approved site, the user's
 * own browsing included, and must never change it.
 *
 * Armed by a synchronous DOM event from the isolated content script
 * (`content/inpage.ts`, right before it clicks). A page firing the event
 * itself only changes its own tab's behaviour. Top frame only.
 */

/** The arming event; dispatched on the document, shared by both worlds. */
export const OPEN_IN_TAB_EVENT = 'bwa-open-in-tab'

/**
 * Dispatched on the document when the page starts a request or opens
 * something while armed: the click did something (`content/deadClick.ts`).
 */
export const PAGE_ACTIVE_EVENT = 'bwa-page-active'

/** How long after a run's click an opened tab still belongs to it (ms). */
export const OPEN_IN_TAB_WINDOW_MS = 15_000

const MARKER = '__bwaOpenInTabInstalled'
const SAME_TAB_TARGETS = ['_self', '_top', '_parent']

export interface OpenInTabScope {
  win: { open(url?: string | URL, target?: string, features?: string): unknown; fetch?(input: unknown, init?: unknown): Promise<unknown> }
  doc: Document
  anchorPrototype: { click(this: HTMLAnchorElement): void }
  formPrototype?: { submit(this: HTMLFormElement): void }
  xhrPrototype?: { send(this: unknown, body?: unknown): void }
  navigate(url: string): void
  now(): number
}

export function installOpenInTab(scope: OpenInTabScope): void {
  const holder = scope.win as unknown as Record<string, unknown>
  if (holder[MARKER] === true) return
  holder[MARKER] = true

  let armedUntil = 0
  const active = (): void => {
    if (armed()) scope.doc.dispatchEvent(new Event(PAGE_ACTIVE_EVENT))
  }
  let watching = false
  /** From the first run click on: requests count as activity. Pages no run clicks in keep their own functions. */
  const watchRequests = (): void => {
    if (watching) return
    watching = true
    const originalFetch = scope.win.fetch
    if (typeof originalFetch === 'function') {
      scope.win.fetch = (input: unknown, init?: unknown): Promise<unknown> => {
        active()
        return originalFetch.call(scope.win, input, init)
      }
    }
    const xhr = scope.xhrPrototype
    if (xhr !== undefined) {
      const originalSend = xhr.send
      xhr.send = function (this: unknown, body?: unknown): void {
        active()
        originalSend.call(this, body)
      }
    }
  }
  scope.doc.addEventListener(OPEN_IN_TAB_EVENT, () => {
    armedUntil = scope.now() + OPEN_IN_TAB_WINDOW_MS
    watchRequests()
  })
  const armed = (): boolean => scope.now() <= armedUntil

  /** The absolute web address, or null for anything else (blank, blob:, …). */
  const webAddress = (raw: unknown): string | null => {
    try {
      if (raw === undefined || raw === null || String(raw) === '') return null
      const url = new URL(String(raw), scope.doc.baseURI)
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
    } catch {
      return null
    }
  }
  const go = (raw: unknown): void => {
    const url = webAddress(raw)
    if (url !== null) scope.navigate(url)
  }

  /** What the page gets instead of the new window: setting its address moves this tab. */
  const standIn = (): unknown => {
    const location = {
      get href(): string {
        return 'about:blank'
      },
      set href(value: string) {
        go(value)
      },
      assign: go,
      replace: go,
      toString: () => 'about:blank',
    }
    const noop = (): void => {}
    return {
      closed: false,
      opener: null,
      get location() {
        return location
      },
      set location(value: unknown) {
        go(value)
      },
      document: { write: noop, writeln: noop, open: noop, close: noop, title: '', body: scope.doc.createElement('body') },
      focus: noop,
      blur: noop,
      close: noop,
      postMessage: noop,
      addEventListener: noop,
      removeEventListener: noop,
    }
  }

  const originalOpen = scope.win.open
  scope.win.open = (url?: string | URL, target?: string, features?: string): unknown => {
    active()
    const blank = url === undefined || url === null || String(url) === '' || String(url) === 'about:blank'
    const sameTab = SAME_TAB_TARGETS.includes((target ?? '').toLowerCase())
    if (!armed() || sameTab || (!blank && webAddress(url) === null)) return originalOpen.call(scope.win, url, target, features)
    if (!blank) go(url)
    return standIn()
  }

  // A form sent to a new tab: the same, for submit events and form.submit().
  const opensElsewhere = (target: string | null | undefined): boolean => target !== null && target !== undefined && target !== '' && !SAME_TAB_TARGETS.includes(target.toLowerCase())
  const keepHere = (form: HTMLFormElement, submitter?: HTMLElement | null): void => {
    active()
    for (const [element, name] of [[form, 'target'], [submitter, 'formtarget']] as const) {
      const target = element?.getAttribute(name)
      if (element === null || element === undefined || !opensElsewhere(target)) continue
      element.setAttribute(name, '_self')
      setTimeout(() => element.setAttribute(name, target as string), 0)
    }
  }
  scope.doc.addEventListener('submit', (event) => {
    if (armed() && event.target instanceof HTMLFormElement) keepHere(event.target, (event as SubmitEvent).submitter)
  }, { capture: true })
  const formPrototype = scope.formPrototype
  if (formPrototype !== undefined) {
    const originalSubmit = formPrototype.submit
    formPrototype.submit = function (this: HTMLFormElement): void {
      if (armed()) keepHere(this)
      originalSubmit.call(this)
    }
  }

  const originalClick = scope.anchorPrototype.click
  scope.anchorPrototype.click = function (this: HTMLAnchorElement): void {
    const target = this.getAttribute('target')
    const retarget =
      armed() && target !== null && opensElsewhere(target) && !this.hasAttribute('download') && webAddress(this.getAttribute('href')) !== null
    if (!retarget) return originalClick.call(this)
    this.setAttribute('target', '_self')
    try {
      originalClick.call(this)
    } finally {
      this.setAttribute('target', target)
    }
  }
}
