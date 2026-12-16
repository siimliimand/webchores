/**
 * The builder session's frame ENTRYPOINT (add-guided-builder wiring; the
 * recorder-capture mechanism's twin).
 *
 * WXT mechanism (same documented choice as `entrypoints/inpage.ts` and
 * `entrypoints/recorder-capture.ts`): an UNLISTED script
 * (`defineUnlistedScript`) built to `builder-frame.js` at the output root
 * and registered PROGRAMMATICALLY via `chrome.scripting.registerContentScripts`
 * — a static `defineContentScript` would pin `matches` into the manifest at
 * build time, but a guided session runs ONLY for its granted start origin,
 * so nothing may be injected outside it (design decision 9's rule, the
 * recorder's mechanism). The session service (`builder/session.ts`)
 * registers the pair when the session starts and unregisters it when the
 * session ends (ISOLATED world, `document_idle`, `allFrames: true`); the
 * MAIN-world half of the pair is the RECORDER's data-sent observer
 * (`recorder-observe.js`), reused verbatim, whose window.postMessage feed
 * the frame controller windows for decision 2's hold.
 *
 * Commands arrive on `browser.runtime.onMessage` (the builder command set,
 * `isBuilderToContent`); the pick report goes back spontaneously. The
 * background targets the MAIN frame only — the outline, the highlights, the
 * steps and the data-sent windows are main-frame surfaces in this wave
 * (cross-origin frames are listed as outline entries without descending).
 */
import { browser, defineUnlistedScript } from '#imports'
import { isBuilderToContent } from '../lib/protocol'
import { createBuilderFrame } from '../content/builderFrame'
import { OVERLAY_HOST_ATTRIBUTE } from '../content/overlay'

/** Set on the isolated world's window once a controller runs here. */
const INSTALLED_FLAG = '__bwaBuilderFrameInstalled'

export default defineUnlistedScript(() => {
  // The background injects into an already-loaded page when the frame does
  // not answer; the registration may inject too — ONE controller per world.
  const marker = window as unknown as Record<string, unknown>
  if (marker[INSTALLED_FLAG] === true) return
  marker[INSTALLED_FLAG] = true
  // An overlay host left by an ORPHANED controller (the extension was
  // reloaded under this page) would make the new overlay refuse to mount.
  for (const stale of document.querySelectorAll(`[${OVERLAY_HOST_ATTRIBUTE}]`)) stale.remove()

  const frame = createBuilderFrame({
    doc: document,
    postBackground: (message) => {
      void browser.runtime.sendMessage(message).catch(() => {})
    },
  })

  browser.runtime.onMessage.addListener((raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    if (!isBuilderToContent(raw)) return false
    void frame
      .handleCommand(raw)
      .then(sendResponse, () => sendResponse(null))
    return true // async reply: keep the message channel open
  })
  // A new document has no pick mode: the session arms it again when it waits for the next element.
  if (window.top === window) void browser.runtime.sendMessage({ type: 'builder-frame-ready' }).catch(() => {})
})
