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

import { resolveLocator } from '@bwa/interpreter'
import { isBackgroundToContent, type BackgroundToContent, type ContentToBackground } from '../lib/protocol'
import { applyEvent, hasSignInSignalInDocument, isCaptchaPresentInDocument, isSignInProbeCommand, resolveInDocument, waitForInDocument } from './inpageCore'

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
 * Starts the in-page command loop. Returns the unregister function (tests
 * use it; a content script never unregisters in production).
 */
export function startInpage(runtime: InpageRuntime, doc: Document = document): () => void {
  // Announce readiness: the adapter's frame registry + openPage gate feed on
  // this. Fire and forget — with no listener yet the promise rejects, which
  // is fine (the adapter probes `page-ready` as the backstop).
  void runtime
    .sendMessage({ type: 'page-ready-notify', url: doc.defaultView?.location.href ?? '' } satisfies ContentToBackground)
    .catch(() => {})

  const listener = (raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    // The sign-in signal probe (task 6.1) is an ADDITIVE command outside the
    // frozen BackgroundToContent set; answer it before the protocol guard.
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
    if (!isBackgroundToContent(raw)) return false
    const command = raw as BackgroundToContent
    switch (command.type) {
      case 'resolve-locator': {
        const reply = resolveInDocument(doc, command.locators)
        sendResponse({
          type: 'resolve-locator-result',
          matched: reply.ok,
          locatorIndex: reply.ok ? reply.locatorIndex : null,
          matchedLocator: reply.ok ? reply.matchedLocator : null,
          ...(reply.ok ? { frameUrl: reply.frameUrl } : {}),
        })
        return false
      }
      case 'dispatch-event': {
        // One locator — the one that matched during the run's read — applied
        // in THIS frame. A miss here means the page drifted between read and
        // act: report it instead of guessing at another element.
        const element = resolveLocator(command.locator, doc)?.element
        if (element === undefined || element === null) {
          sendResponse({ type: 'dispatch-event-result', ok: false, error: `locator "${command.locator}" no longer matches in this frame` })
          return false
        }
        const applied = applyEvent(element, command.event)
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
            result: { met: result.met, ...(result.observed !== undefined ? { observed: result.observed } : {}) },
          })
        })
        return true
      }
      case 'read-page': {
        const reply = resolveInDocument(doc, command.target.locators)
        sendResponse({
          type: 'read-page-result',
          result: {
            matched: reply.ok,
            locatorIndex: reply.ok ? reply.locatorIndex : null,
            matchedLocator: reply.ok ? reply.matchedLocator : null,
            text: reply.ok ? reply.text : '',
            ...(reply.ok ? { tag: reply.tag } : {}),
            ...(reply.ok && reply.value !== undefined ? { fieldValue: reply.value } : {}),
          },
          ...(reply.ok ? { frameUrl: reply.frameUrl } : {}),
        })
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
        sendResponse({ type: 'page-ready-result', ready: true, url: doc.defaultView?.location.href ?? '' })
        return false
      }
    }
  }

  runtime.onMessage.addListener(listener)
  return () => {
    // `browser.runtime.onMessage` exposes removeListener; kept optional so a
    // plain-callback runtime slice (tests) can omit it.
    const removable = runtime.onMessage as { removeListener?: (listener: unknown) => void }
    removable.removeListener?.(listener)
  }
}
