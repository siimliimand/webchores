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
import { isBuilderToContent, type BuilderPickedReport } from '../lib/protocol'
import { createBuilderFrame } from '../content/builderFrame'

export default defineUnlistedScript(() => {
  const frame = createBuilderFrame({
    doc: document,
    postBackground: (message: BuilderPickedReport) => {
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
})
