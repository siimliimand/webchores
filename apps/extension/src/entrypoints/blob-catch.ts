/**
 * The MAIN-world blob catcher ENTRYPOINT (task 7.2).
 *
 * An unlisted script built to `blob-catch.js` and registered PROGRAMMATICALLY
 * with `world: 'MAIN'`, `runAt: 'document_start'` (same mechanism as the
 * in-page content script — `adapter/registerInpage.ts`, decision 9: nothing
 * is injected outside approved origins). Main-world scripts cannot use
 * `chrome.runtime`; they report through `window` CustomEvents, which the
 * isolated in-page script forwards (`content/inpage.ts`).
 */
import { defineUnlistedScript } from '#imports'
import { installBlobCatcher } from '../content/blobCatch'
import { installOpenInTab } from '../content/openInTab'

export default defineUnlistedScript(() => {
  installBlobCatcher({
    url: URL,
    fetch: (input: string) => fetch(input),
    target: window,
  })
  // The same MAIN-world script keeps a run's click in its own tab (armed per
  // click by the content script; the user's own browsing is untouched).
  if (window.top === window) {
    installOpenInTab({
      win: window as unknown as Parameters<typeof installOpenInTab>[0]['win'],
      doc: document,
      anchorPrototype: HTMLAnchorElement.prototype,
      formPrototype: HTMLFormElement.prototype,
      xhrPrototype: XMLHttpRequest.prototype as unknown as NonNullable<Parameters<typeof installOpenInTab>[0]['xhrPrototype']>,
      navigate: (url) => window.location.assign(url),
      now: () => Date.now(),
    })
  }
})
