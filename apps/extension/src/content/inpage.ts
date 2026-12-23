/**
 * The content-script half of the real PageAdapter (task 4.7).
 *
 * Registered DYNAMICALLY per approved origin (design.md decision 9: inject
 * nothing outside approved origins — see `adapter/registerInpage.ts`). One
 * instance runs per frame (`allFrames: true`); it answers the background's
 * `BackgroundToContent` commands by calling `inpageCore` and posts
 * `page-ready-notify` on load so the adapter learns the frame's identity
 * (`sender.frameId` only exists on this spontaneous path).
 *
 * This module is the chrome-facing wrapper: the DOM logic lives in
 * `inpageCore.ts` (framework-free, jsdom-testable). The WXT entrypoint
 * (`entrypoints/inpage.ts`, an unlisted script) calls `startInpage` with the
 * runtime slice, which keeps this module importable from plain Node tests.
 */

import { resolveLocator, resolveWithin } from '@bwa/interpreter'
import { isBackgroundToContent, type BackgroundToContent, type ContentToBackground } from '../lib/protocol'
import {
  applyEvent,
  fetchUrlInPage,
  hasSignInSignalInDocument,
  isCaptchaPresentInDocument,
  isDownloadCommand,
  isLinkAddressCommand,
  readLinkAddressInDocument,
  isSavePageCommand,
  isSignInProbeCommand,
  findNextPageControl,
  readItemIdentitiesInDocument,
  readRowsInDocument,
  resolveDownloadTargetInDocument,
  resolveInDocument,
  serializePageInDocument,
  waitForInDocument,
  type DownloadCommand,
} from './inpageCore'
import { paymentButtonName } from './paymentButton'
import { clickUntilAlive } from './deadClick'
import { OPEN_IN_TAB_EVENT } from './openInTab'
import { BLOB_CAPTURE_EVENT, type BlobCaptureDetail } from './blobCatch'

/** The `chrome.runtime` slice a content script may use. */
export interface InpageRuntime {
  onMessage: {
    addListener(
      listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void,
    ): void
  }
  sendMessage(message: unknown): Promise<unknown>
}

/**
 * The blob-catch forwarder (task 7.2): while armed, listens on `window` for
 * the MAIN-world catcher's CustomEvents and forwards each capture to the
 * background tagged with the arm id. The main world cannot call
 * `chrome.runtime`; this isolated listener is its only channel out. The
 * detail crosses the world boundary as a JSON string (objects do not cross).
 * Returns the disarm function.
 */
export function armBlobCatchForwarder(runtime: InpageRuntime, armId: string, target: EventTarget = window): () => void {
  const listener = (event: Event): void => {
    let detail: BlobCaptureDetail | undefined
    const raw = (event as CustomEvent<unknown>).detail
    if (typeof raw === 'string') {
      try {
        detail = JSON.parse(raw) as BlobCaptureDetail
      } catch {
        return
      }
    } else if (typeof raw === 'object' && raw !== null) {
      detail = raw as BlobCaptureDetail
    }
    if (detail === undefined || detail === null) return
    void runtime
      .sendMessage({
        type: 'download-blob-captured',
        armId,
        bytesBase64: detail.bytesBase64,
        mime: detail.mime,
        byteLength: detail.byteLength,
      })
      .catch(() => {})
  }
  target.addEventListener(BLOB_CAPTURE_EVENT, listener)
  return () => {
    target.removeEventListener(BLOB_CAPTURE_EVENT, listener)
  }
}

/**
 * Starts the in-page command loop. Returns the unregister function (tests
 * use it; a content script never unregisters in production).
 */
export function startInpage(runtime: InpageRuntime, doc: Document = document): () => void {
  // Announce readiness: the adapter's frame registry + openPage gate feed on
  // this. Fire and forget — with no listener yet the promise rejects, which
  // is fine (the adapter probes `page-ready` as the backstop).
  void runtime
    .sendMessage({
      type: 'page-ready-notify',
      url: doc.defaultView?.location.href ?? '',
    } satisfies ContentToBackground)
    .catch(() => {})

  const listener = (raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    // The sign-in signal probe (task 6.1) and the download commands (task
    // group 7) are ADDITIVE commands outside the frozen BackgroundToContent
    // set; answer them before the protocol guard.
    if (isSignInProbeCommand(raw)) {
      const probe = hasSignInSignalInDocument(doc)
      sendResponse({
        type: 'sign-in-signal-result',
        present: probe.present,
        ...(probe.detail !== undefined ? { detail: probe.detail } : {}),
        url: doc.defaultView?.location.href ?? '',
      })
      return false
    }
    if (isDownloadCommand(raw)) {
      return handleDownloadCommand(raw, sendResponse)
    }
    if (isLinkAddressCommand(raw)) {
      sendResponse({ type: 'link-address-result', address: readLinkAddressInDocument(doc, raw.locator, raw.within), frameUrl: doc.URL })
      return false
    }
    if (isSavePageCommand(raw)) {
      // The save_page serializer (task 7.7): the reply channel stays open
      // until the stylesheet/image fetches settle. ISOLATED world — no
      // main-world script is involved in a page capture.
      void serializePageInDocument(doc, raw.kind).then((result) => {
        if (!result.ok) {
          sendResponse({ type: 'save-page-result', ok: false, error: result.error })
        } else if (result.kind === 'html') {
          sendResponse({
            type: 'save-page-result',
            ok: true,
            kind: 'html',
            html: result.html,
            mime: result.mime,
            stats: result.stats,
          })
        } else {
          sendResponse({
            type: 'save-page-result',
            ok: true,
            kind: 'text',
            text: result.text,
            mime: result.mime,
            // fix-save-page-visible-text (task 1.3): both kinds report what
            // the capture left out — the adapter maps it into the step log.
            stats: result.stats,
          })
        }
      })
      return true
    }
    if (!isBackgroundToContent(raw)) return false
    const command = raw as BackgroundToContent
    switch (command.type) {
      case 'resolve-locator': {
        const reply = resolveInDocument(doc, command.locators, command.within)
        sendResponse({
          type: 'resolve-locator-result',
          matched: reply.ok,
          locatorIndex: reply.ok ? reply.locatorIndex : null,
          matchedLocator: reply.ok ? reply.matchedLocator : null,
          ...(reply.ok && reply.matchCount !== undefined ? { matchCount: reply.matchCount } : {}),
          ...(!reply.ok && reply.scope !== undefined ? { scope: reply.scope } : {}),
          ...(reply.ok ? { frameUrl: reply.frameUrl } : {}),
        })
        return false
      }
      case 'dispatch-event': {
        // One locator — the one that matched during the run's read — applied
        // in THIS frame. HARDEN-RUN-CORRECTNESS: when the read carried a
        // `within` scope, the SAME scope is re-resolved here (exactly one
        // container, same ambiguity policy) and the locator resolves INSIDE
        // it — the fake adapter's model of "dispatch inside the last
        // resolved container" across a JSON messaging boundary. A miss here
        // means the page drifted between read and act: report it instead of
        // guessing at another element.
        let root: ParentNode = doc
        if (command.within !== undefined) {
          const scope = resolveWithin(command.within, doc)
          if (!scope.ok) {
            sendResponse({
              type: 'dispatch-event-result',
              ok: false,
              error:
                scope.kind === 'ambiguous'
                  ? `the within scope matches ${scope.count} containers; the event was not dispatched`
                  : `the within scope matches no container; the event was not dispatched`,
            })
            return false
          }
          root = scope.container
        }
        const match = resolveLocator(command.locator, root)
        const element = match?.element
        if (element === undefined || element === null) {
          sendResponse({
            type: 'dispatch-event-result',
            ok: false,
            error: `locator "${command.locator}" no longer matches in this frame`,
          })
          return false
        }
        let applied: ReturnType<typeof applyEvent> = { ok: true }
        if (command.event.kind === 'click') {
          const { locator, within, event } = command
          let clicks = 0
          // The first click happens now, so its outcome is this reply's; a
          // page that does not react yet gets the click again meanwhile.
          void clickUntilAlive(
            {
              doc,
              find: () => {
                const scope = within === undefined ? null : resolveWithin(within, doc)
                if (scope !== null && !scope.ok) return null
                return resolveLocator(locator, scope === null ? doc : scope.container)?.element ?? null
              },
              click: (target) => {
                // A tab the page opens because of this click stays in the run's tab.
                doc.dispatchEvent(new Event(OPEN_IN_TAB_EVENT))
                const outcome = applyEvent(target, event)
                if ((clicks += 1) === 1) applied = outcome
                return outcome.paymentButton === undefined
              },
            },
            element,
          ).catch(() => {})
        } else {
          applied = applyEvent(element, command.event)
        }
        sendResponse({ type: 'dispatch-event-result', ...applied })
        return false
      }
      case 'wait-for': {
        // Observer wait INSIDE the page; the reply channel stays open until
        // the deadline or a satisfied check, so return true.
        const deadlineMs = new Date(command.deadlineIso).getTime() - Date.now()
        void waitForInDocument(doc, command.check, deadlineMs).then((result) => {
          sendResponse({
            type: 'wait-for-result',
            result: {
              met: result.met,
              ...(result.observed !== undefined ? { observed: result.observed } : {}),
            },
          })
        })
        return true
      }
      case 'read-page': {
        // The full schema Target (its `within` scope included) reaches the
        // page side: the reply reports the counted match AND the scope
        // outcome (task 2.1/2.3) — the ENGINE decides what they mean.
        const reply = resolveInDocument(doc, command.target.locators, command.target.within)
        sendResponse({
          type: 'read-page-result',
          result: {
            matched: reply.ok,
            locatorIndex: reply.ok ? reply.locatorIndex : null,
            matchedLocator: reply.ok ? reply.matchedLocator : null,
            text: reply.ok ? reply.text : '',
            ...(reply.ok ? { tag: reply.tag } : {}),
            ...(reply.ok && reply.value !== undefined ? { fieldValue: reply.value } : {}),
            ...(reply.ok && reply.matchCount !== undefined ? { matchCount: reply.matchCount } : {}),
            // add-repair-flow (task 1.1): the matched element's semantic
            // identity rides the reply (role + accessible name, never page
            // content) for the run log and the repair self-apply check.
            // Regression-2 fix: role and name forward INDEPENDENTLY —
            // `resolveInDocument` already restricted the name to control-ish
            // roles, and a row's role rides without its (page-content) name.
            ...(reply.ok && reply.matchedRole !== undefined ? { matchedRole: reply.matchedRole } : {}),
            ...(reply.ok && reply.matchedName !== undefined ? { matchedName: reply.matchedName } : {}),
            ...(!reply.ok && reply.scope !== undefined ? { scope: reply.scope } : {}),
          },
          ...(reply.ok ? { frameUrl: reply.frameUrl } : {}),
        })
        return false
      }
      case 'read-rows': {
        // The scoped multiplicity read (add-watch-workflows): the same scope
        // resolution as read-page, then EVERY row inside the container —
        // zero rows a valid answer (an empty list).
        const reply = readRowsInDocument(doc, command.target.locators, command.target.within, command.columns)
        sendResponse({
          type: 'read-rows-result',
          result: {
            matched: reply.ok,
            locatorIndex: reply.ok ? reply.locatorIndex : null,
            matchedLocator: reply.ok ? reply.matchedLocator : null,
            rows: reply.ok ? reply.rows : [],
            ...(!reply.ok && reply.scope !== undefined ? { scope: reply.scope } : {}),
          },
          ...(reply.ok ? { frameUrl: reply.frameUrl } : {}),
        })
        return false
      }
      case 'item-identities': {
        const read = readItemIdentitiesInDocument(doc, command.locators)
        sendResponse({ type: 'item-identities-result', ...read, frameUrl: doc.URL })
        return false
      }
      case 'next-page': {
        const found = findNextPageControl(doc, command.spec, command.currentPage)
        const base = { type: 'next-page-result' as const, pagerSeen: found.pagerSeen, nextFound: found.control !== null, frameUrl: doc.URL }
        if (command.act === 'probe' || found.control === null) {
          sendResponse(base)
          return false
        }
        const paymentButton = paymentButtonName(found.control)
        if (paymentButton !== null) {
          sendResponse({ ...base, ok: false, paymentButton })
          return false
        }
        const { spec, currentPage } = command
        void clickUntilAlive(
          {
            doc,
            find: () => findNextPageControl(doc, spec, currentPage).control,
            click: (target) => {
              doc.dispatchEvent(new Event(OPEN_IN_TAB_EVENT))
              return applyEvent(target, { kind: 'click' }).paymentButton === undefined
            },
          },
          found.control,
        ).catch(() => {})
        sendResponse({ ...base, ok: true })
        return false
      }
      case 'is-captcha-present': {
        const probe = isCaptchaPresentInDocument(doc)
        if (probe.present) {
          // Log-safe: what matched, never page content. Rides the reply so
          // the adapter can record the reason; the protocol field stays
          // optional (additive) and older backgrounds ignore it.
          const reply: { type: 'captcha-present-result'; present: boolean; matched?: string[] } = {
            type: 'captcha-present-result',
            present: true,
            matched: probe.matched,
          }
          sendResponse(reply)
        } else {
          sendResponse({ type: 'captcha-present-result', present: false })
        }
        return false
      }
      case 'page-ready': {
        sendResponse({
          type: 'page-ready-result',
          ready: true,
          url: doc.defaultView?.location.href ?? '',
        })
        return false
      }
    }
  }

  let blobDisarm: (() => void) | null = null
  function disarmBlobCatch(): void {
    blobDisarm?.()
    blobDisarm = null
  }

  runtime.onMessage.addListener(listener)
  return () => {
    // `browser.runtime.onMessage` exposes removeListener; kept optional so a
    // plain-callback runtime slice (tests) can omit it.
    const removable = runtime.onMessage as { removeListener?: (listener: unknown) => void }
    removable.removeListener?.(listener)
    disarmBlobCatch()
  }

  /** Handles the additive download commands (task group 7); returns the listener's keep-open flag. */
  function handleDownloadCommand(command: DownloadCommand, sendResponse: (reply?: unknown) => void): boolean {
    switch (command.type) {
      case 'resolve-download-target': {
        const resolution = resolveDownloadTargetInDocument(doc, command.locators)
        sendResponse({
          type: 'download-target-result',
          matched: resolution.matched,
          isPlainLink: resolution.isPlainLink,
          ...(resolution.href !== undefined ? { href: resolution.href } : {}),
          ...(resolution.suggestedName !== undefined ? { suggestedName: resolution.suggestedName } : {}),
          ...(resolution.detail !== undefined ? { detail: resolution.detail } : {}),
          frameUrl: doc.defaultView?.location.href ?? '',
        })
        return false
      }
      case 'fetch-download-url': {
        // The reply channel stays open until the page fetch settles.
        void fetchUrlInPage(command.url, globalThis.fetch.bind(globalThis), doc).then((result) => {
          if (result.ok) {
            sendResponse({
              type: 'download-fetch-result',
              ok: true,
              bytesBase64: result.bytesBase64,
              mime: result.mime,
              byteLength: result.byteLength,
            })
          } else {
            sendResponse({
              type: 'download-fetch-result',
              ok: false,
              error: result.error,
              ...(result.status !== undefined ? { status: result.status } : {}),
            })
          }
        })
        return true
      }
      case 'arm-blob-catch': {
        disarmBlobCatch()
        blobDisarm = armBlobCatchForwarder(runtime, command.armId)
        sendResponse({ type: 'download-blob-catch-result', ok: true })
        return false
      }
      case 'disarm-blob-catch': {
        disarmBlobCatch()
        sendResponse({ type: 'download-blob-catch-result', ok: true })
        return false
      }
    }
  }
}
