/**
 * The recorder MAIN-world observer ENTRYPOINT (task 2.5, design decision 5).
 *
 * MECHANISM (documented choice): a WXT `defineUnlistedScript` built to
 * `recorder-observe.js` and registered PROGRAMMATICALLY with
 * `world: 'MAIN'`, `runAt: 'document_start'`, DURING RECORDING ONLY — the
 * exact mechanism the MAIN-world blob catcher already uses
 * (`entrypoints/blob-catch.ts` + `adapter/registerInpage.ts`, design
 * decision 9: inject nothing outside approved origins). The alternative —
 * `chrome.scripting.executeScript({ world: 'MAIN', func })` with the
 * initializer serialized into the call — was rejected: the observer is a
 * real bundled module (XHR/fetch/beacon wrapping plus the message feed),
 * and WXT's unlisted-script build plus dynamic registration is the repo's
 * proven path for exactly that shape. The recording session (service-worker
 * side) owns registering/unregistering `recorder-observe.js` alongside
 * `recorder-capture.js` when the recording starts/ends.
 *
 * MAIN world = the page's own JS realm: only there can the page's actual
 * `fetch`/`XMLHttpRequest`/`sendBeacon` calls be observed. The observer
 * cannot call `chrome.runtime`; it reports every occurrence via
 * `window.postMessage`, which the ISOLATED capture script
 * (`entrypoints/recorder-capture.ts`) subscribes to and windows per action.
 *
 * The installer (src/recorder/dataSent.ts) guards against double
 * installation, never restores (patches live for the page's lifetime,
 * which is the recording's lifetime), wraps originals WITHOUT changing
 * their behaviour, and keeps its submit listener passive — capture never
 * alters page behaviour (design risk #1).
 */
import { defineUnlistedScript } from '#imports'
import { installDataSentObserver } from '../recorder/dataSent'

export default defineUnlistedScript(() => {
  installDataSentObserver({
    win: window,
    xhrPrototype: XMLHttpRequest.prototype,
    anchorPrototype: HTMLAnchorElement.prototype,
    doc: document,
    markerHolder: window as unknown as Record<string, unknown>,
  })
})
