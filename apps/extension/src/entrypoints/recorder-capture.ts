/**
 * The recorder capture ENTRYPOINT (task 2.2, design decision 2).
 *
 * WXT mechanism (same documented choice as `entrypoints/inpage.ts`): an
 * UNLISTED script (`defineUnlistedScript`) built to `recorder-capture.js`
 * at the output root and registered PROGRAMMATICALLY via
 * `chrome.scripting.registerContentScripts` — a static `defineContentScript`
 * would pin `matches` into the manifest at build time, but capture runs
 * ONLY for a recording session and ONLY on origins the user granted, so
 * nothing may be injected outside approved origins. The recording session
 * (service-worker side, built in parallel against `recorder/messages.ts`)
 * registers this script when the recording starts and unregisters it when
 * it ends (task 2.1's ownership; ISOLATED world, `document_idle`,
 * `allFrames: true` — one controller per frame, `mainFrame` reports which).
 *
 * This file is deliberately THIN chrome glue: every piece of logic lives in
 * the pure modules under `src/recorder/` (unit-tested in Node/jsdom).
 * Wiring:
 * - finished actions → `recorder-capture` runtime messages;
 * - the MAIN-world observer's `window.postMessage` feed
 *   (`bwa-recorder-observe`) → `controller.noteObserverEvent`, so finished
 *   actions get their `dataSent` flag (task 2.5);
 * - sign-in suspension transitions → `recorder-suspended` /
 *   `recorder-resumed` (task 2.10).
 *
 * KNOWN SEAM for the session agent (documented, deliberate): a full-page
 * navigation out of the sign-in flow destroys this frame's controller, so
 * the resume transition fires only when the LEAVING happens inside one
 * frame (SPA) — the fresh frame on the post-sign-in page starts a new
 * controller. The session should treat ARRIVING `recorder-capture` actions
 * as proof capture is live again (every action carries its `url`); the
 * `recorder-resumed` message is the in-frame courtesy signal.
 *
 * The service worker answers `recorder-stop-capture` (task 2.2) — the
 * controller stops (flushing any actions still in their observation
 * window) and replies `recorder-stop-capture-result`.
 */
import { browser, defineUnlistedScript } from '#imports'
import { createCaptureController } from '../recorder/captureContent'
import { parseDataSentMessage } from '../recorder/dataSent'
import { isRecorderStopCaptureCommand } from '../recorder/messages'

export default defineUnlistedScript(() => {
  // Fire-and-forget messaging, like `content/inpage.ts`: with no listener
  // yet the promise rejects, which is fine (the service worker probes with
  // its own messages as the backstop).
  const post = (message: Record<string, unknown>): void => {
    void browser.runtime.sendMessage(message).catch(() => {})
  }

  const controller = createCaptureController({
    doc: document,
    send: (action) => post({ type: 'recorder-capture', action }),
    onSuspend: ({ url }) => post({ type: 'recorder-suspended', url, reason: 'sign-in' }),
    onResume: ({ url, title }) => post(title !== undefined ? { type: 'recorder-resumed', url, title } : { type: 'recorder-resumed', url }),
  })
  controller.start()

  // The MAIN-world observer reports through window.postMessage (the only
  // channel that crosses the world boundary); parse-and-count here.
  window.addEventListener('message', (event: MessageEvent) => {
    const observed = parseDataSentMessage(event.data)
    if (observed !== null) controller.noteObserverEvent(observed)
  })

  browser.runtime.onMessage.addListener((raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    if (isRecorderStopCaptureCommand(raw)) {
      controller.stop()
      sendResponse({ type: 'recorder-stop-capture-result', stopped: true })
    }
    return false
  })
})
